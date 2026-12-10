"""Unit tests for RetrievalService dedup, hybrid graph merge, rerank, and token packing.

The pgvector query itself is covered by the integration suite. These tests stub the
database, embeddings, graph, and reranker so the packing rules can be checked in isolation.
"""

from __future__ import annotations

import uuid
from types import SimpleNamespace

import pytest

from app.db.models.source import SourceType
from app.services.embedding_service import EmbeddingUnavailable
from app.services.retrieval_service import RetrievalService


class _Rows:
    def __init__(self, rows):
        self._rows = rows

    def all(self):
        return self._rows


class _DB:
    def __init__(self, rows):
        self.rows = rows
        self.statements = []

    async def execute(self, statement):
        self.statements.append(statement)
        return _Rows(self.rows)


def _source(title: str, source_type: SourceType = SourceType.markdown):
    return SimpleNamespace(
        id=uuid.uuid4(),
        source_type=source_type,
        title=title,
        metadata_={"kind": "notes"},
    )


def _chunk(content: str):
    return SimpleNamespace(content=content)


@pytest.fixture
def patched_pipeline(monkeypatch):
    calls = {"embeddings": 0, "graph": 0, "rerank": 0, "limited": 0}

    async def embeddings(texts):
        calls["embeddings"] += 1
        assert texts == ["hybrid retrieval"]
        return [[0.1, 0.2, 0.3]]

    def graph(*, user_id, limit):
        calls["graph"] += 1
        calls["graph_limit"] = limit
        assert user_id
        return [{"id": "node-pg", "label": "pgvector", "type": "Technology"}]

    def rerank(_query, docs, top_k=5):
        calls["rerank"] += 1
        ordered = list(reversed(docs))[:top_k]
        return [{**doc, "rerank_score": 0.9 - index * 0.1} for index, doc in enumerate(ordered)]

    def limit(**kwargs):
        calls["limited"] += 1
        assert kwargs["scope"] == "pipeline:rag_retrieval"
        assert kwargs["identifier"]

    monkeypatch.setattr("app.services.retrieval_service.generate_embeddings", embeddings)
    monkeypatch.setattr("app.services.retrieval_service.graph_engine.get_related_entities", graph)
    monkeypatch.setattr("app.services.retrieval_service.reranker.rerank", rerank)
    monkeypatch.setattr("app.services.retrieval_service.enforce_pipeline_rate_limit", limit)
    return calls


async def test_search_dedups_chunks_merges_graph_nodes_and_packs_reranked_order(patched_pipeline):
    user_id = uuid.uuid4()
    notes = _source("Hybrid Notes", SourceType.txt)
    paper = _source("Attention Paper", SourceType.pdf)
    repeated = "Hybrid retrieval combines pgvector embeddings with lexical IDF scoring."
    db = _DB(
        [
            (_chunk(repeated), notes),
            (_chunk(repeated), notes),
            (_chunk("Scaled dot-product attention stabilizes softmax gradients."), paper),
        ]
    )

    result = await RetrievalService(db).search(
        workspace_id=user_id,
        query="hybrid retrieval",
        top_k=3,
        max_tokens=4000,
    )

    assert patched_pipeline["graph_limit"] == 3
    assert {key: patched_pipeline[key] for key in ("embeddings", "graph", "rerank", "limited")} == {
        "embeddings": 1,
        "graph": 1,
        "rerank": 1,
        "limited": 1,
    }
    assert len(db.statements) == 1
    kinds = [chunk.source_type for chunk in result.chunks]
    # Reranker reverses the candidate list, so the graph node leads.
    assert kinds[0] == "graph"
    assert kinds.count("txt") == 1
    assert "pdf" in kinds
    assert result.chunks[0].score == pytest.approx(0.9)
    assert result.chunks[0].title == "Graph Node: pgvector"
    assert "--- Source [1]: Graph Node: pgvector (graph) ---" in result.packed_context
    assert "Hybrid retrieval combines pgvector" in result.packed_context
    assert result.total_tokens > 0


async def test_search_stops_packing_once_the_token_budget_is_spent(patched_pipeline, monkeypatch):
    short = "IDF score."  # 10 chars -> 2 estimated tokens
    long = "x" * 80  # 20 estimated tokens
    db = _DB(
        [
            (_chunk(short), _source("Short Note")),
            (_chunk(long), _source("Long Note")),
        ]
    )

    def keep_order(_query, docs, top_k=5):
        return [{**doc, "rerank_score": 0.8} for doc in docs[:top_k]]

    monkeypatch.setattr("app.services.retrieval_service.reranker.rerank", keep_order)

    result = await RetrievalService(db).search(
        workspace_id=uuid.uuid4(),
        query="hybrid retrieval",
        top_k=5,
        max_tokens=3,
    )

    assert [chunk.title for chunk in result.chunks] == ["Short Note"]
    assert "Long Note" not in result.packed_context
    assert result.total_tokens == len(short) // 4
    assert patched_pipeline["embeddings"] == 1
    assert patched_pipeline["graph"] == 1


async def test_search_returns_empty_when_embeddings_are_unavailable(monkeypatch):
    async def unavailable(_texts):
        raise EmbeddingUnavailable("no gemini key")

    def graph(**_kwargs):
        raise AssertionError("graph search should not run without a query vector")

    monkeypatch.setattr("app.services.retrieval_service.generate_embeddings", unavailable)
    monkeypatch.setattr("app.services.retrieval_service.graph_engine.get_related_entities", graph)
    monkeypatch.setattr(
        "app.services.retrieval_service.enforce_pipeline_rate_limit", lambda **_kwargs: None
    )

    result = await RetrievalService(_DB([])).search(uuid.uuid4(), "hybrid retrieval")
    assert result.chunks == []
    assert result.packed_context == ""
    assert result.total_tokens == 0


async def test_search_packs_graph_context_when_the_library_has_no_chunks(patched_pipeline):
    result = await RetrievalService(_DB([])).search(
        workspace_id=uuid.uuid4(),
        query="hybrid retrieval",
        top_k=3,
        max_tokens=1000,
    )
    assert len(result.chunks) == 1
    assert result.chunks[0].source_type == "graph"
    assert result.chunks[0].document_id == "node-pg"
    assert "Entity: pgvector (Technology)" in result.packed_context
