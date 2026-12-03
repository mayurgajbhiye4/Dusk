"""Persistent cache for LLM-generated curiosity / starter prompts per user."""

import uuid
from datetime import UTC, datetime

from sqlalchemy import JSON, DateTime, ForeignKey, String
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class CuriosityPromptCache(Base):
    __tablename__ = "curiosity_prompt_caches"

    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    graph_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    prompts: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=lambda: datetime.now(UTC), nullable=False
    )

    def __repr__(self) -> str:
        return f"<CuriosityPromptCache user={self.user_id} hash={self.graph_hash[:8]}>"
