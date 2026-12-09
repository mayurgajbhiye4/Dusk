"""Chat service."""

import asyncio
import json
import re
import uuid
from collections.abc import AsyncGenerator
from dataclasses import dataclass, field
from typing import Any

from langchain_core.messages import AIMessage, BaseMessage, HumanMessage
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.agent.graph import build_graph
from app.agent.nodes import FOLLOW_UPS_MARKER, GRADER_TAG
from app.core.config import settings
from app.core.exceptions import RateLimitError
from app.core.logging import get_logger
from app.db.models.chat_message import ChatMessage, MessageRole
from app.db.models.message_citation import MessageCitation
from app.db.models.research_session import ResearchSession
from app.db.models.session_source import SessionSource
from app.schemas.chat import ChatMessageCreate
from app.services.session_service import touch_session
from app.services.suggestion_service import suggest_threads

logger = get_logger(__name__)

# Prior turns sent to the model with each new question
HISTORY_MESSAGES = 10
HISTORY_CHARS_PER_MESSAGE = 4000

# Separates the answer from the auto-generated reference list (the frontend splits on it)
REFERENCES_MARKER = "\n\n---\n**References**\n"

STEP_DESCRIPTIONS = {
    "retrieve": "Searching your library and knowledge graph",
    "evaluate": "Checking the evidence",
    "generate": "Reasoning over the evidence",
}
RETRY_STEP = {
    "library": "Not enough evidence yet, searching your library again for: {query}",
}
# Shown between the queries of a multi-query search
QUERY_SEPARATOR = " · "
NODE_SEARCH_SOURCE = {"retrieve": "library"}


def _is_answer_token(event: dict) -> bool:
    """Only the generate node's tokens are streamed; grader / query-rewrite calls stay internal."""
    if GRADER_TAG in (event.get("tags") or []):
        return False
    node = (event.get("metadata") or {}).get("langgraph_node")
    return node is None or node == "generate"


CREDIT_ERROR_MARKERS = ("402", "credits", "prepayment", "billing", "payment required")
QUOTA_ERROR_MARKERS = ("resource_exhausted", "429", "quota", "rate limit")


def describe_generation_error(exc: Exception | None) -> dict:
    """User-facing reason a reply couldn't be generated, plus a stable code for the frontend."""
    if isinstance(exc, RateLimitError):
        return {
            "error_code": "rate_limited",
            "error": "Too many research requests right now — try again in a minute.",
        }
    text = str(exc or "").lower()
    if any(marker in text for marker in CREDIT_ERROR_MARKERS):
        return {
            "error_code": "provider_credits",
            "error": "The AI provider's credits are exhausted — try again later.",
        }
    if any(marker in text for marker in QUOTA_ERROR_MARKERS):
        return {
            "error_code": "provider_quota",
            "error": "The AI provider's usage limit was reached — try again later.",
        }
    return {
        "error_code": "generation_failed",
        "error": "The research agent couldn't generate an answer. Please try again.",
    }


class FollowUpStreamFilter:
    """Streams the answer and holds back everything from FOLLOW_UPS_MARKER on.

    The model writes its follow-up questions after the marker in the same reply; the generate node parses them
    into suggestions, so they must never reach the chat. Text that could be the start of a marker split across
    deltas is held until the next delta settles it.
    """

    def __init__(self, marker: str = FOLLOW_UPS_MARKER) -> None:
        self.marker = marker
        self.found = False
        self._held = ""

    def _partial_marker_len(self, text: str) -> int:
        for n in range(min(len(self.marker) - 1, len(text)), 0, -1):
            if text.endswith(self.marker[:n]):
                return n
        return 0

    def feed(self, delta: str) -> str:
        if self.found or not delta:
            return ""
        text = self._held + delta
        at = text.find(self.marker)
        if at >= 0:
            self.found = True
            self._held = ""
            return text[:at].rstrip()
        keep = self._partial_marker_len(text)
        self._held = text[len(text) - keep :] if keep else ""
        return text[: len(text) - keep]

    def flush(self) -> str:
        """Held text that turned out not to be a marker (the reply ended mid-way through one)."""
        held, self._held = self._held, ""
        return "" if self.found else held


class AnswerLineLimiter:
    """Passes streamed answer text through until it reaches `max_lines` lines, then drops the rest.

    The model is asked to stay well under the limit; this is the hard guarantee. Cutting happens on
    a line boundary, and `closing()` re-closes an unfinished code fence and notes the trim.
    """

    def __init__(self, max_lines: int) -> None:
        self.max_lines = max(1, max_lines)
        self.newlines = 0
        self.truncated = False
        self._parts: list[str] = []

    @property
    def text(self) -> str:
        return "".join(self._parts)

    def feed(self, delta: str) -> str:
        """Returns the part of `delta` that fits (empty once the limit is reached)."""
        if self.truncated or not delta:
            return ""
        remaining = (self.max_lines - 1) - self.newlines
        count = delta.count("\n")
        if count <= remaining:
            self.newlines += count
            self._parts.append(delta)
            return delta
        cut = -1
        for _ in range(remaining + 1):
            cut = delta.index("\n", cut + 1)
        kept = delta[:cut]
        self.newlines = self.max_lines - 1
        self.truncated = True
        self._parts.append(kept)
        return kept

    def closing(self) -> str:
        if not self.truncated:
            return ""
        fence_lines = [ln for ln in self.text.split("\n") if ln.lstrip().startswith("```")]
        close_fence = "\n```" if len(fence_lines) % 2 == 1 else ""
        return f"{close_fence}\n\n*Answer trimmed to the {self.max_lines}-line limit.*"


def format_citations(citations_data: list) -> list[dict]:
    """Normalise generate-node citations: one entry per source, in citation order."""
    formatted, seen = [], set()
    for c in sorted(citations_data or [], key=lambda x: x.get("citation_index", 0)):
        if not isinstance(c, dict):
            continue
        title = (
            c.get("source_title") or f"Source {c.get('citation_index', len(formatted) + 1)}"
        ).strip()
        key = str(c.get("source_id") or c.get("canonical_uri") or title.lower())
        if key in seen:
            continue
        seen.add(key)
        formatted.append(
            {
                "citation_index": c.get("citation_index", len(formatted) + 1),
                "source_id": str(c["source_id"]) if c.get("source_id") else None,
                "source_title": title,
                "canonical_uri": c.get("canonical_uri"),
                "source_type": c.get("source_type", "document"),
                "retrieved_via": c.get("retrieved_via"),
                "matched_entities": c.get("matched_entities") or [],
                "snippet": (c.get("content") or "")[:300],
                "chunk_index": c.get("chunk_index", 0),
            }
        )
    return formatted


def _md_link_text(title: str) -> str:
    return title.replace("[", "(").replace("]", ")")


def build_answer_extras(
    evidence: dict, relations: list[dict], threads: list[dict], citations: list[dict]
) -> dict | None:
    """What the chat shows around an answer: evidence quotes for its claims (only for sources still cited),
    the graph relations the model picked, and its research threads. None when there is nothing to show."""
    kept = {c["citation_index"] for c in citations}
    claims = [c for c in (evidence or {}).get("claims", []) if c.get("citation_index") in kept]
    # One quote per cited source, for a citation whose own sentence has none
    sources = {n: q for n, q in ((evidence or {}).get("sources") or {}).items() if int(n) in kept}
    kept_evidence = {"claims": claims, **({"sources": sources} if sources else {})}
    extras = {
        "evidence": kept_evidence if claims or sources else None,
        "relations": relations or [],
        "threads": threads or [],
    }
    return extras if extras["evidence"] or extras["relations"] or extras["threads"] else None


def build_references_markdown(citations: list[dict]) -> str:
    """Reference list (name + link only), built from what the answer cited (never from model output)."""
    if not citations:
        return ""
    lines = []
    for c in citations:
        title = _md_link_text(c["source_title"])
        url = c.get("canonical_uri")
        label = f"[{title}]({url})" if url else title
        lines.append(f"- [{c['citation_index']}] {label}")
    return REFERENCES_MARKER + "\n".join(lines)


async def get_session_messages(
    db: AsyncSession, session_id: uuid.UUID, user_id: uuid.UUID
) -> list[ChatMessage]:
    # Joined on the session so another user's session id returns nothing
    stmt = (
        select(ChatMessage)
        .join(ResearchSession, ResearchSession.id == ChatMessage.session_id)
        .where(ChatMessage.session_id == session_id, ResearchSession.user_id == user_id)
        .options(selectinload(ChatMessage.citations))
        .order_by(ChatMessage.created_at)
    )
    result = await db.execute(stmt)
    return result.scalars().all()


async def load_conversation_history(db: AsyncSession, session_id: uuid.UUID) -> list[BaseMessage]:
    """Most recent turns of the session as LangChain messages, oldest first."""
    stmt = (
        select(ChatMessage)
        .where(ChatMessage.session_id == session_id)
        .order_by(ChatMessage.created_at.desc())
        .limit(HISTORY_MESSAGES)
    )
    rows = list((await db.execute(stmt)).scalars().all())

    history: list[BaseMessage] = []
    for msg in reversed(rows):
        content = (msg.content or "").strip()[:HISTORY_CHARS_PER_MESSAGE]
        if not content:
            continue
        if msg.role == MessageRole.user:
            history.append(HumanMessage(content=content))
        elif msg.role == MessageRole.assistant:
            history.append(AIMessage(content=content))
    return history


def merge_consecutive_turns(messages: list[BaseMessage]) -> list[BaseMessage]:
    """Join back-to-back messages from the same role (e.g. a question whose answer failed)."""
    merged: list[BaseMessage] = []
    for msg in messages:
        if merged and type(merged[-1]) is type(msg):
            merged[-1] = type(msg)(content=f"{merged[-1].content}\n\n{msg.content}")
        else:
            merged.append(msg)
    return merged


_URL_PATTERN = r'https?://[^\s<>"]+|www\.[^\s<>"]+'


@dataclass
class _StreamState:
    follow_up_filter: FollowUpStreamFilter = field(default_factory=FollowUpStreamFilter)
    limiter: AnswerLineLimiter = field(
        default_factory=lambda: AnswerLineLimiter(settings.CHAT_MAX_ANSWER_LINES)
    )
    stream_error: Exception | None = None
    citations_data: list = field(default_factory=list)
    model_follow_ups: list[str] = field(default_factory=list)
    model_relations: list[dict] = field(default_factory=list)
    model_threads: list[dict] = field(default_factory=list)
    model_evidence: dict = field(default_factory=dict)
    model_contexts: list[str] = field(default_factory=list)
    model_session_title: str | None = None
    retrieval_output: dict = field(default_factory=dict)
    # How the evidence was found, streamed live and saved with the answer
    research_trace: dict = field(
        default_factory=lambda: {"searches": [], "retries": 0, "verdict": None}
    )
    retry_query: str | None = None


def _sse(payload: dict) -> str:
    return f"data: {json.dumps(payload)}\n\n"


async def _attach_single_url(
    db: AsyncSession,
    session_id: uuid.UUID,
    user_id: uuid.UUID,
    raw_url: str,
    source_ids: list[str],
) -> None:
    from app.db.models.source import SourceStatus
    from app.schemas.sources import SourceCreate
    from app.services.session_service import add_source_to_session
    from app.services.source_service import create_source

    clean_url = raw_url.rstrip(".,;!?)")
    if clean_url.lower().startswith("www."):
        clean_url = f"https://{clean_url}"
    try:
        src = await create_source(db=db, source_in=SourceCreate(url=clean_url), user_id=user_id)
        if not (src and src.id) or src.status == SourceStatus.failed:
            return
        added = await add_source_to_session(
            db, session_id=session_id, source_id=src.id, user_id=user_id
        )
        if added and str(src.id) not in source_ids:
            source_ids.append(str(src.id))
    except Exception as e:
        logger.warning("Couldn't add URL from message as a source", url=clean_url, error=str(e))


async def _load_session_sources_with_urls(
    db: AsyncSession, session_id: uuid.UUID, user_id: uuid.UUID, content: str
) -> list[str]:
    from app.db.models.source import Source, SourceStatus

    stmt = (
        select(SessionSource.source_id)
        .join(Source, Source.id == SessionSource.source_id)
        .where(
            SessionSource.session_id == session_id,
            Source.status != SourceStatus.failed,
        )
    )
    result = await db.execute(stmt)
    source_ids = [str(row) for row in result.scalars().all()]

    # Auto-detect URLs in user message (e.g. YouTube, GitHub, web links)
    detected_urls = re.findall(_URL_PATTERN, content)
    for raw_url in detected_urls:
        await _attach_single_url(db, session_id, user_id, raw_url, source_ids)
    return source_ids


def _extract_part_text(part: Any) -> str:
    if isinstance(part, dict) and part.get("text"):
        return part["text"]
    if isinstance(part, str):
        return part
    return ""


def _extract_chunk_delta(chunk: Any) -> str:
    content = chunk.content
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(_extract_part_text(part) for part in content)
    return ""


def _handle_chain_start(name: str, ctx: _StreamState) -> dict:
    step_event = {"status": "step", "stage": name, "step": STEP_DESCRIPTIONS[name]}
    if name in NODE_SEARCH_SOURCE:
        step_event["source"] = NODE_SEARCH_SOURCE[name]
        if ctx.retry_query:
            step_event["query"] = ctx.retry_query
    return step_event


def _handle_model_stream(event: dict, ctx: _StreamState) -> dict | None:
    chunk = event.get("data", {}).get("chunk")
    if not chunk:
        return None
    delta = _extract_chunk_delta(chunk)
    # The follow-up block after the marker is held back. Past the line limit the rest of the
    # generation is dropped, but the stream is still drained so the generate node finishes
    # and reports its citations and follow-ups.
    allowed = ctx.limiter.feed(ctx.follow_up_filter.feed(delta))
    return {"delta": allowed} if allowed else None


def _handle_search_end(name: str, output: Any, ctx: _StreamState) -> dict | None:
    if not isinstance(output, dict):
        return None
    if name == "retrieve":
        ctx.retrieval_output = output
    if not output.get("searched"):
        return None
    # One search may run several queries; report them together
    new_searches = (
        output["searched"][len(ctx.research_trace["searches"]) :] or output["searched"][-1:]
    )
    ctx.research_trace["searches"] = output["searched"]
    return {
        "status": "search",
        "source": new_searches[0]["source"],
        "query": QUERY_SEPARATOR.join(s["query"] for s in new_searches),
        "found": sum(s.get("found", 0) for s in new_searches),
    }


def _apply_retry_info(output: dict, ctx: _StreamState, evidence_event: dict) -> None:
    next_source = output.get("next_source")
    if next_source not in RETRY_STEP:
        return
    queries = output.get("search_queries") or [output.get("search_query") or ""]
    ctx.retry_query = QUERY_SEPARATOR.join(queries)
    evidence_event["queries"] = queries
    ctx.research_trace["retries"] = output.get(
        "retrieval_attempts", ctx.research_trace["retries"] + 1
    )
    evidence_event["retry"] = {
        "source": next_source,
        "query": ctx.retry_query,
        "attempt": ctx.research_trace["retries"],
        "max_attempts": settings.CHAT_MAX_RETRIEVAL_RETRIES,
    }
    evidence_event["step"] = RETRY_STEP[next_source].format(query=ctx.retry_query)


def _handle_evaluate_end(output: Any, ctx: _StreamState) -> dict | None:
    if not isinstance(output, dict):
        return None
    verdict = output.get("evidence_verdict")
    evidence_event: dict[str, Any] = {
        "status": "evidence",
        "sufficient": verdict.get("sufficient") if verdict else None,
        "reason": verdict.get("reason", "") if verdict else "",
    }
    if verdict:
        ctx.research_trace["verdict"] = {
            "sufficient": verdict["sufficient"],
            "reason": verdict.get("reason", ""),
        }
    # Off-topic sources the check set aside this time
    rejected = output.get("rejected") or []
    dropped = max(len(rejected) - ctx.research_trace.get("dropped", 0), 0)
    if dropped:
        ctx.research_trace["dropped"] = len(rejected)
        evidence_event["dropped"] = dropped
    _apply_retry_info(output, ctx, evidence_event)
    return evidence_event


def _handle_generate_end(output: Any, ctx: _StreamState) -> None:
    if not isinstance(output, dict):
        return
    ctx.citations_data = output.get("citations", [])
    ctx.model_follow_ups = output.get("follow_ups") or []
    ctx.model_relations = output.get("relations") or []
    ctx.model_threads = output.get("threads") or []
    ctx.model_evidence = output.get("evidence") or {}
    ctx.model_contexts = output.get("contexts") or []
    ctx.model_session_title = output.get("session_title")


def _handle_chain_end(name: str | None, output: Any, ctx: _StreamState) -> dict | None:
    if name in NODE_SEARCH_SOURCE:
        return _handle_search_end(name, output, ctx)
    if name == "evaluate":
        return _handle_evaluate_end(output, ctx)
    if name == "generate":
        _handle_generate_end(output, ctx)
    return None


def _process_graph_event(event: dict, ctx: _StreamState) -> dict | None:
    kind = event.get("event")
    name = event.get("name")
    # Emit stage progression steps for UI (searches say where, and the rewritten query on a retry)
    if kind == "on_chain_start" and name in STEP_DESCRIPTIONS:
        return _handle_chain_start(name, ctx)
    # Emit token deltas as they are generated by Gemini/LLM (the answer only, never the evidence grader)
    if kind == "on_chat_model_stream" and _is_answer_token(event):
        return _handle_model_stream(event, ctx)
    if kind == "on_chain_end":
        return _handle_chain_end(name, event.get("data", {}).get("output"), ctx)
    return None


def _finalize_answer(ctx: _StreamState, closing: str) -> tuple[str, list[dict], str]:
    answer_text = (ctx.limiter.text + closing).strip()
    formatted_citations = format_citations(ctx.citations_data)
    if ctx.limiter.truncated:
        # Only keep sources still cited in the part of the answer that was kept
        kept_nums = {int(n) for n in re.findall(r"\[(\d+)\]", answer_text)}
        formatted_citations = [c for c in formatted_citations if c["citation_index"] in kept_nums]
    references_md = build_references_markdown(formatted_citations)
    return answer_text, formatted_citations, references_md


async def _resolve_suggestions_and_extras(
    question: str,
    user_id: str,
    ctx: _StreamState,
    formatted_citations: list[dict],
) -> tuple[list[str], dict | None]:
    # Research threads the answer model wrote; when it wrote none, ones built from the graph and the
    # retrieved library sources (no extra LLM call)
    threads: list[dict] = ctx.model_threads[: settings.CHAT_SUGGESTION_COUNT]
    try:
        if not threads:
            threads = await suggest_threads(
                question=question,
                user_id=user_id,
                graph_evidence=ctx.retrieval_output.get("graph_evidence"),
                retrieved_chunks=ctx.retrieval_output.get("retrieved_chunks"),
                cited_source_ids=[c["source_id"] for c in formatted_citations if c["source_id"]],
                count=settings.CHAT_SUGGESTION_COUNT,
            )
    except Exception as e:
        print(f"Failed to build follow-up suggestions: {e}")
    suggestions: list[str] = [t["question"] for t in threads] or ctx.model_follow_ups[
        : settings.CHAT_SUGGESTION_COUNT
    ]
    answer_extras = build_answer_extras(
        ctx.model_evidence, ctx.model_relations, threads, formatted_citations
    )
    return suggestions, answer_extras


async def _save_assistant_message_and_citations(
    db: AsyncSession,
    session_id: uuid.UUID,
    last_message: str,
    suggestions: list[str],
    ctx: _StreamState,
    answer_extras: dict | None,
    formatted_citations: list[dict],
) -> ChatMessage:
    asst_msg = ChatMessage(
        session_id=session_id,
        role=MessageRole.assistant,
        content=last_message,
        suggested_questions=suggestions or None,
        research_trace=ctx.research_trace if ctx.research_trace["searches"] else None,
        answer_extras=answer_extras,
    )
    db.add(asst_msg)
    await touch_session(db, session_id)
    await db.commit()
    await db.refresh(asst_msg)

    # Save every cited source, including graph evidence (source_id is null for graph citations)
    for c in formatted_citations:
        try:
            db.add(
                MessageCitation(
                    message_id=asst_msg.id,
                    citation_index=c["citation_index"],
                    source_id=uuid.UUID(c["source_id"]) if c["source_id"] else None,
                    locator={
                        "chunk_index": c["chunk_index"],
                        "snippet": c["snippet"],
                        "source_title": c["source_title"],
                        "canonical_uri": c["canonical_uri"],
                        "source_type": c["source_type"],
                        "retrieved_via": c["retrieved_via"],
                        "matched_entities": c["matched_entities"],
                    },
                )
            )
        except Exception as cit_err:
            print(f"Error saving citation: {cit_err}")
    if formatted_citations:
        await db.commit()
    return asst_msg


async def _maybe_update_session_title(
    db: AsyncSession,
    session_id: uuid.UUID,
    user_query: str,
    generated_title: str | None,
    citations_data: list,
) -> str | None:
    try:
        from app.services.session_service import update_session_title

        src_titles = [
            c.get("source_title")
            for c in citations_data
            if isinstance(c, dict) and c.get("source_title")
        ]
        return await update_session_title(
            db=db,
            session_id=session_id,
            user_query=user_query,
            generated_title=generated_title,
            source_titles=src_titles,
        )
    except Exception as e:
        print(f"Failed to auto-update session title: {e}")
    return None


def _build_done_payload(
    last_message: str,
    asst_msg: ChatMessage,
    formatted_citations: list[dict],
    suggestions: list[str],
    answer_extras: dict | None,
    session_title: str | None,
    session_summary: str | None,
) -> dict[str, Any]:
    done_payload: dict[str, Any] = {
        "done": True,
        "content": last_message,
        "message_id": str(asst_msg.id),
        "citations": formatted_citations,
        "suggestions": suggestions,
        "research_trace": asst_msg.research_trace,
        "extras": answer_extras,
    }
    if session_title:
        done_payload["session_title"] = session_title
    if session_summary:
        done_payload["session_summary"] = session_summary
    return done_payload


async def _run_post_response_hooks(
    db: AsyncSession,
    session_id: uuid.UUID,
    user_id: uuid.UUID,
    message_content: str,
    answer_text: str,
    asst_msg_id: uuid.UUID,
    model_contexts: list[str],
) -> None:
    # Online quality monitoring: score a sample of answers with RAGAS in the background (off by default)
    try:
        from app.evaluation.online import maybe_schedule_online_eval

        maybe_schedule_online_eval(
            message_id=asst_msg_id,
            session_id=session_id,
            question=message_content,
            answer=answer_text,
            contexts=model_contexts,
        )
    except Exception as e:
        logger.warning(
            "Couldn't schedule answer evaluation", session_id=str(session_id), error=str(e)
        )

    # Persist session memory to PostgreSQL session_memories with vector embeddings
    try:
        from app.services.memory_service import persist_session_memory

        await persist_session_memory(
            db=db,
            session_id=session_id,
            user_query=message_content,
            assistant_response=answer_text,
            message_id=asst_msg_id,
        )
    except Exception as e:
        # Non-critical, don't break chat flow
        logger.warning("Couldn't save session memory", session_id=str(session_id), error=str(e))

    # Record interaction in User Memory Graph (non-blocking)
    try:
        from app.memory.store import UserMemoryStore

        store = UserMemoryStore(str(user_id))
        await asyncio.to_thread(store.record_chat_interaction, user_query=message_content)
    except Exception as e:
        # Non-critical, don't break chat flow
        logger.warning(
            "Couldn't record chat in user memory graph", session_id=str(session_id), error=str(e)
        )


async def stream_chat_response(
    db: AsyncSession, session_id: uuid.UUID, message_in: ChatMessageCreate, user_id: uuid.UUID
) -> AsyncGenerator[str, None]:
    # Load prior turns before saving the new message so it isn't counted twice
    history = await load_conversation_history(db, session_id)

    # Save user message
    user_msg = ChatMessage(session_id=session_id, role=MessageRole.user, content=message_in.content)
    db.add(user_msg)
    await touch_session(db, session_id)
    await db.commit()

    source_ids = await _load_session_sources_with_urls(db, session_id, user_id, message_in.content)

    from app.services.session_service import session_needs_title

    needs_title = await session_needs_title(db, session_id, message_in.content)

    graph = build_graph()
    state = {
        "session_id": str(session_id),
        "user_id": str(user_id),
        "messages": merge_consecutive_turns(history + [HumanMessage(content=message_in.content)]),
        "question": message_in.content,
        "source_ids": source_ids,
        "needs_session_title": needs_title,
    }
    config = {"configurable": {"db": db}}
    ctx = _StreamState()

    try:
        async for event in graph.astream_events(state, config=config, version="v2"):
            payload = _process_graph_event(event, ctx)
            if payload is not None:
                yield _sse(payload)
    except Exception as e:
        ctx.stream_error = e
        logger.error("Research chat generation failed", session_id=str(session_id), error=str(e))

    tail = ctx.limiter.feed(ctx.follow_up_filter.flush())
    if tail:
        yield _sse({"delta": tail})

    if not ctx.limiter.text.strip():
        # Nothing was generated: tell the user why, and keep the failed reply out of the chat history
        yield _sse(describe_generation_error(ctx.stream_error))
        return

    closing = ctx.limiter.closing()
    if closing:
        yield _sse({"delta": closing})

    answer_text, formatted_citations, references_md = _finalize_answer(ctx, closing)
    # Append the reference list (streamed too, so it appears before the done event)
    if references_md:
        yield _sse({"delta": references_md})
    last_message = answer_text + references_md

    suggestions, answer_extras = await _resolve_suggestions_and_extras(
        message_in.content, str(user_id), ctx, formatted_citations
    )
    asst_msg = await _save_assistant_message_and_citations(
        db, session_id, last_message, suggestions, ctx, answer_extras, formatted_citations
    )
    session_title = (
        await _maybe_update_session_title(
            db, session_id, message_in.content, ctx.model_session_title, ctx.citations_data
        )
        if needs_title
        else None
    )

    # Final event: done signal with full content, citations, and updated title
    yield _sse(
        _build_done_payload(
            last_message,
            asst_msg,
            formatted_citations,
            suggestions,
            answer_extras,
            session_title,
            None,
        )
    )

    await _run_post_response_hooks(
        db, session_id, user_id, message_in.content, answer_text, asst_msg.id, ctx.model_contexts
    )
