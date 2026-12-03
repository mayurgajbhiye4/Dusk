"""A new session can only start with sources its creator owns."""

import uuid
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from httpx import AsyncClient
from sqlalchemy.dialects import postgresql

from app.api.deps import get_current_user, get_db
from app.db.models.session_source import SessionSource
from app.main import app
from app.schemas.sessions import SessionCreate
from app.services import session_service

USER = SimpleNamespace(id=uuid.uuid4(), email="ada@example.com", name="Ada", is_active=True)
AUTH = {"Authorization": "Bearer t"}


class FakeDB:
    """Answers the ownership count with `owned` and records what gets written."""

    def __init__(self, owned: int = 0):
        self.owned = owned
        self.sql: list[str] = []
        self.added: list = []
        self.commits = 0

    async def execute(self, stmt):
        self.sql.append(
            str(stmt.compile(dialect=postgresql.dialect(), compile_kwargs={"literal_binds": True}))
        )
        result = MagicMock()
        result.scalar_one.return_value = self.owned
        return result

    def add(self, obj):
        self.added.append(obj)

    async def flush(self):
        for obj in self.added:
            if getattr(obj, "id", None) is None:
                obj.id = uuid.uuid4()

    async def commit(self):
        self.commits += 1

    async def refresh(self, obj):
        pass


@pytest.mark.asyncio
async def test_someone_elses_source_rejects_the_whole_session():
    mine, theirs = uuid.uuid4(), uuid.uuid4()
    db = FakeDB(owned=1)  # only one of the two is the user's
    result = await session_service.create_session(
        db, SessionCreate(source_ids=[mine, theirs]), USER.id
    )
    assert result is None
    assert "sources.user_id =" in db.sql[0]
    assert db.added == []  # nothing written, no orphan session
    assert db.commits == 0


@pytest.mark.asyncio
async def test_own_sources_are_attached_once_each():
    a, b = uuid.uuid4(), uuid.uuid4()
    db = FakeDB(owned=2)
    session = await session_service.create_session(db, SessionCreate(source_ids=[a, b, a]), USER.id)
    assert session is not None
    assert session.source_count == 2
    links = [o for o in db.added if isinstance(o, SessionSource)]
    assert [link.source_id for link in links] == [a, b]
    assert all(link.session_id == session.id for link in links)
    assert db.commits == 1  # session and its sources land together


@pytest.mark.asyncio
async def test_no_sources_skips_the_ownership_query():
    db = FakeDB()
    session = await session_service.create_session(db, SessionCreate(), USER.id)
    assert session is not None
    assert session.source_count == 0
    assert db.sql == []


@pytest.mark.asyncio
async def test_endpoint_answers_404_for_a_foreign_source(async_client: AsyncClient, monkeypatch):
    async def fake_db():
        yield MagicMock()

    async def rejected(*args, **kwargs):
        return None

    app.dependency_overrides[get_current_user] = lambda: USER
    app.dependency_overrides[get_db] = fake_db
    monkeypatch.setattr("app.api.v1.sessions.create_session", rejected)
    try:
        res = await async_client.post(
            "/api/v1/sessions/", json={"source_ids": [str(uuid.uuid4())]}, headers=AUTH
        )
    finally:
        app.dependency_overrides.clear()
    assert res.status_code == 404


class LinkDB:
    """Answers the source-ownership lookup with `owned_id`, finds no existing link, and records what gets written."""

    def __init__(self, owned_id: uuid.UUID | None):
        self.owned_id = owned_id
        self.sql: list[str] = []
        self.added: list = []
        self.commits = 0

    async def execute(self, stmt):
        self.sql.append(
            str(stmt.compile(dialect=postgresql.dialect(), compile_kwargs={"literal_binds": True}))
        )
        result = MagicMock()
        result.scalar_one_or_none.return_value = self.owned_id
        result.scalars.return_value.first.return_value = None
        return result

    def add(self, obj):
        self.added.append(obj)

    async def commit(self):
        self.commits += 1


@pytest.fixture
def owned_session(monkeypatch):
    """The session is the user's; touching it does nothing."""

    async def found(*args, **kwargs):
        return SimpleNamespace(id=uuid.uuid4())

    async def touched(*args, **kwargs):
        return None

    monkeypatch.setattr(session_service, "get_session", found)
    monkeypatch.setattr(session_service, "touch_session", touched)


@pytest.mark.asyncio
async def test_adding_someone_elses_source_to_a_session_is_refused(owned_session):
    db = LinkDB(owned_id=None)
    added = await session_service.add_source_to_session(db, uuid.uuid4(), uuid.uuid4(), USER.id)
    assert added is False
    assert "sources.user_id =" in db.sql[0]
    assert db.added == []
    assert db.commits == 0


@pytest.mark.asyncio
async def test_adding_an_own_source_links_it(owned_session):
    session_id, source_id = uuid.uuid4(), uuid.uuid4()
    db = LinkDB(owned_id=source_id)
    added = await session_service.add_source_to_session(db, session_id, source_id, USER.id)
    assert added is True
    links = [o for o in db.added if isinstance(o, SessionSource)]
    assert [(link.session_id, link.source_id) for link in links] == [(session_id, source_id)]
    assert db.commits == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(("linked", "status_code"), [(False, 404), (True, 204)])
async def test_attach_existing_source_endpoint(
    async_client: AsyncClient, monkeypatch, linked, status_code
):
    async def fake_db():
        yield MagicMock()

    async def add(*args, **kwargs):
        return linked

    app.dependency_overrides[get_current_user] = lambda: USER
    app.dependency_overrides[get_db] = fake_db
    monkeypatch.setattr("app.api.v1.sessions.add_source_to_session", add)
    try:
        res = await async_client.put(
            f"/api/v1/sessions/{uuid.uuid4()}/sources/{uuid.uuid4()}", headers=AUTH
        )
    finally:
        app.dependency_overrides.clear()
    assert res.status_code == status_code
