"""User model."""

from sqlalchemy import Boolean, String
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db.base import Base, TimestampMixin, UUIDMixin

CASCADE_DELETE_ORPHAN = "all, delete-orphan"


class User(Base, UUIDMixin, TimestampMixin):
    __tablename__ = "users"

    email: Mapped[str] = mapped_column(String(320), unique=True, index=True, nullable=False)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    password_hash: Mapped[str | None] = mapped_column(String(255), nullable=True)
    avatar_url: Mapped[str | None] = mapped_column(String(1024), nullable=True)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)

    # Relationships
    oauth_accounts = relationship(
        "OAuthAccount", back_populates="user", cascade=CASCADE_DELETE_ORPHAN
    )
    research_sessions = relationship(
        "ResearchSession", back_populates="user", cascade=CASCADE_DELETE_ORPHAN
    )
    sources = relationship("Source", back_populates="user", cascade=CASCADE_DELETE_ORPHAN)

    def __repr__(self) -> str:
        return f"<User {self.email}>"
