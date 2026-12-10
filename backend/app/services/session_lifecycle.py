"""
The state machine for a research session's status. Every write to `ResearchSession.status` goes through here.

    draft ──> active ⇄ archived
      │                  ^
      └──────────────────┘

A session is created as `draft`. Archiving and restoring are the only later moves. Setting the status
it already has is a no-op, so a client can resend the current value.
"""

from app.db.models.research_session import ResearchSession, SessionStatus

TRANSITIONS: dict[SessionStatus, frozenset[SessionStatus]] = {
    SessionStatus.draft: frozenset(
        {SessionStatus.draft, SessionStatus.active, SessionStatus.archived}
    ),
    SessionStatus.active: frozenset({SessionStatus.active, SessionStatus.archived}),
    SessionStatus.archived: frozenset({SessionStatus.active, SessionStatus.archived}),
}


class InvalidSessionTransition(ValueError):
    """A code path tried a status change the lifecycle doesn't allow."""


def transition_session(session: ResearchSession, to: SessionStatus) -> None:
    """Moves a session to `to`. Repeating the status it already has changes nothing."""
    current = (
        session.status
        if isinstance(session.status, SessionStatus)
        else SessionStatus(session.status)
    )
    target = to if isinstance(to, SessionStatus) else SessionStatus(to)
    if target not in TRANSITIONS[current]:
        raise InvalidSessionTransition(f"Session cannot go from {current.value} to {target.value}")
    if current != target:
        session.status = target
