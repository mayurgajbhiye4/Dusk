"""Unit tests for Monid-backed YouTube transcript extraction and rate limiting."""

from __future__ import annotations

import json

import httpx
import pytest

from app.core.config import settings
from app.core.rate_limit import limiter_backend
from app.tools import youtube_transcript as yt
from app.tools.youtube_transcript import YouTubeTranscriptTool


@pytest.fixture(autouse=True)
def reset_monid_state(monkeypatch):
    """Reset rate-limit state and default test API key for each test."""
    limiter_backend.reset()
    monkeypatch.setattr(settings, "MONID_API_KEY", "monid_test_key")
    monkeypatch.setattr(settings, "MONID_API_BASE_URL", "https://api.monid.ai")
    monkeypatch.setattr(settings, "MONID_YOUTUBE_PROVIDER", "sft")
    monkeypatch.setattr(settings, "MONID_YOUTUBE_ENDPOINT", "/free/youtube/transcript")
    yield
    limiter_backend.reset()


def _patch_httpx(monkeypatch, handler):
    real_client = httpx.AsyncClient
    monkeypatch.setattr(
        yt.httpx,
        "AsyncClient",
        lambda **kw: real_client(transport=httpx.MockTransport(handler), **kw),
    )


@pytest.mark.parametrize(
    ("url", "expected"),
    [
        ("https://www.youtube.com/watch?v=aircAruvnKk", "aircAruvnKk"),
        ("https://youtu.be/aircAruvnKk?t=12", "aircAruvnKk"),
        ("https://www.youtube.com/embed/aircAruvnKk", "aircAruvnKk"),
        ("https://www.youtube.com/shorts/aircAruvnKk", "aircAruvnKk"),
        ("aircAruvnKk", "aircAruvnKk"),
        ("https://example.com/watch", None),
        ("short", None),
    ],
)
def test_extract_video_id(url, expected):
    assert yt.extract_video_id(url) == expected
    assert YouTubeTranscriptTool.extract_video_id(url) == expected


def test_clean_text_strips_tags_and_collapses_whitespace():
    assert yt._clean_text("  hello <b>world</b>\n  &amp; again  ") == "hello world & again"


def test_segments_to_text_accepts_dicts_and_objects():
    class Snippet:
        text = "second <i>line</i>"

    assert yt._segments_to_text([{"text": "first"}, Snippet(), {"text": "  "}]) == (
        "first second line"
    )


def test_parse_monid_output_handles_text_and_segments():
    parsed = yt._parse_monid_output(
        {
            "videoId": "aircAruvnKk",
            "language": "en",
            "text": "Scaled <b>attention</b> stabilizes gradients.",
            "segments": [{"startMs": 0, "durationMs": 2000, "text": "Scaled attention"}],
            "title": "Attention Is All You Need",
        }
    )
    assert parsed == {
        "text": "Scaled attention stabilizes gradients.",
        "language": "en",
        "is_generated": True,
        "segments": 1,
        "title": "Attention Is All You Need",
    }

    seg_only = yt._parse_monid_output(
        {
            "language": "de",
            "segments": [{"text": "Hallo"}, {"text": "Welt"}],
        }
    )
    assert seg_only is not None
    assert seg_only["text"] == "Hallo Welt"
    assert seg_only["language"] == "de"
    assert seg_only["segments"] == 2

    assert yt._parse_monid_output({}) is None
    assert yt._parse_monid_output(None) is None


async def test_get_transcript_fetches_via_monid_with_zero_youtube_hits(monkeypatch):
    requests_seen: list[tuple[str, str, str, dict]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        assert "youtube.com" not in request.url.host
        assert "youtu.be" not in request.url.host
        body = json.loads(request.content.decode()) if request.content else {}
        requests_seen.append((request.method, request.url.host, request.url.path, body))

        if request.url.host == "noembed.com":
            return httpx.Response(
                200,
                json={"title": "But what is a neural network?"},
            )

        assert request.url.host == "api.monid.ai"
        assert request.headers["authorization"] == "Bearer monid_test_key"
        return httpx.Response(
            200,
            json={
                "status": "COMPLETED",
                "providerResponse": {"httpStatus": 200},
                "output": {
                    "videoId": "aircAruvnKk",
                    "language": "en",
                    "text": "Neural networks learn representations.",
                    "segments": [
                        {"startMs": 0, "durationMs": 1000, "text": "Neural networks"},
                        {"startMs": 1000, "durationMs": 1500, "text": "learn representations."},
                    ],
                },
            },
        )

    _patch_httpx(monkeypatch, handler)

    result = await YouTubeTranscriptTool().get_transcript(
        "https://www.youtube.com/watch?v=aircAruvnKk",
        user_id="user-1",
    )

    assert result["status"] == "success_monid"
    assert result["video_id"] == "aircAruvnKk"
    assert result["title"] == "But what is a neural network?"
    assert result["text"] == "Neural networks learn representations."
    assert result["language"] == "en"
    assert result["segments"] == 2

    monid_reqs = [r for r in requests_seen if r[1] == "api.monid.ai"]
    assert len(monid_reqs) == 1
    assert monid_reqs[0] == (
        "POST",
        "api.monid.ai",
        "/v1/run",
        {
            "provider": "sft",
            "endpoint": "/free/youtube/transcript",
            "input": {"body": {"video": "aircAruvnKk"}},
        },
    )


async def test_execute_delegates_to_get_transcript(monkeypatch):
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "status": "COMPLETED",
                "providerResponse": {"httpStatus": 200},
                "output": {"text": "Transcript from execute()", "language": "en"},
            },
        )

    _patch_httpx(monkeypatch, handler)

    res = await YouTubeTranscriptTool().execute(url="https://youtu.be/aircAruvnKk")
    assert res["status"] == "success_monid"
    assert res["text"] == "Transcript from execute()"


@pytest.mark.parametrize(
    ("status_code", "payload", "expected_error"),
    [
        (429, {"code": 429, "errorCode": "RATE_LIMITED"}, yt.QUOTA_EXCEEDED_MSG),
        (402, {"code": 402, "errorCode": "WALLET_INSUFFICIENT_FUNDS"}, yt.QUOTA_EXCEEDED_MSG),
        (200, {"status": "BLOCKED", "reason": "Workspace budget exceeded"}, yt.QUOTA_EXCEEDED_MSG),
        (503, {"code": 503, "errorCode": "SERVICE_UNAVAILABLE"}, yt.SERVICE_UNAVAILABLE_MSG),
        (500, {"code": 500, "errorCode": "INTERNAL_ERROR"}, yt.SERVICE_UNAVAILABLE_MSG),
        (404, {"code": 404, "message": "No captions"}, yt.NO_CAPTIONS_MSG),
    ],
)
async def test_get_transcript_handles_monid_quota_and_downtime_gracefully(
    monkeypatch, status_code, payload, expected_error
):
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(status_code, json=payload)

    _patch_httpx(monkeypatch, handler)

    res = await YouTubeTranscriptTool().get_transcript(
        "https://www.youtube.com/watch?v=aircAruvnKk"
    )
    assert res["status"] == "unavailable"
    assert res["error"] == expected_error
    assert "could not be extracted" in res["text"]


async def test_get_transcript_handles_missing_api_key(monkeypatch):
    monkeypatch.setattr(settings, "MONID_API_KEY", "")
    _patch_httpx(monkeypatch, lambda _req: httpx.Response(404))

    res = await YouTubeTranscriptTool().get_transcript(
        "https://www.youtube.com/watch?v=aircAruvnKk"
    )
    assert res["status"] == "unavailable"
    assert res["error"] == yt.SERVICE_UNAVAILABLE_MSG
    assert res["title"] == "YouTube Video (aircAruvnKk)"


async def test_get_transcript_enforces_app_youtube_rate_limits(monkeypatch):
    monkeypatch.setattr(settings, "PIPELINE_YOUTUBE_USER_RPM", 1)
    monkeypatch.setattr(settings, "PIPELINE_YOUTUBE_HOURLY_LIMIT", 10)
    monkeypatch.setattr(settings, "PIPELINE_YOUTUBE_DAILY_LIMIT", 20)

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "status": "COMPLETED",
                "providerResponse": {"httpStatus": 200},
                "output": {"text": "Allowed once", "language": "en"},
            },
        )

    _patch_httpx(monkeypatch, handler)

    first = await YouTubeTranscriptTool().get_transcript(
        "https://www.youtube.com/watch?v=aircAruvnKk",
        user_id="user-rate-test",
    )
    assert first["status"] == "success_monid"

    second = await YouTubeTranscriptTool().get_transcript(
        "https://www.youtube.com/watch?v=aircAruvnKk",
        user_id="user-rate-test",
    )
    assert second["status"] == "unavailable"
    assert second["error"] == yt.USER_RATE_LIMIT_MSG


async def test_get_transcript_enforces_global_hourly_cap(monkeypatch):
    monkeypatch.setattr(settings, "PIPELINE_YOUTUBE_USER_RPM", 10)
    monkeypatch.setattr(settings, "PIPELINE_YOUTUBE_HOURLY_LIMIT", 1)
    monkeypatch.setattr(settings, "PIPELINE_YOUTUBE_DAILY_LIMIT", 10)

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "status": "COMPLETED",
                "providerResponse": {"httpStatus": 200},
                "output": {"text": "First global call", "language": "en"},
            },
        )

    _patch_httpx(monkeypatch, handler)

    first = await YouTubeTranscriptTool().get_transcript(
        "https://www.youtube.com/watch?v=aircAruvnKk",
        user_id="user-a",
    )
    assert first["status"] == "success_monid"

    second = await YouTubeTranscriptTool().get_transcript(
        "https://www.youtube.com/watch?v=aircAruvnKk",
        user_id="user-b",
    )
    assert second["status"] == "unavailable"
    assert second["error"] == yt.QUOTA_EXCEEDED_MSG


async def test_get_transcript_rejects_bad_urls():
    invalid = await YouTubeTranscriptTool().get_transcript("https://example.com/watch")
    assert invalid["status"] == "error"
    assert invalid["text"] == ""
