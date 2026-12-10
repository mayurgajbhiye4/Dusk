"""Unit tests for the 5 embedding pipeline optimizations."""

import hashlib
import uuid
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.agent import nodes
from app.core.config import settings
from app.core.rate_limit import limiter_backend
from app.db.models.source import Source, SourceStatus, SourceType
from app.services import embedding_service, memory_service, source_service


@pytest.fixture(autouse=True)
def _reset_cache_and_limits():
    embedding_service.clear_embedding_cache()
    limiter_backend.reset()
    yield
    embedding_service.clear_embedding_cache()


async def test_query_embedding_cache_and_client_reuse(monkeypatch):
    monkeypatch.setattr(settings, "GEMINI_API_KEY", "test-key")
    dims = settings.EMBEDDING_DIMENSIONS
    client = MagicMock()
    client.models.embed_content.side_effect = lambda model, contents, config: MagicMock(
        embeddings=[MagicMock(values=[float(len(c))] * dims) for c in contents]
    )
    client_ctor = MagicMock(return_value=client)
    monkeypatch.setattr("google.genai.Client", client_ctor)

    # First call hits Gemini
    v1 = await embedding_service.generate_embeddings(["What is RAG?"])
    # Exact / case-normalized repeat hits cache (0 new API calls)
    v2 = await embedding_service.generate_embeddings(["  what is rag?  "])
    # Partial overlap only sends the miss ("HyDE retrieval") to Gemini
    v3 = await embedding_service.generate_embeddings(["What is RAG?", "HyDE retrieval"])

    assert v1 == v2
    assert v3[0] == v1[0]
    assert client_ctor.call_count == 1  # genai.Client singleton reused
    assert client.models.embed_content.call_count == 2
    assert client.models.embed_content.call_args_list[1].kwargs["contents"] == ["HyDE retrieval"]


async def test_batch_size_uses_100_per_request(monkeypatch):
    monkeypatch.setattr(settings, "GEMINI_API_KEY", "test-key")
    dims = settings.EMBEDDING_DIMENSIONS
    client = MagicMock()
    client.models.embed_content.side_effect = lambda model, contents, config: MagicMock(
        embeddings=[MagicMock(values=[0.1] * dims) for _ in contents]
    )
    monkeypatch.setattr("google.genai.Client", MagicMock(return_value=client))

    # 150 chunks -> 2 calls (100 + 50), instead of 3 calls at batch_size=64
    chunks = [f"chunk {i} " + ("x" * 600) for i in range(150)]
    vectors = await embedding_service.generate_embeddings(chunks)

    assert len(vectors) == 150
    assert client.models.embed_content.call_count == 2
    assert len(client.models.embed_content.call_args_list[0].kwargs["contents"]) == 100
    assert len(client.models.embed_content.call_args_list[1].kwargs["contents"]) == 50


async def test_skip_retrieval_embedding_when_library_and_memory_empty(monkeypatch):
    embed_mock = AsyncMock(return_value=[[0.1] * settings.EMBEDDING_DIMENSIONS])
    monkeypatch.setattr(nodes, "generate_embeddings", embed_mock)

    db = AsyncMock()
    db.add = MagicMock()
    empty_res = MagicMock()
    empty_res.scalar.return_value = False
    db.execute.return_value = empty_res

    chunks, found, memories = await nodes._retrieve_library_and_memories(
        db=db,
        user_id=str(uuid.uuid4()),
        user_uuid=uuid.uuid4(),
        session_uuid=uuid.uuid4(),
        queries=["What is attention?"],
        session_source_uuids=[],
        graph_by_query=[{}],
        chunks=[],
        rejected=[],
    )

    assert chunks == []
    assert found == [0]
    assert memories == []
    embed_mock.assert_not_called()


async def test_skip_memory_persistence_for_trivial_turns(monkeypatch):
    embed_mock = AsyncMock(return_value=[[0.1] * settings.EMBEDDING_DIMENSIONS])
    monkeypatch.setattr(memory_service, "generate_embeddings", embed_mock)
    db = AsyncMock()
    db.add = MagicMock()

    assert (
        await memory_service.persist_session_memory(
            db,
            uuid.uuid4(),
            "Thanks!",
            "You're welcome! Let me know if you need more help with anything else.",
        )
        is None
    )
    assert (
        await memory_service.persist_session_memory(
            db,
            uuid.uuid4(),
            "ok",
            "Sounds good, let me know what you want to explore next in your workspace.",
        )
        is None
    )
    assert (
        await memory_service.persist_session_memory(
            db, uuid.uuid4(), "Explain transformers in detail", "Sure."
        )
        is None
    )
    embed_mock.assert_not_called()

    # Substantive turn DOES embed & persist
    mem = await memory_service.persist_session_memory(
        db,
        uuid.uuid4(),
        "How does multi-head attention work in transformers?",
        "Multi-head attention projects queries, keys, and values into multiple subspaces and computes scaled dot-product attention in parallel.",
    )
    assert mem is not None
    assert embed_mock.call_count == 1


async def test_skip_reembedding_unchanged_source_on_reingest(monkeypatch):
    embed_mock = AsyncMock(side_effect=AssertionError("should not re-embed unchanged content"))
    monkeypatch.setattr(source_service, "generate_embeddings", embed_mock)

    content = "Stable document text that has not changed since last ingestion."
    source = Source(
        id=uuid.uuid4(),
        user_id=uuid.uuid4(),
        source_type=SourceType.website,
        canonical_uri="https://example.com/doc",
        title="Doc",
        content_text=content,
        content_hash=hashlib.sha256(content.encode("utf-8")).hexdigest(),
        status=SourceStatus.indexed,
        metadata_={"chunk_count": 3},
    )
    db = AsyncMock()
    db.add = MagicMock()
    db.scalar.return_value = 3

    result = await source_service.ingest_source(db, source)

    assert result.status == SourceStatus.indexed
    assert result.metadata_["chunk_count"] == 3
    embed_mock.assert_not_called()


async def test_large_batch_parallel_embedding_preserves_order(monkeypatch):
    monkeypatch.setattr(settings, "GEMINI_API_KEY", "test-key")
    dims = settings.EMBEDDING_DIMENSIONS
    client = MagicMock()
    client.models.embed_content.side_effect = lambda model, contents, config: MagicMock(
        embeddings=[MagicMock(values=[float(int(c.split()[1]))] * dims) for c in contents]
    )
    monkeypatch.setattr("google.genai.Client", MagicMock(return_value=client))

    # 350 chunks -> 4 batches (100, 100, 100, 50) executed via ThreadPoolExecutor
    chunks = [f"chunk {i} " + ("x" * 600) for i in range(350)]
    vectors = await embedding_service.generate_embeddings(chunks)

    assert len(vectors) == 350
    assert client.models.embed_content.call_count == 4
    assert [v[0] for v in vectors] == [float(i) for i in range(350)]
