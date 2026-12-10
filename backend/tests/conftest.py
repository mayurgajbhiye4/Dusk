import os
from collections.abc import AsyncGenerator
from pathlib import Path

import pytest
from dotenv import dotenv_values
from httpx import ASGITransport, AsyncClient

_BACKEND_ENV = Path(__file__).resolve().parents[1] / ".env"
if _BACKEND_ENV.exists():
    _env_vals = dotenv_values(_BACKEND_ENV)
    for _db_key in ("DATABASE_URL", "DATABASE_URL_SYNC"):
        if _db_key not in os.environ and _env_vals.get(_db_key):
            os.environ[_db_key] = str(_env_vals[_db_key])

os.environ.setdefault("GEMINI_API_KEY", "test-key")
os.environ.setdefault("HF_HUB_OFFLINE", "1")

from app.main import app  # noqa: E402


@pytest.fixture
async def async_client() -> AsyncGenerator[AsyncClient, None]:
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        yield client


@pytest.fixture(autouse=True)
def _public_dns(monkeypatch):
    """Every host resolves to a public address unless a test says otherwise, so no test does real DNS."""

    async def resolve(host: str, port: int) -> list[str]:
        return ["93.184.216.34"]

    monkeypatch.setattr("app.utils.text_security._resolve_host", resolve)
