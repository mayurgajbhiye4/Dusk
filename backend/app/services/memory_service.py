"""Session Memory service for embedding and persisting long-term chat memory."""

import contextlib
import re
import uuid
from typing import Any

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.logging import get_logger
from app.db.models.session_memory import MemoryType, SessionMemory
from app.services.embedding_service import EmbeddingUnavailable, generate_embeddings

logger = get_logger(__name__)

_CITATION_RE = re.compile(r"\s*\[\d+\]")
_MAX_QUERY_CHARS = 120
_MAX_ANSWER_CHARS = 240
_MIN_PERSIST_QUERY_CHARS = 12
_MIN_PERSIST_ANSWER_CHARS = 40
_TRIVIAL_QUERIES = frozenset(
    {
        "hi",
        "hello",
        "hey",
        "thanks",
        "thank you",
        "thx",
        "ty",
        "ok",
        "okay",
        "cool",
        "great",
        "nice",
        "got it",
        "sure",
        "yes",
        "no",
        "yep",
        "nope",
        "bye",
        "goodbye",
        "good morning",
        "good afternoon",
        "good evening",
        "continue",
        "more",
        "test",
    }
)


def _is_worth_persisting(user_query: str, assistant_response: str) -> bool:
    """Skip embedding & saving trivial conversational turns (greetings, acknowledgments, tiny replies)."""
    clean_query = " ".join(user_query.split())
    normalized_query = re.sub(r"[^\w\s]", "", clean_query.lower()).strip()
    if not normalized_query or normalized_query in _TRIVIAL_QUERIES:
        return False
    if len(clean_query) < _MIN_PERSIST_QUERY_CHARS:
        return False
    clean_answer = " ".join(_CITATION_RE.sub("", assistant_response).split())
    return len(clean_answer) >= _MIN_PERSIST_ANSWER_CHARS


def _build_memory_content(user_query: str, assistant_response: str) -> str:
    """Build concise memory text directly from the query and generate_node's lead answer (no LLM call)."""
    clean_query = " ".join(user_query.split())
    if len(clean_query) > _MAX_QUERY_CHARS:
        clean_query = clean_query[:_MAX_QUERY_CHARS].rsplit(" ", 1)[0].rstrip(" ,;:-") + "..."

    # generate_node puts the concise direct answer in the first paragraph
    lead_para = assistant_response.strip().split("\n\n", 1)[0]
    clean_answer = " ".join(_CITATION_RE.sub("", lead_para).split())
    if len(clean_answer) > _MAX_ANSWER_CHARS:
        clean_answer = clean_answer[:_MAX_ANSWER_CHARS].rsplit(" ", 1)[0].rstrip(" ,;:-") + "..."

    return f"Q: {clean_query} | {clean_answer}"


async def persist_session_memory(
    db: AsyncSession,
    session_id: uuid.UUID,
    user_query: str,
    assistant_response: str,
    message_id: uuid.UUID | None = None,
) -> SessionMemory | None:
    """
    Formats a concise memory entry directly from the chat exchange (no LLM call),
    generates its vector embedding, and stores it in the `session_memories` table.
    """
    if (
        not user_query
        or not user_query.strip()
        or not assistant_response
        or not assistant_response.strip()
    ):
        return None
    if not _is_worth_persisting(user_query, assistant_response):
        logger.debug(
            "Skipping session memory persistence for trivial turn", session_id=str(session_id)
        )
        return None

    try:
        # 1. Format memory directly from generate_node's answer (0 LLM calls)
        memory_content = _build_memory_content(user_query, assistant_response)

        # 2. Generate vector embedding for the memory content
        # Raises when Gemini is unavailable; the memory is skipped rather than saved with a fake vector
        embeddings = await generate_embeddings([memory_content])

        # 3. Persist SessionMemory in PostgreSQL
        mem = SessionMemory(
            session_id=session_id,
            type=MemoryType.research_context,
            content=memory_content,
            source_message_id=message_id,
            importance=2,
            embedding=embeddings[0],
        )
        db.add(mem)
        await db.commit()
        await db.refresh(mem)
        logger.info("Persisted session memory", session_id=str(session_id), memory_id=str(mem.id))
        return mem

    except Exception as e:
        logger.warning(f"Error persisting session memory: {e}")
        with contextlib.suppress(Exception):
            await db.rollback()
        return None


def _build_memory_scope_filter(
    session_id: uuid.UUID | None, user_id: uuid.UUID | None
) -> tuple[str, dict[str, Any]]:
    # When user_id is known, scope strictly to the user's own sessions (which includes session_id
    # if owned by them, and never leaks memories from another user's session).
    if user_id:
        return "rs.user_id = :user_id", {"user_id": user_id}
    if session_id:
        return "sm.session_id = :session_id", {"session_id": session_id}
    return "", {}


async def _resolve_query_embedding(query: str, query_embedding_str: str | None) -> str | None:
    if query_embedding_str:
        return query_embedding_str
    try:
        query_embeddings = await generate_embeddings([query])
    except EmbeddingUnavailable:
        return None
    return "[" + ",".join(map(str, query_embeddings[0])) + "]"


def _format_memory_row(row: Any) -> dict[str, Any]:
    mem_type = (
        row.type if isinstance(row.type, str) else getattr(row.type, "value", "research_context")
    )
    return {
        "id": str(row.id),
        "type": mem_type,
        "content": row.content,
        "importance": row.importance,
        "distance": float(row.distance) if row.distance is not None else 0.0,
    }


async def retrieve_session_memories(
    db: AsyncSession,
    session_id: uuid.UUID | None,
    query: str,
    user_id: uuid.UUID | None = None,
    query_embedding_str: str | None = None,
    limit: int = 4,
) -> list[dict[str, Any]]:
    """
    Search relevant session memories from previous turns or sessions using pgvector cosine similarity.
    """
    if not db or not query or (not session_id and not user_id):
        return []

    try:
        where_sql, scope_params = _build_memory_scope_filter(session_id, user_id)
        if not where_sql:
            return []

        # Fast check: verify if any matching session memories exist
        check_stmt = text(f"""
            SELECT 1 FROM session_memories sm
            JOIN research_sessions rs ON sm.session_id = rs.id
            WHERE {where_sql}
            LIMIT 1
        """)  # noqa: S608 - where_sql is built from fixed strings; values are bind params
        check_res = await db.execute(check_stmt, scope_params)
        if not check_res.first():
            return []

        embedding_str = await _resolve_query_embedding(query, query_embedding_str)
        if not embedding_str:
            return []

        params = {**scope_params, "limit": limit, "embedding": embedding_str}
        stmt = text(f"""
            SELECT sm.id, sm.type, sm.content, sm.importance,
                   sm.embedding <=> :embedding AS distance
            FROM session_memories sm
            JOIN research_sessions rs ON sm.session_id = rs.id
            WHERE {where_sql}
            ORDER BY distance ASC
            LIMIT :limit
        """)  # noqa: S608 - where_sql is built from fixed strings; values are bind params
        result = await db.execute(stmt, params)
        return [_format_memory_row(r) for r in result.fetchall()]

    except Exception as e:
        logger.warning(f"Error retrieving session memories: {e}")
        return []
