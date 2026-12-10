"""Tests for deriving session titles from the first ingested source and excluding failed sources."""

import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from httpx import AsyncClient
from sqlalchemy.dialects import postgresql

from app.api.deps import get_current_user, get_db
from app.db.models.research_session import ResearchSession
from app.db.models.session_source import SessionSource
from app.db.models.source import Source, SourceStatus, SourceType
from app.main import app
from app.services import session_service, source_service

USER = SimpleNamespace(id=uuid.uuid4(), email="ada@example.com", name="Ada", is_active=True)
AUTH = {"Authorization": "Bearer t"}


def _make_source(
    *,
    title: str = "Attention Is All You Need",
    content_text: str | None = None,
    status: SourceStatus = SourceStatus.indexed,
    source_type: SourceType = SourceType.website,
    canonical_uri: str | None = "https://example.com/article",
) -> Source:
    return Source(
        id=uuid.uuid4(),
        user_id=USER.id,
        source_type=source_type,
        title=title,
        canonical_uri=canonical_uri,
        content_text=content_text,
        status=status,
        metadata_={},
    )


# ── Bug 1: Session title derived from the first ingested source ─────────────


@pytest.mark.parametrize(
    ("title", "content_text", "expected"),
    [
        ("Understanding RAG Pipelines | Engineering Blog", None, "Understanding RAG Pipelines"),
        ("But what is a GPT? - YouTube", None, "But what is a GPT?"),
        (
            "YouTube: Video (dQw4w9WgXcQ)",
            "Introduction to Transformers and Self-Attention\nIn this lecture we cover...",
            "Introduction to Transformers and Self-Attention",
        ),
        (
            "arXiv: 1706.03762",
            "arXiv:1706.03762v7 [cs.CL]\nAttention Is All You Need\nAshish Vaswani et al.",
            "Attention Is All You Need",
        ),
        (
            "2405.12345v1.pdf",
            "# Scaling Laws for Neural Language Models\nWe study empirical scaling...",
            "Scaling Laws for Neural Language Models",
        ),
        ("quarterly_research-notes.pdf", None, "Quarterly Research Notes"),
        (
            "https://example.com/blog/post",
            "# Distributed Consensus in Practice\nRaft is a consensus algorithm...",
            "Distributed Consensus in Practice",
        ),
        (
            "Microsoft Word - Project_Overview.docx",
            None,
            "Project Overview",
        ),
        (
            "[1706.03762] Attention Is All You Need",
            None,
            "Attention Is All You Need",
        ),
        (
            "document_1.pdf",
            "# Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks\nLarge pre-trained...",
            "Retrieval-Augmented Generation for",
        ),
        (
            "A Very Long Research Paper Title About Multi-Agent Retrieval Augmented Generation Systems",
            None,
            "A Very Long Research Paper Title About",
        ),
    ],
)
def test_derive_session_title_from_source(title, content_text, expected):
    src = _make_source(title=title, content_text=content_text)
    assert session_service.derive_session_title_from_source(src) == expected


@pytest.mark.asyncio
async def test_first_ingested_source_updates_default_session_title(monkeypatch):
    session = ResearchSession(id=uuid.uuid4(), user_id=USER.id, title="New Session")
    session.source_count = 0
    source = _make_source(
        title="arXiv: 1706.03762",
        content_text="Attention Is All You Need\nThe dominant sequence transduction models...",
    )

    class _DB:
        def __init__(self):
            self.added = []
            self.commits = 0

        async def execute(self, stmt):
            res = MagicMock()
            res.scalar_one_or_none.return_value = source
            res.scalars.return_value.first.return_value = None
            return res

        def add(self, obj):
            self.added.append(obj)

        async def commit(self):
            self.commits += 1

    db = _DB()
    monkeypatch.setattr(session_service, "get_session", AsyncMock(return_value=session))
    monkeypatch.setattr(session_service, "touch_session", AsyncMock())

    added = await session_service.add_source_to_session(db, session.id, source.id, USER.id)

    assert added is True
    assert session.title == "Attention Is All You Need"
    assert any(isinstance(o, SessionSource) and o.source_id == source.id for o in db.added)
    assert db.commits == 1


@pytest.mark.asyncio
async def test_second_source_does_not_overwrite_session_title(monkeypatch):
    session = ResearchSession(id=uuid.uuid4(), user_id=USER.id, title="Attention Is All You Need")
    session.source_count = 1
    second_source = _make_source(title="BERT: Pre-training of Deep Bidirectional Transformers")

    class _DB:
        def __init__(self):
            self.added = []
            self.commits = 0

        async def execute(self, stmt):
            res = MagicMock()
            res.scalar_one_or_none.return_value = second_source
            res.scalars.return_value.first.return_value = None
            return res

        def add(self, obj):
            self.added.append(obj)

        async def commit(self):
            self.commits += 1

    db = _DB()
    monkeypatch.setattr(session_service, "get_session", AsyncMock(return_value=session))
    monkeypatch.setattr(session_service, "touch_session", AsyncMock())

    added = await session_service.add_source_to_session(db, session.id, second_source.id, USER.id)

    assert added is True
    assert session.title == "Attention Is All You Need"


# ── Bug 2: Failed YouTube / extraction sources never appear in Sources ──────


@pytest.mark.asyncio
async def test_add_source_to_session_rejects_failed_source(monkeypatch):
    session = ResearchSession(id=uuid.uuid4(), user_id=USER.id, title="New Session")
    session.source_count = 0
    failed_yt = _make_source(
        title="YouTube Video (abc12345678)",
        source_type=SourceType.youtube,
        canonical_uri="https://www.youtube.com/watch?v=abc12345678",
        status=SourceStatus.failed,
    )

    class _DB:
        def __init__(self):
            self.added = []
            self.commits = 0

        async def execute(self, stmt):
            res = MagicMock()
            res.scalar_one_or_none.return_value = failed_yt
            return res

        def add(self, obj):
            self.added.append(obj)

        async def commit(self):
            self.commits += 1

    db = _DB()
    monkeypatch.setattr(session_service, "get_session", AsyncMock(return_value=session))

    added = await session_service.add_source_to_session(db, session.id, failed_yt.id, USER.id)

    assert added is False
    assert db.added == []
    assert db.commits == 0
    assert session.title == "New Session"


@pytest.mark.asyncio
async def test_attach_source_endpoint_does_not_link_failed_source(
    async_client: AsyncClient, monkeypatch
):
    session_id = uuid.uuid4()
    failed_source = {
        "id": uuid.uuid4(),
        "user_id": USER.id,
        "source_type": SourceType.youtube,
        "title": "YouTube Video (abc12345678)",
        "canonical_uri": "https://www.youtube.com/watch?v=abc12345678",
        "mime_type": None,
        "status": SourceStatus.failed,
        "metadata_": {"error": source_service.YOUTUBE_EXTRACTION_ERROR},
        "created_at": "2026-01-01T00:00:00Z",
        "updated_at": "2026-01-01T00:00:00Z",
        "last_indexed_at": None,
    }
    failed_obj = SimpleNamespace(**failed_source)
    add_mock = AsyncMock()

    async def fake_db():
        yield MagicMock()

    app.dependency_overrides[get_current_user] = lambda: USER
    app.dependency_overrides[get_db] = fake_db
    monkeypatch.setattr(
        "app.api.v1.sessions.get_session", AsyncMock(return_value=SimpleNamespace(id=session_id))
    )
    monkeypatch.setattr(
        "app.services.source_service.create_source", AsyncMock(return_value=failed_obj)
    )
    monkeypatch.setattr("app.api.v1.sessions.add_source_to_session", add_mock)
    try:
        res = await async_client.post(
            f"/api/v1/sessions/{session_id}/sources",
            json={"url": "https://www.youtube.com/watch?v=abc12345678"},
            headers=AUTH,
        )
    finally:
        app.dependency_overrides.clear()

    assert res.status_code == 201
    assert res.json()["status"] == "failed"
    add_mock.assert_not_awaited()


@pytest.mark.asyncio
async def test_youtube_extraction_failure_does_not_fall_back_to_web_scrape(monkeypatch):
    web_extract = AsyncMock(
        return_value={"text": "YouTube page chrome", "metadata": {"title": "YT"}}
    )
    monkeypatch.setattr(source_service, "extract_url", web_extract)
    monkeypatch.setattr(
        "app.tools.youtube_transcript.YouTubeTranscriptTool.get_transcript",
        AsyncMock(
            return_value={
                "status": "unavailable",
                "title": "Some Video",
                "text": "YouTube video: Some Video. Transcript could not be extracted automatically.",
            }
        ),
    )

    yt_source = _make_source(
        title="YouTube: Video (abc12345678)",
        source_type=SourceType.youtube,
        canonical_uri="https://www.youtube.com/watch?v=abc12345678",
        status=SourceStatus.pending,
    )
    text, title, err = await source_service._extract_from_url(yt_source)

    assert text == ""
    assert title == "Some Video"
    assert err == source_service.YOUTUBE_EXTRACTION_ERROR
    web_extract.assert_not_awaited()


@pytest.mark.asyncio
async def test_source_queries_exclude_failed_sources(monkeypatch):
    sqls: list[str] = []

    class _CapturingDB:
        async def execute(self, stmt):
            sqls.append(
                str(
                    stmt.compile(
                        dialect=postgresql.dialect(), compile_kwargs={"literal_binds": True}
                    )
                )
            )
            res = MagicMock()
            res.scalars.return_value.all.return_value = []
            res.scalar_one_or_none.return_value = uuid.uuid4()
            res.all.return_value = []
            return res

        async def commit(self):
            pass

    db = _CapturingDB()
    monkeypatch.setattr(source_service, "fail_abandoned_ingests", AsyncMock())

    await source_service.get_user_sources(db, USER.id)
    await source_service.count_user_sources_by_kind(db, USER.id)
    await session_service.get_session_sources(db, uuid.uuid4(), USER.id)
    await session_service.get_session_source_ids(db, uuid.uuid4(), USER.id)

    # Check the 4 list/count queries (ignoring the two _owns_session checks)
    source_queries = [s for s in sqls if "FROM sources" in s or "JOIN sources" in s]
    assert len(source_queries) == 4
    for q in source_queries:
        assert "sources.status != 'failed'" in q


@pytest.mark.asyncio
async def test_chat_attach_single_url_ignores_failed_youtube_source(monkeypatch):
    from app.services import chat_service

    failed_yt = _make_source(
        title="YouTube Video (abc12345678)",
        source_type=SourceType.youtube,
        canonical_uri="https://www.youtube.com/watch?v=abc12345678",
        status=SourceStatus.failed,
    )
    add_mock = AsyncMock(return_value=True)
    monkeypatch.setattr(
        "app.services.source_service.create_source", AsyncMock(return_value=failed_yt)
    )
    monkeypatch.setattr("app.services.session_service.add_source_to_session", add_mock)

    source_ids: list[str] = []
    await chat_service._attach_single_url(
        MagicMock(),
        uuid.uuid4(),
        USER.id,
        "https://www.youtube.com/watch?v=abc12345678",
        source_ids,
    )

    assert source_ids == []
    add_mock.assert_not_awaited()
