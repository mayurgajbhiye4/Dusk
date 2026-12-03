"""Unit tests for zero-LLM session memory persistence."""

import uuid
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.services import memory_service


def test_build_memory_content_uses_lead_paragraph_and_strips_citations():
    answer = (
        "RAG grounds answers by retrieving relevant chunks before generation [1][2].\n\n"
        "- Dense vectors capture semantic similarity [1].\n"
        "- Keyword filters preserve exact identifiers [2]."
    )
    content = memory_service._build_memory_content("How does RAG ground answers?", answer)
    assert content == (
        "Q: How does RAG ground answers? | "
        "RAG grounds answers by retrieving relevant chunks before generation."
    )


@pytest.mark.asyncio
async def test_persist_session_memory_embeds_directly_without_llm(monkeypatch):
    embedded_inputs: list[list[str]] = []

    async def fake_embed(texts):
        embedded_inputs.append(texts)
        return [[0.1] * 4]

    monkeypatch.setattr(memory_service, "generate_embeddings", fake_embed)

    db = MagicMock()
    db.add = MagicMock()
    db.commit = AsyncMock()
    db.refresh = AsyncMock()
    db.rollback = AsyncMock()

    sid = uuid.uuid4()
    mid = uuid.uuid4()
    mem = await memory_service.persist_session_memory(
        db=db,
        session_id=sid,
        user_query="What is HyDE?",
        assistant_response="HyDE embeds a hypothetical answer to improve recall [1].\n\n- Works best on sparse queries [1].",
        message_id=mid,
    )

    assert mem is not None
    assert mem.session_id == sid
    assert mem.source_message_id == mid
    assert mem.content == "Q: What is HyDE? | HyDE embeds a hypothetical answer to improve recall."
    assert embedded_inputs == [[mem.content]]
    db.add.assert_called_once()
    db.commit.assert_awaited_once()
