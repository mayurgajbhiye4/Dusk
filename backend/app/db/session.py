"""
Async database session factory.

Uses asyncpg as the PostgreSQL driver with SQLAlchemy 2.x async engine.
"""

from collections.abc import AsyncGenerator
from uuid import uuid4

from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.core.config import settings

_connect_args = (
    # Supabase Supavisor Transaction Pooler (port 6543) does not support shared named prepared
    # statements across connections: disable both asyncpg and SQLAlchemy statement caches and
    # use unique statement names so SQLAlchemy's dialect never collides on __asyncpg_stmt_1__.
    {
        "statement_cache_size": 0,
        "prepared_statement_cache_size": 0,
        "prepared_statement_name_func": lambda: f"__asyncpg_{uuid4()}__",
    }
    if settings.DATABASE_URL.startswith("postgresql+asyncpg")
    else {}
)

engine = create_async_engine(
    settings.DATABASE_URL,
    echo=False,  # SQL echoing is off — controlled via logging.py (sqlalchemy.engine level)
    pool_size=5,
    max_overflow=5,
    pool_pre_ping=True,
    connect_args=_connect_args,
)

async_session_factory = async_sessionmaker(
    engine,
    class_=AsyncSession,
    expire_on_commit=False,
)


async def get_db() -> AsyncGenerator[AsyncSession, None]:
    """FastAPI dependency that yields an async database session."""
    async with async_session_factory() as session:
        try:
            yield session
        finally:
            await session.close()
