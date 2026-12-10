"""Session status only moves along the documented lifecycle."""

import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.db.models.research_session import SessionStatus
from app.schemas.sessions import SessionUpdate
from app.services import session_service
from app.services.session_lifecycle import InvalidSessionTransition, transition_session


def _session(status=SessionStatus.draft):
    return SimpleNamespace(status=status)


@pytest.mark.parametrize(
    ("start", "end"),
    [
        (SessionStatus.draft, SessionStatus.active),
        (SessionStatus.draft, SessionStatus.archived),
        (SessionStatus.active, SessionStatus.archived),
        (SessionStatus.archived, SessionStatus.active),
    ],
)
def test_allows_archive_and_restore(start, end):
    session = _session(start)
    transition_session(session, end)
    assert session.status == end


def test_repeating_the_current_status_changes_nothing():
    session = _session(SessionStatus.active)
    transition_session(session, SessionStatus.active)
    assert session.status == SessionStatus.active


@pytest.mark.parametrize(
    ("start", "end"),
    [
        (SessionStatus.active, SessionStatus.draft),
        (SessionStatus.archived, SessionStatus.draft),
    ],
)
def test_rejects_returning_to_draft(start, end):
    session = _session(start)
    with pytest.raises(InvalidSessionTransition):
        transition_session(session, end)
    assert session.status == start


@pytest.mark.asyncio
async def test_update_session_refuses_an_illegal_status_without_saving(monkeypatch):
    session = SimpleNamespace(
        id=uuid.uuid4(),
        title="Original",
        session_summary=None,
        status=SessionStatus.active,
        source_policy="source_first",
        is_pinned=False,
        source_count=1,
    )

    async def fake_get_session(db, session_id, user_id):
        return session

    db = SimpleNamespace(commit=AsyncMock(), refresh=AsyncMock())
    monkeypatch.setattr(session_service, "get_session", fake_get_session)

    with pytest.raises(InvalidSessionTransition):
        await session_service.update_session(
            db,
            session_id=session.id,
            session_in=SessionUpdate(title="Renamed", status=SessionStatus.draft),
            user_id=uuid.uuid4(),
        )

    assert session.status == SessionStatus.active
    assert session.title == "Original"
    db.commit.assert_not_awaited()
