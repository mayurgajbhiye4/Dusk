"""Unit tests for Curiosity / Starter Prompts caching optimizations."""

import time
from unittest.mock import AsyncMock

import pytest

from app.memory import store


def test_graph_hash_is_order_independent():
    sources_a = [{"doc_id": "d1", "ts": 100}, {"doc_id": "d2", "ts": 200}]
    sources_b = [{"doc_id": "d2", "ts": 200}, {"doc_id": "d1", "ts": 100}]
    inter_a = [{"label": "RAG", "rel": "EXPLORED"}, {"label": "Graph", "rel": "LIKES"}]
    inter_b = [{"label": "Graph", "rel": "LIKES"}, {"label": "RAG", "rel": "EXPLORED"}]

    h1 = store._compute_graph_hash(sources_a, inter_a)
    h2 = store._compute_graph_hash(sources_b, inter_b)
    assert h1 == h2
    assert len(h1) == 64


def test_chat_interaction_does_not_invalidate_prompts_cache(monkeypatch):
    from types import SimpleNamespace

    uid = "user-cache-keep"
    store._PROMPTS_CACHE.clear()
    store._cache_prompts(uid, "hash-1", ["Q1?", "Q2?"])

    fake_engine = SimpleNamespace(
        driver=object(),
        _execute_read=lambda *a, **k: [],
        _execute_write=lambda *a, **k: None,
    )
    monkeypatch.setattr(store, "graph_engine", fake_engine)

    mem_store = store.UserMemoryStore(uid)
    mem_store.record_chat_interaction("What is hybrid search?")

    assert store._get_cached_prompts(uid, "hash-1") == ["Q1?", "Q2?"]


def test_cache_ttl_survives_past_old_three_minute_window():
    uid = "user-ttl-test"
    store._PROMPTS_CACHE.clear()
    store._PROMPTS_CACHE[uid] = {
        "timestamp": time.time() - 3600,  # 1 hour old
        "hash": "hash-ttl",
        "prompts": ["Cached Q1?", "Cached Q2?"],
    }
    assert store._CACHE_TTL_SECONDS == 86400
    assert store._get_cached_prompts(uid, "hash-ttl") == ["Cached Q1?", "Cached Q2?"]


@pytest.mark.asyncio
async def test_suggest_prompts_uses_l2_db_cache_after_l1_restart(monkeypatch):
    uid = "user-l2-test"
    store._PROMPTS_CACHE.clear()

    sources = [
        {"doc_id": "d1", "title": "RAG Paper", "ts": 100, "entities": ["RAG"], "related": []}
    ]
    mem_store = store.UserMemoryStore(uid)

    monkeypatch.setattr(mem_store, "cleanup_legacy_query_nodes", lambda: None)
    monkeypatch.setattr(
        mem_store, "_fetch_graph_context", AsyncMock(return_value=(sources, [], []))
    )

    llm_mock = AsyncMock(return_value=["LLM Q1?", "LLM Q2?"])
    monkeypatch.setattr(mem_store, "_generate_llm_prompts", llm_mock)
    monkeypatch.setattr(
        store,
        "_get_db_cached_prompts",
        AsyncMock(return_value=["Persisted Q1?", "Persisted Q2?"]),
    )
    save_mock = AsyncMock()
    monkeypatch.setattr(store, "_save_db_cached_prompts", save_mock)

    prompts = await mem_store.suggest_prompts(force_refresh=False)
    assert prompts == ["Persisted Q1?", "Persisted Q2?"]
    llm_mock.assert_not_awaited()
    # L1 should now be warmed
    expected_hash = store._compute_graph_hash(sources, [])
    assert store._get_cached_prompts(uid, expected_hash) == ["Persisted Q1?", "Persisted Q2?"]

    # Manual refresh bypasses both L1 and L2 and saves fresh prompts
    fresh = await mem_store.suggest_prompts(force_refresh=True)
    assert fresh == ["LLM Q1?", "LLM Q2?"]
    llm_mock.assert_awaited_once()
    save_mock.assert_awaited_once_with(uid, expected_hash, ["LLM Q1?", "LLM Q2?"])
