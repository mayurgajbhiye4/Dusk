"""
Async database session factory.

Uses asyncpg as the PostgreSQL driver with SQLAlchemy 2.x async engine.
"""

from collections.abc import AsyncGenerator

from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.core.config import settings

_connect_args = (
    # Supabase Supavisor Transaction Pooler (port 6543) does not support asyncpg prepared statements.
    {"statement_cache_size": 0}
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
