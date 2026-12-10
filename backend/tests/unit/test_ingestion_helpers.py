"""Unit tests for ingestion helpers: GitHub URL/file filters, YouTube parsing, fetch headers, schema."""

import uuid
from datetime import UTC, datetime

import httpx
import pytest

from app.db.models.source import SourceStatus, SourceType
from app.schemas.sources import SourceRead
from app.services.extractors import fetch
from app.services.extractors.github_repo import (
    MAX_FILE_BYTES,
    _is_skipped_path,
    _is_text_file,
    _parse_github_url,
)
from app.services.session_service import is_default_session_title
from app.services.source_service import _infer_type
from app.tools.youtube_transcript import (
    _clean_text,
    _extract_json_array,
    _find_matching_bracket,
    _parse_timedtext_json3,
    _pick_best_track,
    _segments_to_text,
    _set_fmt,
    extract_video_id,
)


# ── GitHub ──────────────────────────────────────────────────────────────────
@pytest.mark.parametrize(
    ("url", "expected"),
    [
        ("https://github.com/owner/repo", ("owner", "repo", "HEAD", None)),
        ("https://github.com/owner/repo/", ("owner", "repo", "HEAD", None)),
        ("https://github.com/owner/repo.git", ("owner", "repo", "HEAD", None)),
        ("https://github.com/owner/repo/tree/dev", ("owner", "repo", "dev", None)),
        (
            "https://github.com/owner/repo/blob/main/src/app.py",
            ("owner", "repo", "main", "src/app.py"),
        ),
        (
            "https://www.github.com/owner/repo?tab=readme",
            ("owner", "repo", "HEAD", None),
        ),
    ],
)
def test_parse_github_url(url, expected):
    assert _parse_github_url(url) == expected


def test_parse_github_url_rejects_incomplete_urls():
    with pytest.raises(ValueError, match="Cannot parse"):
        _parse_github_url("https://github.com/owner")


def test_github_text_file_filter_checks_type_and_size():
    assert _is_text_file("src/main.py", 100)
    assert _is_text_file("Dockerfile", 100)
    assert _is_text_file("README.md", 100)
    assert not _is_text_file("logo.png", 100)
    assert not _is_text_file("big.py", MAX_FILE_BYTES + 1)
    assert not _is_text_file("src/unknown.py", None)


def test_github_host_is_the_repo_site_only():
    assert _infer_type("https://github.com/acme/widget", None) == SourceType.github
    assert _infer_type("https://www.github.com/acme/widget?tab=readme", None) == SourceType.github
    assert _infer_type("https://docs.github.com/en/rest", None) == SourceType.website


def test_github_skips_vendored_and_hidden_directories():
    assert _is_skipped_path("node_modules/pkg/index.js")
    assert _is_skipped_path("a/.git/config")
    assert not _is_skipped_path("src/lib/util.py")


# ── YouTube ─────────────────────────────────────────────────────────────────
@pytest.mark.parametrize(
    "url",
    [
        "https://www.youtube.com/watch?v=aircAruvnKk",
        "https://youtu.be/aircAruvnKk",
        "https://www.youtube.com/embed/aircAruvnKk",
        "https://www.youtube.com/shorts/aircAruvnKk",
        "aircAruvnKk",
    ],
)
def test_extract_video_id_from_every_url_shape(url):
    assert extract_video_id(url) == "aircAruvnKk"


def test_extract_video_id_rejects_non_video_urls():
    assert extract_video_id("https://example.com/page") is None


def test_transcript_text_cleaning_and_segments():
    assert _clean_text("a <i>b</i>   c") == "a b c"
    segments = [{"text": "Hello"}, {"text": " <b>world</b> "}, {"text": ""}]
    assert _segments_to_text(segments) == "Hello world"


def test_bracket_matching_ignores_brackets_inside_strings():
    html = 'x "captionTracks":[{"baseUrl":"a]b","languageCode":"en"}] tail'
    tracks = _extract_json_array(html, "captionTracks")
    assert tracks == [{"baseUrl": "a]b", "languageCode": "en"}]
    assert _find_matching_bracket("[[1]", 0) is None
    assert _extract_json_array("nothing here", "captionTracks") is None


def test_best_caption_track_prefers_manual_english():
    tracks = [
        {"languageCode": "de", "kind": ""},
        {"languageCode": "en", "kind": "asr"},
        {"languageCode": "en", "kind": ""},
    ]
    assert _pick_best_track(tracks) == tracks[2]
    assert _pick_best_track([]) is None


def test_set_fmt_replaces_or_appends_query_param():
    assert _set_fmt("https://t/x?a=1&fmt=srv3", "json3") == "https://t/x?a=1&fmt=json3"
    assert _set_fmt("https://t/x?a=1", "json3") == "https://t/x?a=1&fmt=json3"
    assert _set_fmt("https://t/x", "json3") == "https://t/x?fmt=json3"


def test_json3_timedtext_is_flattened():
    payload = '{"events":[{"segs":[{"utf8":"Hi"},{"utf8":"\\n"}]},{"segs":[{"utf8":"there"}]}]}'
    assert _parse_timedtext_json3(payload) == "Hi there"
    assert _parse_timedtext_json3("not json") == ""


# ── Web fetch ───────────────────────────────────────────────────────────────
async def test_fetch_sends_a_user_agent(monkeypatch):
    """Sites such as Wikipedia refuse the default httpx agent with a 403."""
    seen: dict[str, str] = {}
    real = httpx.AsyncClient

    def handler(request: httpx.Request) -> httpx.Response:
        seen.update(request.headers)
        return httpx.Response(200, content=b"ok", headers={"Content-Type": "text/plain"})

    monkeypatch.setattr(
        fetch.httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(handler), **kw)
    )

    doc = await fetch.fetch_url("https://public.example/page")

    assert doc.body == b"ok"
    assert "DuskResearchWorkspace" in seen["user-agent"]
    assert not seen["user-agent"].startswith("python-httpx")


# ── Schemas & titles ────────────────────────────────────────────────────────
def _source_read(**overrides):
    now = datetime.now(UTC)
    base = {
        "id": uuid.uuid4(),
        "user_id": uuid.uuid4(),
        "source_type": SourceType.pdf,
        "title": "t",
        "status": SourceStatus.indexed,
        "created_at": now,
        "updated_at": now,
    }
    return SourceRead.model_validate({**base, **overrides})


def test_source_read_chunk_count_falls_back_to_metadata():
    assert _source_read(metadata_={"chunk_count": 27}).chunk_count == 27
    assert _source_read(metadata_={"chunk_count": 5}, chunk_count=3).chunk_count == 3
    assert _source_read(metadata_=None).chunk_count == 0


def test_default_session_title_tolerates_non_strings():
    assert is_default_session_title(object()) is True  # type: ignore[arg-type]
    assert is_default_session_title("A specific research title") is False
