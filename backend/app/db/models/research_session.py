"""ResearchSession model."""

import enum
import uuid
from datetime import datetime

from sqlalchemy import Boolean, DateTime, ForeignKey, String, false
from sqlalchemy import Enum as SQLEnum
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db.base import Base, TimestampMixin, UUIDMixin

CASCADE_DELETE_ORPHAN = "all, delete-orphan"


class SessionStatus(str, enum.Enum):
    draft = "draft"
    active = "active"
    archived = "archived"


class SessionMode(str, enum.Enum):
    # Legacy: sessions used to be split into ask/research. All sessions are now research;
    # `ask` stays in the DB enum only so old rows and downgrades keep working.
    ask = "ask"
    research = "research"


class SourcePolicy(str, enum.Enum):
    source_only = "source_only"
    source_first = "source_first"


class ResearchSession(Base, UUIDMixin, TimestampMixin):
    __tablename__ = "research_sessions"

    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), index=True, nullable=False
    )
    title: Mapped[str] = mapped_column(String(255), nullable=False, default="New Session")
    status: Mapped[SessionStatus] = mapped_column(
        SQLEnum(SessionStatus), nullable=False, default=SessionStatus.draft
    )
    source_policy: Mapped[SourcePolicy] = mapped_column(
        SQLEnum(SourcePolicy), nullable=False, default=SourcePolicy.source_first
    )
    mode: Mapped[SessionMode] = mapped_column(
        SQLEnum(SessionMode), nullable=False, default=SessionMode.research
    )

    session_summary: Mapped[str | None] = mapped_column(String, nullable=True)
    memory_summary: Mapped[str | None] = mapped_column(String, nullable=True)
    is_pinned: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=false()
    )

    last_activity_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)

    # Relationships
    user = relationship("User", back_populates="research_sessions")
    session_sources = relationship(
        "SessionSource", back_populates="session", cascade=CASCADE_DELETE_ORPHAN
    )
    chat_messages = relationship(
        "ChatMessage", back_populates="session", cascade=CASCADE_DELETE_ORPHAN
    )
    memories = relationship(
        "SessionMemory", back_populates="session", cascade=CASCADE_DELETE_ORPHAN
    )

    def __repr__(self) -> str:
        return f"<ResearchSession {self.id}>"
