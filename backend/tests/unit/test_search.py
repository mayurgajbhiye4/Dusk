"""Universal search: owner-scoped, best match first, and the graph searched only within the user's documents."""

import uuid
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from httpx import AsyncClient
from sqlalchemy.dialects import postgresql

from app.api.deps import get_current_user, get_db
from app.graph.engine import graph_engine
from app.main import app
from app.schemas.search import SearchResults
from app.services import search_service

USER = SimpleNamespace(id=uuid.uuid4(), email="ada@example.com", name="Ada", is_active=True)
AUTH = {"Authorization": "Bearer t"}


@pytest.fixture
def signed_in():
    async def fake_db():
        yield MagicMock()

    app.dependency_overrides[get_current_user] = lambda: USER
    app.dependency_overrides[get_db] = fake_db
    yield
    app.dependency_overrides.clear()


class CapturingDB:
    def __init__(self, rows=None):
        self.sql: list[str] = []
        self._rows = rows or []

    async def execute(self, stmt):
        self.sql.append(
            str(stmt.compile(dialect=postgresql.dialect(), compile_kwargs={"literal_binds": True}))
        )
        result = MagicMock()
        result.all.return_value = self._rows
        result.scalars.return_value.all.return_value = self._rows
        return result


# ── Route ───────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
@pytest.mark.parametrize("query", ["", "?q=", f"?q={'x' * 201}", "?q=a&limit=0", "?q=a&limit=21"])
async def test_bad_queries_are_rejected(async_client: AsyncClient, signed_in, query):
    res = await async_client.get(f"/api/v1/search{query}", headers=AUTH)
    assert res.status_code == 422


@pytest.mark.asyncio
async def test_route_searches_for_the_signed_in_user(
    async_client: AsyncClient, signed_in, monkeypatch
):
    seen = {}

    async def fake(db, user_id, q, limit):
        seen.update(user_id=user_id, q=q, limit=limit)
        return SearchResults(query=q)

    monkeypatch.setattr("app.api.v1.search.search_everything", fake)
    res = await async_client.get("/api/v1/search?q=vibe&limit=7", headers=AUTH)
    assert res.status_code == 200
    assert seen == {"user_id": USER.id, "q": "vibe", "limit": 7}
    assert res.json()["graph_available"] is True


@pytest.mark.asyncio
async def test_route_needs_a_signed_in_user(async_client: AsyncClient):
    res = await async_client.get(
        "/api/v1/search?q=vibe", headers={"Authorization": "Bearer not-a-jwt"}
    )
    assert res.status_code == 401


# ── Postgres ────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_sessions_are_the_users_and_ranked_by_name():
    db = CapturingDB()
    await search_service.search_sessions(db, USER.id, "50%_vibe", limit=5)
    sql = db.sql[0]
    assert "research_sessions.user_id =" in sql
    # Wildcards in the query are escaped, so '%' or '_' don't match everything
    assert "50/%%/_vibe" in sql
    assert "research_sessions.session_summary" in sql  # the summary is searched too
    assert "CASE WHEN" in sql
    assert "LIMIT 5" in sql


@pytest.mark.asyncio
async def test_sources_are_the_users_and_searching_writes_nothing():
    db = CapturingDB()
    await search_service.search_sources(db, USER.id, "react", limit=3)
    assert len(db.sql) == 1  # no abandoned-ingest sweep, unlike listing the library
    assert "sources.user_id =" in db.sql[0]
    assert "LIMIT 3" in db.sql[0]


@pytest.mark.asyncio
async def test_everything_combines_groups_and_skips_the_graph_when_it_is_down(monkeypatch):
    now = datetime.utcnow()
    session = SimpleNamespace(
        id=uuid.uuid4(),
        user_id=USER.id,
        title="Vibe coding",
        status="active",
        source_policy="source_first",
        session_summary=None,
        last_activity_at=now,
        created_at=now,
        updated_at=now,
    )

    async def sessions(db, user_id, q, limit):
        session.source_count = 2
        return [session]

    async def sources(db, user_id, q, limit):
        return []

    monkeypatch.setattr(search_service, "search_sessions", sessions)
    monkeypatch.setattr(search_service, "search_sources", sources)
    monkeypatch.setattr(type(graph_engine), "driver", property(lambda self: None))
    called = MagicMock()
    monkeypatch.setattr(graph_engine, "search_graph", called)

    result = await search_service.search_everything(MagicMock(), USER.id, "  vibe   coding ")
    assert result.query == "vibe coding"
    assert [s.title for s in result.sessions] == ["Vibe coding"]
    assert result.sessions[0].source_count == 2
    assert result.graph_available is False
    called.assert_not_called()


@pytest.mark.asyncio
async def test_everything_returns_empty_for_whitespace_only_query(monkeypatch):
    sessions_called = MagicMock()
    sources_called = MagicMock()
    graph_called = MagicMock()
    monkeypatch.setattr(search_service, "search_sessions", sessions_called)
    monkeypatch.setattr(search_service, "search_sources", sources_called)
    monkeypatch.setattr(graph_engine, "search_graph", graph_called)

    result = await search_service.search_everything(MagicMock(), USER.id, "   \t  ")
    assert result.query == ""
    assert result.sessions == []
    assert result.sources == []
    assert result.entities == []
    assert result.relations == []
    sessions_called.assert_not_called()
    sources_called.assert_not_called()
    graph_called.assert_not_called()


# ── Graph ───────────────────────────────────────────────────────────────────


def test_graph_search_stays_within_the_users_documents(monkeypatch):
    reads = []

    def read(q, p=None):
        reads.append((q, p))
        if "AS from_id" in q:
            return [
                {
                    "from_id": "a",
                    "from_label": "Vibe Coding",
                    "from_type": "Concept",
                    "relationship": "DEPENDS_ON",
                    "description": None,
                    "to_id": "b",
                    "to_label": "LLM",
                    "to_type": "Technology",
                    "source_ids": ["s1"],
                }
            ]
        return [{"id": "a", "label": "Vibe Coding", "type": "Concept", "source_ids": ["s1"]}]

    monkeypatch.setattr(type(graph_engine), "driver", property(lambda self: object()))
    monkeypatch.setattr(graph_engine, "_execute_read", read)
    found = graph_engine.search_graph("  Vibe  CODING ", "u1", limit=4)

    assert len(found["entities"]) == 1
    assert len(found["relations"]) == 1
    for query, params in reads:
        assert "(:User {id: $user_id})<-[:EXTRACTED_FROM]-(d:Document)" in query
        assert params["user_id"] == "u1"
        assert params["q"] == "vibe coding"  # lower-cased, spaces collapsed
        assert params["limit"] == 4
    entity_q, relation_q = reads[0][0], reads[1][0]
    assert "toLower(coalesce(n.description, ''))" in entity_q
    # A relation's both ends are mentioned by the same one of the user's documents
    assert "(a)-[r]->(b)<-[:MENTIONS]-(d)" in relation_q
    assert "type(r) IN $research" in relation_q


def test_graph_search_does_nothing_for_a_blank_query(monkeypatch):
    monkeypatch.setattr(type(graph_engine), "driver", property(lambda self: object()))
    read = MagicMock()
    monkeypatch.setattr(graph_engine, "_execute_read", read)
    assert graph_engine.search_graph("   ", "u1") == {"entities": [], "relations": []}
    read.assert_not_called()
