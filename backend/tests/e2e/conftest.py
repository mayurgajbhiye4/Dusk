"""Fixtures for full HTTP E2E tests over FastAPI + JWT auth + PostgreSQL pgvector + Stateful KG."""

from __future__ import annotations

import uuid
from collections.abc import AsyncGenerator
from typing import Any

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.api.deps import get_db as deps_get_db
from app.core.rate_limit import limiter_backend
from app.db.session import get_db as session_get_db
from app.main import app
from tests.pipeline_harness import (
    StatefulKnowledgeGraph,
    cleanup_test_users,
    create_isolated_pg_engine,
    drain_background_graph_tasks,
    install_deterministic_genai_embeddings,
    install_stateful_knowledge_graph,
)


@pytest.fixture(autouse=True)
def _reset_e2e_limits_and_reranker(monkeypatch):
    limiter_backend.reset()
    monkeypatch.setattr("app.agent.nodes.reranker.score_texts", lambda query, texts: None)
    yield
    limiter_backend.reset()


@pytest.fixture
def e2e_embeddings(monkeypatch):
    return install_deterministic_genai_embeddings(monkeypatch)


@pytest.fixture
def e2e_graph(monkeypatch) -> StatefulKnowledgeGraph:
    return install_stateful_knowledge_graph(monkeypatch)


@pytest.fixture
async def e2e_env(
    e2e_embeddings,
    e2e_graph,
) -> AsyncGenerator[dict[str, Any], None]:
    """Full HTTP E2E environment:
    - Real PostgreSQL + pgvector database overriding `get_db`
    - Real `/api/v1/auth/register` + `/api/v1/auth/login` JWT flow
    - Automatic cascade cleanup of all registered test accounts
    """
    engine = await create_isolated_pg_engine()
    factory = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
    tracked_emails: set[str] = set()
    tracked_user_ids: set[uuid.UUID] = set()

    async def override_get_db() -> AsyncGenerator[AsyncSession, None]:
        async with factory() as db_session:
            yield db_session

    app.dependency_overrides[deps_get_db] = override_get_db
    app.dependency_overrides[session_get_db] = override_get_db

    try:
        async with AsyncClient(
            transport=ASGITransport(app=app),
            base_url="http://testserver",
        ) as client:

            async def register_and_login(
                prefix: str = "e2e",
            ) -> tuple[dict[str, str], dict[str, Any]]:
                email = f"{prefix}-{uuid.uuid4()}@example.com"
                password = "E2eStrongPassword123!"
                tracked_emails.add(email)

                reg_res = await client.post(
                    "/api/v1/auth/register",
                    json={"email": email, "name": "E2E Researcher", "password": password},
                )
                assert reg_res.status_code == 201, reg_res.text
                user_data = reg_res.json()["data"]
                tracked_user_ids.add(uuid.UUID(user_data["id"]))

                login_res = await client.post(
                    "/api/v1/auth/login",
                    json={"email": email, "password": password},
                )
                assert login_res.status_code == 200, login_res.text
                token = login_res.json()["data"]["access_token"]
                headers = {"Authorization": f"Bearer {token}"}
                return headers, user_data

            headers, user_data = await register_and_login("primary")
            yield {
                "client": client,
                "headers": headers,
                "user": user_data,
                "graph": e2e_graph,
                "register_and_login": register_and_login,
            }
    finally:
        await drain_background_graph_tasks()
        app.dependency_overrides.clear()
        await cleanup_test_users(factory, tracked_emails, tracked_user_ids)
        await engine.dispose()
