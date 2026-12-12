"""
YouTube transcript extractor tool backed by Monid's third-party API.

All requests go through Monid (https://api.monid.ai) — this module never calls
youtube.com directly (no youtube-transcript-api, no watch-page scraping, no yt-dlp).
Keeping the YouTubeTranscriptTool interface intact allows swapping transcript
providers in this single file without touching the rest of the application.
"""

from __future__ import annotations

import asyncio
import html as html_module
import re
from typing import Any

import httpx

from app.core.config import settings
from app.core.exceptions import RateLimitError
from app.core.logging import get_logger
from app.core.rate_limit import enforce_youtube_rate_limit

logger = get_logger(__name__)

# ---------------------------------------------------------------------------
# User-facing error messages
# ---------------------------------------------------------------------------

QUOTA_EXCEEDED_MSG = (
    "YouTube transcript service is temporarily unavailable or the daily limit "
    "has been reached. Please try again later."
)
SERVICE_UNAVAILABLE_MSG = (
    "YouTube transcript service is temporarily unavailable. Please try again later."
)
USER_RATE_LIMIT_MSG = "Too many YouTube transcript requests. Please wait a minute and try again."
NO_CAPTIONS_MSG = (
    "No transcript or captions are available for this YouTube video "
    "(it may be private, deleted, or have captions disabled)."
)

# Monid errorCode values that indicate exhausted quota, credits, or spend cap
_QUOTA_ERROR_CODES = frozenset(
    {
        "RATE_LIMITED",
        "FREE_LOOKUPS_USED",
        "WALLET_INSUFFICIENT_FUNDS",
        "MAX_COST_EXCEEDED",
    }
)

_TERMINAL_RUN_STATUSES = frozenset({"COMPLETED", "FAILED", "BLOCKED", "STOPPED", "TIMED_OUT"})

_NOEMBED_URL = "https://noembed.com/embed"

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

_VIDEO_ID_PATTERNS = [
    r"(?:v=|/)([0-9A-Za-z_-]{11})(?:[&?#]|$)",
    r"youtu\.be/([0-9A-Za-z_-]{11})(?:[?#]|$)",
    r"embed/([0-9A-Za-z_-]{11})(?:[?#]|$)",
    r"shorts/([0-9A-Za-z_-]{11})(?:[?#]|$)",
]


def extract_video_id(url: str) -> str | None:
    """Return the 11-character YouTube video ID from any valid YouTube URL."""
    for pattern in _VIDEO_ID_PATTERNS:
        m = re.search(pattern, url)
        if m:
            return m.group(1)
    if re.fullmatch(r"[0-9A-Za-z_-]{11}", url):
        return url
    return None


def _clean_text(text: str) -> str:
    """Strip HTML tags, unescape entities, and normalise whitespace."""
    text = html_module.unescape(text)
    text = re.sub(r"<[^>]+>", " ", text)
    return " ".join(text.split())


def _segments_to_text(segments: list) -> str:
    """Join transcript segments / snippet objects into a single clean string."""
    parts: list[str] = []
    for seg in segments:
        raw = seg.get("text", "") if isinstance(seg, dict) else getattr(seg, "text", "")
        cleaned = _clean_text(str(raw))
        if cleaned:
            parts.append(cleaned)
    return " ".join(parts)


def _unavailable_response(
    *,
    video_id: str,
    url: str,
    title: str,
    error: str,
) -> dict[str, Any]:
    return {
        "video_id": video_id,
        "url": url,
        "title": title,
        "text": (
            f"YouTube video: {title}. "
            f"Transcript could not be extracted automatically. "
            f"Video ID: {video_id}. URL: {url}"
        ),
        "language": "unknown",
        "is_generated": False,
        "segments": 0,
        "status": "unavailable",
        "error": error,
    }


# ---------------------------------------------------------------------------
# Monid API Client
# ---------------------------------------------------------------------------


def _monid_headers(api_key: str) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "Accept": "application/json",
    }


def _build_monid_run_payload(
    *,
    provider: str,
    endpoint: str,
    video_id: str,
) -> dict[str, Any]:
    """
    Build the POST /v1/run payload matching Monid's `sft /free/youtube/transcript` schema:
      input.body = {"video": "<11-char video id or YouTube URL>"}
    """
    return {
        "provider": provider,
        "endpoint": endpoint,
        "input": {
            "body": {
                "video": video_id,
            }
        },
    }


def _extract_error_code(payload: Any) -> str:
    if isinstance(payload, dict):
        code = payload.get("errorCode") or payload.get("error_code") or ""
        return str(code).upper()
    return ""


def _parse_monid_output(output: Any) -> dict[str, Any] | None:
    """
    Normalise Monid transcript output into {text, language, is_generated, segments, title}.

    Supports both flat text (`output.text`) and timed segment arrays
    (`output.segments` / `output.transcript` / top-level list).
    """
    if isinstance(output, str):
        cleaned = _clean_text(output)
        if not cleaned:
            return None
        return {
            "text": cleaned,
            "language": "en",
            "is_generated": True,
            "segments": 1,
            "title": None,
        }

    if isinstance(output, list):
        full_text = _segments_to_text(output)
        if not full_text:
            return None
        return {
            "text": full_text,
            "language": "en",
            "is_generated": True,
            "segments": len(output),
            "title": None,
        }

    if not isinstance(output, dict):
        return None

    segments = output.get("segments") or output.get("transcript") or []
    raw_text = output.get("text") or output.get("fullText") or output.get("full_text") or ""

    if isinstance(raw_text, str) and raw_text.strip():
        full_text = _clean_text(raw_text)
        seg_count = len(segments) if isinstance(segments, list) and segments else 1
    elif isinstance(segments, list) and segments:
        full_text = _segments_to_text(segments)
        seg_count = len(segments)
    else:
        return None

    if not full_text:
        return None

    language = (
        output.get("language") or output.get("languageCode") or output.get("language_code") or "en"
    )
    title = output.get("title") or output.get("videoTitle") or None
    is_generated = bool(output.get("isGenerated", output.get("is_generated", True)))

    return {
        "text": full_text,
        "language": str(language),
        "is_generated": is_generated,
        "segments": seg_count,
        "title": str(title).strip() if isinstance(title, str) and title.strip() else None,
    }


async def _poll_monid_run(
    client: httpx.AsyncClient,
    *,
    base_url: str,
    headers: dict[str, str],
    run_id: str,
    poll_interval: float = 2.0,
    max_attempts: int = 15,
) -> dict[str, Any] | None:
    """Poll GET /v1/runs/{runId} for async Monid runs until a terminal state is reached."""
    for _ in range(max_attempts):
        await asyncio.sleep(poll_interval)
        poll_resp = await client.get(f"{base_url}/v1/runs/{run_id}", headers=headers)
        if poll_resp.status_code != 200:
            return None
        data = poll_resp.json()
        if isinstance(data, dict) and data.get("status") in _TERMINAL_RUN_STATUSES:
            return data
    return None


async def _fetch_via_monid(video_id: str, url: str) -> tuple[dict[str, Any] | None, str | None]:
    """
    Fetch a YouTube transcript via Monid's POST /v1/run gateway.

    Returns (parsed_result, error_message). Exactly one is populated on normal outcomes.
    """
    api_key = (settings.MONID_API_KEY or "").strip()
    if not api_key:
        logger.warning(
            "MONID_API_KEY is not configured — cannot fetch YouTube transcript",
            video_id=video_id,
        )
        return None, SERVICE_UNAVAILABLE_MSG

    base_url = settings.MONID_API_BASE_URL.rstrip("/")
    provider = settings.MONID_YOUTUBE_PROVIDER
    endpoint = settings.MONID_YOUTUBE_ENDPOINT
    headers = _monid_headers(api_key)

    try:
        async with httpx.AsyncClient(timeout=45.0) as client:
            payload = _build_monid_run_payload(
                provider=provider,
                endpoint=endpoint,
                video_id=video_id,
            )

            resp = await client.post(f"{base_url}/v1/run", headers=headers, json=payload)

            try:
                body: Any = resp.json()
            except ValueError:
                body = {}

            error_code = _extract_error_code(body)

            # 1. Quota / credit / rate-limit errors from Monid
            if resp.status_code in (402, 429) or error_code in _QUOTA_ERROR_CODES:
                logger.warning(
                    "Monid quota or rate limit reached",
                    video_id=video_id,
                    status_code=resp.status_code,
                    error_code=error_code,
                )
                return None, QUOTA_EXCEEDED_MSG

            # 2. Auth / service downtime / upstream gateway errors
            if resp.status_code in (401, 403, 408, 500, 502, 503, 504):
                logger.warning(
                    "Monid service returned error status",
                    video_id=video_id,
                    status_code=resp.status_code,
                    error_code=error_code,
                )
                return None, SERVICE_UNAVAILABLE_MSG

            # 3. Missing captions / private or deleted video (Monid mirrors provider 404)
            if resp.status_code == 404:
                logger.info(
                    "Monid reported no captions or unavailable video (404)",
                    video_id=video_id,
                )
                return None, NO_CAPTIONS_MSG

            # 4. Async run (202 Accepted) — poll until completion
            run_data: dict[str, Any] | None = body if isinstance(body, dict) else None
            if resp.status_code == 202 and run_data and run_data.get("runId"):
                run_data = await _poll_monid_run(
                    client,
                    base_url=base_url,
                    headers=headers,
                    run_id=str(run_data["runId"]),
                )
                if not run_data:
                    logger.warning("Monid async run timed out", video_id=video_id)
                    return None, SERVICE_UNAVAILABLE_MSG
            elif resp.status_code >= 400:
                logger.warning(
                    "Monid returned unexpected HTTP error",
                    video_id=video_id,
                    status_code=resp.status_code,
                    error_code=error_code,
                    message=body.get("message") if isinstance(body, dict) else None,
                )
                return None, SERVICE_UNAVAILABLE_MSG

            if not run_data:
                return None, SERVICE_UNAVAILABLE_MSG

            run_status = str(run_data.get("status", "")).upper()
            if run_status == "BLOCKED":
                logger.warning(
                    "Monid run blocked by workspace budget/spend cap",
                    video_id=video_id,
                    reason=run_data.get("reason"),
                )
                return None, QUOTA_EXCEEDED_MSG

            if run_status in ("FAILED", "STOPPED", "TIMED_OUT"):
                logger.warning(
                    "Monid run did not complete",
                    video_id=video_id,
                    run_status=run_status,
                )
                return None, SERVICE_UNAVAILABLE_MSG

            provider_status = int((run_data.get("providerResponse") or {}).get("httpStatus", 200))
            if provider_status == 404:
                return None, NO_CAPTIONS_MSG
            if provider_status in (402, 429):
                return None, QUOTA_EXCEEDED_MSG
            if provider_status >= 400:
                logger.warning(
                    "Monid upstream provider error",
                    video_id=video_id,
                    provider_status=provider_status,
                )
                return None, SERVICE_UNAVAILABLE_MSG

            parsed = _parse_monid_output(run_data.get("output"))
            if not parsed:
                logger.info("Monid returned empty transcript output", video_id=video_id)
                return None, NO_CAPTIONS_MSG

            logger.info(
                "YouTube transcript fetched via Monid",
                video_id=video_id,
                language=parsed["language"],
                segments=parsed["segments"],
                chars=len(parsed["text"]),
            )
            return {**parsed, "status": "success_monid"}, None

    except httpx.TimeoutException as exc:
        logger.warning("Monid request timed out", video_id=video_id, error=str(exc))
        return None, SERVICE_UNAVAILABLE_MSG
    except httpx.HTTPError as exc:
        logger.warning("Monid network error", video_id=video_id, error=str(exc))
        return None, SERVICE_UNAVAILABLE_MSG
    except Exception as exc:
        logger.warning(
            "Unexpected error calling Monid YouTube transcript API",
            video_id=video_id,
            error_type=type(exc).__name__,
            error=str(exc),
        )
        return None, SERVICE_UNAVAILABLE_MSG


async def _fetch_title_via_noembed(video_id: str) -> str | None:
    """
    Fetch the video title via noembed.com (third-party oEmbed proxy).
    Never hits youtube.com directly and consumes zero Monid quota.
    """
    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            resp = await client.get(
                _NOEMBED_URL,
                params={"url": f"https://www.youtube.com/watch?v={video_id}"},
            )
            if resp.status_code == 200:
                data = resp.json()
                title = data.get("title") if isinstance(data, dict) else None
                if isinstance(title, str) and title.strip():
                    return html_module.unescape(title).strip()
    except Exception as exc:
        logger.debug("noembed title lookup failed", video_id=video_id, error=str(exc))
    return None


# ---------------------------------------------------------------------------
# Main tool class
# ---------------------------------------------------------------------------


class YouTubeTranscriptTool:
    name = "youtube_transcript"
    description = "Extracts the full transcript text and metadata from a YouTube video URL."

    @staticmethod
    def extract_video_id(url: str) -> str | None:
        return extract_video_id(url)

    async def get_transcript(
        self,
        url: str,
        *,
        user_id: str | None = None,
    ) -> dict[str, Any]:
        """
        Extract transcript for a YouTube video via Monid's third-party API.

        Returns a dict with:
            video_id, url, title, text, language, is_generated, segments, status[, error]
        """
        video_id = extract_video_id(url)
        if not video_id:
            return {
                "error": "Invalid YouTube URL — could not extract video ID",
                "text": "",
                "title": "YouTube Video",
                "status": "error",
            }

        fallback_title = f"YouTube Video ({video_id})"

        # Enforce app-side per-user and global YouTube rate limits before calling Monid
        try:
            enforce_youtube_rate_limit(user_id=user_id)
        except RateLimitError as exc:
            scope = (exc.details or {}).get("scope", "")
            msg = USER_RATE_LIMIT_MSG if scope == "pipeline:youtube:user" else QUOTA_EXCEEDED_MSG
            logger.warning(
                "YouTube transcript blocked by app rate limit",
                video_id=video_id,
                scope=scope,
            )
            return _unavailable_response(
                video_id=video_id,
                url=url,
                title=fallback_title,
                error=msg,
            )

        logger.info("Extracting YouTube transcript via Monid", video_id=video_id, url=url)

        (result, error_msg), noembed_title = await asyncio.gather(
            _fetch_via_monid(video_id, url),
            _fetch_title_via_noembed(video_id),
        )
        resolved_title = (
            (result.get("title") if result else None) or noembed_title or fallback_title
        )

        if result and result.get("text"):
            return {
                "video_id": video_id,
                "url": url,
                "title": resolved_title,
                "text": result["text"],
                "language": result.get("language", "en"),
                "is_generated": result.get("is_generated", True),
                "segments": result.get("segments", 0),
                "status": result.get("status", "success_monid"),
            }

        logger.warning(
            "YouTube transcript extraction via Monid failed",
            video_id=video_id,
            url=url,
            error=error_msg,
        )
        return _unavailable_response(
            video_id=video_id,
            url=url,
            title=resolved_title,
            error=error_msg or SERVICE_UNAVAILABLE_MSG,
        )

    async def execute(self, **kwargs: Any) -> dict[str, Any]:
        url = kwargs.get("url", "")
        user_id = kwargs.get("user_id")
        return await self.get_transcript(url=url, user_id=user_id)
