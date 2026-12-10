"""Fixtures for full AI pipeline integration tests backed by PostgreSQL + pgvector."""

from __future__ import annotations

import uuid
from collections.abc import AsyncGenerator

import pytest
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.rate_limit import limiter_backend
from app.core.security import hash_password
from app.db.models.user import User
from tests.pipeline_harness import (
    StatefulKnowledgeGraph,
    cleanup_test_users,
    create_isolated_pg_engine,
    drain_background_graph_tasks,
    install_deterministic_genai_embeddings,
    install_stateful_knowledge_graph,
)


@pytest.fixture(autouse=True)
def _reset_pipeline_state(monkeypatch):
    """Reset rate limiters, disable external HuggingFace downloads, and wire deterministic embeddings."""
    limiter_backend.reset()
    monkeypatch.setattr("app.agent.nodes.reranker.score_texts", lambda query, texts: None)
    yield
    limiter_backend.reset()


@pytest.fixture
def embed_client(monkeypatch):
    return install_deterministic_genai_embeddings(monkeypatch)


@pytest.fixture
def knowledge_graph(monkeypatch) -> StatefulKnowledgeGraph:
    return install_stateful_knowledge_graph(monkeypatch)


@pytest.fixture
async def pg_db() -> AsyncGenerator[tuple[AsyncSession, User], None]:
    """Yield a live PostgreSQL + pgvector session and an isolated User cleaned up on teardown."""
    engine = await create_isolated_pg_engine()
    factory = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
    user_id = uuid.uuid4()
    email = f"integration-{user_id}@example.com"

    async with factory() as session:
        user = User(
            id=user_id,
            email=email,
            name="Integration Researcher",
            password_hash=hash_password("IntegrationPass123!"),
            is_active=True,
        )
        session.add(user)
        await session.commit()
        await session.refresh(user)

        try:
            yield session, user
        finally:
            await drain_background_graph_tasks()

    await cleanup_test_users(factory, {email}, {user_id})
    await engine.dispose()
