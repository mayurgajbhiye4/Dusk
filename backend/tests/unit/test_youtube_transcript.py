"""Unit tests for YouTube video-id parsing, caption helpers, and transcript strategy fallback."""

from __future__ import annotations

import sys
import types

import pytest

from app.tools import youtube_transcript as yt
from app.tools.youtube_transcript import YouTubeTranscriptTool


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
    assert yt._clean_text("  hello <b>world</b>\n  again  ") == "hello world again"


def test_segments_to_text_accepts_dicts_and_objects():
    class Snippet:
        text = "second <i>line</i>"

    assert yt._segments_to_text([{"text": "first"}, Snippet(), {"text": "  "}]) == (
        "first second line"
    )


def test_extract_json_array_ignores_brackets_inside_strings():
    html = (
        '"captionTracks": ['
        '{"baseUrl": "https://timedtext.example/a?q=foo]bar", "languageCode": "en"},'
        '{"baseUrl": "https://timedtext.example/b", "languageCode": "es", "kind": "asr"}'
        "]"
    )
    tracks = yt._extract_json_array(html, "captionTracks")
    assert tracks is not None
    assert tracks[0]["baseUrl"].endswith("foo]bar")
    assert len(tracks) == 2


def test_extract_json_array_returns_none_for_malformed_json():
    assert yt._extract_json_array('"captionTracks": [not-json]', "captionTracks") is None
    assert yt._extract_json_array("no tracks here", "captionTracks") is None


def test_set_fmt_replaces_or_appends_query_param():
    assert yt._set_fmt("https://t.example/a?fmt=srv3&lang=en", "json3") == (
        "https://t.example/a?fmt=json3&lang=en"
    )
    assert yt._set_fmt("https://t.example/a?lang=en", "json3") == (
        "https://t.example/a?lang=en&fmt=json3"
    )
    assert yt._set_fmt("https://t.example/a", "json3") == "https://t.example/a?fmt=json3"


def test_parse_timedtext_json3_joins_caption_segments():
    raw = (
        '{"events": ['
        '{"segs": [{"utf8": "Scaled\\n"}, {"utf8": "attention"}]},'
        '{"segs": [{"utf8": "\\n"}, {"utf8": " stabilizes gradients."}]}'
        "]}"
    )
    assert yt._parse_timedtext_json3(raw) == "Scaled attention stabilizes gradients."
    assert yt._parse_timedtext_json3("not-json") == ""


def test_pick_best_track_prefers_manual_english():
    tracks = [
        {"languageCode": "es", "kind": ""},
        {"languageCode": "en", "kind": "asr"},
        {"languageCode": "en", "kind": ""},
    ]
    assert yt._pick_best_track(tracks)["kind"] == ""
    assert yt._pick_best_track(tracks)["languageCode"] == "en"
    assert yt._pick_best_track([]) is None


def test_pick_ytdlp_subtitle_prefers_english_json3():
    subs = {
        "fr": [{"ext": "vtt", "url": "https://subs.example/fr.vtt"}],
        "en": [
            {"ext": "vtt", "url": "https://subs.example/en.vtt"},
            {"ext": "json3", "url": "https://subs.example/en.json3"},
        ],
    }
    picked = yt._pick_ytdlp_subtitle(subs, is_generated=False, video_title="Attention")
    assert picked == {
        "url": "https://subs.example/en.json3",
        "ext": "json3",
        "language": "en",
        "is_generated": False,
        "title": "Attention",
    }
    assert yt._pick_ytdlp_subtitle({}, is_generated=True, video_title=None) is None


class _Snippet:
    def __init__(self, text: str) -> None:
        self.text = text


class _Fetched:
    def __init__(self, text: str, language_code: str = "en", is_generated: bool = False) -> None:
        self._text = text
        self.language_code = language_code
        self.is_generated = is_generated

    def __iter__(self):
        yield _Snippet(self._text)


class _Transcript:
    def __init__(self, text: str, language_code: str = "de", is_generated: bool = True) -> None:
        self.language_code = language_code
        self.is_generated = is_generated
        self._text = text

    def fetch(self):
        return _Fetched(self._text, self.language_code, self.is_generated)


class _TranscriptList:
    def __init__(self, transcript: _Transcript | None) -> None:
        self._transcript = transcript

    def find_manually_created_transcript(self, _langs):
        raise self.missing

    def find_generated_transcript(self, _langs):
        raise self.missing

    def __iter__(self):
        if self._transcript is not None:
            yield self._transcript


def _install_library(monkeypatch, api_cls, **errors):
    errors_mod = types.ModuleType("youtube_transcript_api._errors")
    for name, exc in errors.items():
        setattr(errors_mod, name, exc)
    api_mod = types.ModuleType("youtube_transcript_api")
    api_mod.YouTubeTranscriptApi = api_cls
    monkeypatch.setitem(sys.modules, "youtube_transcript_api", api_mod)
    monkeypatch.setitem(sys.modules, "youtube_transcript_api._errors", errors_mod)


def test_library_fetch_uses_direct_fetch_and_strips_markup(monkeypatch):
    class Api:
        def fetch(self, video_id, languages=None):
            assert video_id == "aircAruvnKk"
            assert "en" in languages
            return _Fetched("scaled <b>attention</b>")

    _install_library(monkeypatch, Api)
    result = yt._library_fetch_sync("aircAruvnKk")
    assert result["status"] == "success"
    assert result["text"] == "scaled attention"
    assert result["is_generated"] is False
    assert result["segments"] == 1


def test_library_fetch_falls_through_to_any_language_list(monkeypatch):
    class NoTranscriptFound(Exception):
        pass

    class Api:
        def fetch(self, video_id, languages=None):
            raise NoTranscriptFound("no english")

        def list(self, video_id):
            listing = _TranscriptList(_Transcript("Achtung Skalierung"))
            listing.missing = NoTranscriptFound
            return listing

    _install_library(monkeypatch, Api, NoTranscriptFound=NoTranscriptFound)
    result = yt._library_fetch_sync("aircAruvnKk")
    assert result["language"] == "de"
    assert result["text"] == "Achtung Skalierung"
    assert result["is_generated"] is True


def test_library_fetch_returns_none_on_hard_failure(monkeypatch):
    class TranscriptsDisabled(Exception):
        pass

    class Api:
        def fetch(self, video_id, languages=None):
            raise TranscriptsDisabled("off")

        def list(self, video_id):
            raise AssertionError("list should not run after a hard failure")

    _install_library(monkeypatch, Api, TranscriptsDisabled=TranscriptsDisabled)
    assert yt._library_fetch_sync("aircAruvnKk") is None


async def test_get_transcript_stops_after_library_success(monkeypatch):
    async def library(_video_id):
        return {
            "text": "Library transcript about attention.",
            "language": "en",
            "is_generated": False,
            "segments": 4,
            "status": "success",
            "title": "Neural Networks",
        }

    async def later(_video_id):
        raise AssertionError("later strategies should not run")

    async def unused_title(_video_id):
        return "Page title"

    monkeypatch.setattr(yt, "_fetch_via_library", library)
    monkeypatch.setattr(yt, "_fetch_via_timedtext", later)
    monkeypatch.setattr(yt, "_fetch_via_ytdlp", later)
    monkeypatch.setattr(yt, "_get_video_title", unused_title)

    result = await YouTubeTranscriptTool().get_transcript(
        "https://www.youtube.com/watch?v=aircAruvnKk"
    )
    assert result["status"] == "success"
    assert result["video_id"] == "aircAruvnKk"
    assert result["title"] == "Neural Networks"
    assert result["text"].startswith("Library transcript")


async def test_get_transcript_falls_back_to_timedtext_then_ytdlp(monkeypatch):
    calls: list[str] = []

    async def library(_video_id):
        calls.append("library")
        return None

    async def timedtext(_video_id):
        calls.append("timedtext")
        return {"text": "", "status": "empty"}

    async def ytdlp(_video_id):
        calls.append("ytdlp")
        return {
            "text": "yt-dlp captions",
            "language": "en",
            "is_generated": True,
            "segments": 2,
            "status": "success_ytdlp",
        }

    async def title(_video_id):
        calls.append("title")
        return "Fallback Title"

    monkeypatch.setattr(yt, "_fetch_via_library", library)
    monkeypatch.setattr(yt, "_fetch_via_timedtext", timedtext)
    monkeypatch.setattr(yt, "_fetch_via_ytdlp", ytdlp)
    monkeypatch.setattr(yt, "_get_video_title", title)

    result = await YouTubeTranscriptTool().execute(url="https://youtu.be/aircAruvnKk")
    assert calls.index("library") < calls.index("timedtext") < calls.index("ytdlp")
    assert "title" in calls
    assert result["status"] == "success_ytdlp"
    assert result["title"] == "Fallback Title"
    assert result["text"] == "yt-dlp captions"


async def test_get_transcript_reports_unavailable_and_rejects_bad_urls(monkeypatch):
    async def empty(_video_id):
        return None

    async def title(_video_id):
        return "Untitled Video"

    monkeypatch.setattr(yt, "_fetch_via_library", empty)
    monkeypatch.setattr(yt, "_fetch_via_timedtext", empty)
    monkeypatch.setattr(yt, "_fetch_via_ytdlp", empty)
    monkeypatch.setattr(yt, "_get_video_title", title)

    missing = await YouTubeTranscriptTool().get_transcript(
        "https://www.youtube.com/watch?v=aircAruvnKk"
    )
    assert missing["status"] == "unavailable"
    assert missing["title"] == "Untitled Video"
    assert "could not be extracted" in missing["text"]

    invalid = await YouTubeTranscriptTool().get_transcript("https://example.com/watch")
    assert invalid["status"] == "error"
    assert invalid["text"] == ""
