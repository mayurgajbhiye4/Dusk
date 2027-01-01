"""LangGraph nodes for Research Chat.

Retrieval pipeline per question:
  1. Knowledge graph (Neo4j): entities matching the question in the user's own documents, their
     related entities, and the documents linked to them.
  2. Library RAG (pgvector): semantic + keyword candidates across the user's library, boosted when
     the source is attached to the session or linked through the graph, filtered by relevance, and
     reranked with the local cross-encoder before capping per source and in total.
  3. Evidence check (agentic corrective RAG): an LLM grades what was found, sets aside off-topic sources,
     and either answers or retries the library with up to CHAT_MAX_SEARCH_QUERIES queries of its own,
     up to CHAT_MAX_RETRIEVAL_RETRIES times. Code keeps the guardrails: the budget and no repeated searches.
Every piece of evidence becomes a numbered source the answer must cite.
"""

import asyncio
import json
import re
import uuid

from langchain_core.messages import AIMessage, HumanMessage, SystemMessage
from langchain_core.runnables import RunnableConfig
from langchain_google_genai import ChatGoogleGenerativeAI
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.agent.evidence import select_evidence
from app.agent.state import ResearchChatState
from app.core.config import settings
from app.core.rate_limit import enforce_pipeline_rate_limit
from app.retrieval.graph_facts import format_graph_facts
from app.retrieval.keywords import (
    extract_query_keywords,
    idf_weights,
    keyword_overlap,
    keyword_pattern,
)
from app.retrieval.reranker import rerank_probability, reranker
from app.services.embedding_service import EmbeddingUnavailable, generate_embeddings

# Initialize LLM
llm = ChatGoogleGenerativeAI(
    model=settings.LLM_MODEL,
    google_api_key=settings.GEMINI_API_KEY,
    max_output_tokens=settings.CHAT_MAX_OUTPUT_TOKENS,
)
# Grades evidence and rewrites queries. Its runs are tagged so chat streaming never shows its output.
grader_llm = ChatGoogleGenerativeAI(
    **settings.aux_llm_kwargs,
    max_output_tokens=1024,
)
GRADER_TAG = "evidence_grader"

# Follow-ups shorter than this are retrieved together with the previous question,
# so "what about its limitations?" still finds the right sources.
FOLLOW_UP_MAX_WORDS = 12
# Below this, a message is treated as conversational and skips evidence grading / retries.
MIN_RESEARCH_WORDS = 4
# Candidates pulled from each retrieval channel before relevance filtering
VECTOR_CANDIDATES = 24
KEYWORD_CANDIDATES = 12
# Score boosts for sources the user attached to this session or that the graph links to the question
SESSION_SIMILARITY_MARGIN = 0.05
SESSION_SOURCE_BOOST = 0.08
GRAPH_SOURCE_BOOST = 0.06
KEYWORD_WEIGHT = 0.35

SUMMARY_HINTS = (
    "summar",
    "overview",
    "what is this",
    "tl;dr",
    "key point",
    "takeaway",
    "outline",
    "main idea",
)


def _message_text(message) -> str:
    content = message.content if hasattr(message, "content") else str(message)
    if isinstance(content, list):
        content = " ".join(
            part.get("text", "") if isinstance(part, dict) else str(part) for part in content
        )
    return str(content).strip()


def _latest_user_text(messages) -> str:
    return _message_text(messages[-1]) if messages else ""


def _question(state: ResearchChatState) -> str:
    """This turn's message, without earlier unanswered messages merged into the same conversation turn."""
    return (state.get("question") or "").strip() or _latest_user_text(state.get("messages", []))


def _retrieval_query(messages, question: str | None = None) -> str:
    """Latest question, prefixed with the previous user question when it reads like a follow-up."""
    query = (question or "").strip() or _latest_user_text(messages)
    if not query or len(query.split()) >= FOLLOW_UP_MAX_WORDS:
        return query
    previous = next((m for m in reversed(messages[:-1]) if isinstance(m, HumanMessage)), None)
    if previous is None or len(_message_text(previous).split()) < MIN_RESEARCH_WORDS:
        return query  # Small talk like "hi" gives a follow-up no useful context
    return f"{_message_text(previous)}\n{query}"


def _as_uuid(value) -> uuid.UUID | None:
    try:
        return uuid.UUID(str(value)) if value else None
    except (ValueError, TypeError):
        return None


# ---------------------------------------------------------------------------
# Retrieval
# ---------------------------------------------------------------------------
async def _graph_retrieval(query: str, user_id: str | None) -> tuple[dict, dict[str, list[str]]]:
    """Graph evidence plus {source_id: matched entities} for graph-linked documents."""
    empty = {"entities": [], "memories": []}
    if not user_id or not query:
        return empty, {}
    try:
        from app.graph.engine import graph_engine
    except Exception as e:
        print(f"Knowledge graph unavailable: {e}")
        return empty, {}
    if not graph_engine:
        return empty, {}

    # The Neo4j driver is synchronous; keep it off the event loop
    try:
        evidence = await asyncio.to_thread(graph_engine.get_graph_evidence, query, str(user_id))
    except Exception as e:
        print(f"Error querying knowledge graph evidence: {e}")
        evidence = empty
    try:
        linked = await asyncio.to_thread(
            graph_engine.get_related_sources_from_graph, query, str(user_id), 6
        )
    except Exception as e:
        print(f"Error checking related graph sources: {e}")
        linked = []
    graph_sources = {
        str(r["source_id"]): list(r.get("matched_entities") or [])
        for r in linked
        if r.get("source_id")
    }
    return evidence, graph_sources


def _chunk_from_row(row) -> dict:
    st_val = getattr(row, "source_type", "document")
    if hasattr(st_val, "value"):
        st_val = st_val.value
    similarity = getattr(row, "similarity", None)
    return {
        "id": str(row.id),
        "source_id": str(row.source_id),
        "source_title": getattr(row, "source_title", None) or "Document",
        "canonical_uri": getattr(row, "canonical_uri", None),
        "source_type": str(st_val or "document"),
        "chunk_index": row.chunk_index,
        "content": row.content,
        "similarity": float(similarity) if similarity is not None else 0.0,
    }


_CHUNK_COLUMNS = """
    sc.id, sc.source_id, sc.chunk_index, sc.content,
    CASE WHEN sc.embedding IS NULL THEN 0.0 ELSE 1 - (sc.embedding <=> :embedding) END AS similarity,
    s.title AS source_title, s.canonical_uri, s.source_type
"""


async def _library_candidates(
    db: AsyncSession,
    user_uuid: uuid.UUID,
    embedding: str,
    keywords: list[str],
    session_source_uuids: list[uuid.UUID],
    want_intro: bool,
) -> dict[str, dict]:
    """Semantic, keyword and (for summaries) intro-chunk candidates from the user's library, by chunk id."""
    candidates: dict[str, dict] = {}

    vector_rows = await db.execute(
        text(f"""
            SELECT {_CHUNK_COLUMNS}
            FROM source_chunks sc JOIN sources s ON sc.source_id = s.id
            WHERE s.user_id = :user_id AND sc.embedding IS NOT NULL
            ORDER BY sc.embedding <=> :embedding
            LIMIT :limit
        """),  # noqa: S608 - only the _CHUNK_COLUMNS constant is interpolated
        {"embedding": embedding, "user_id": user_uuid, "limit": VECTOR_CANDIDATES},
    )
    for row in vector_rows.fetchall():
        candidates[str(row.id)] = _chunk_from_row(row)

    # Exact-term matches the embedding may rank low (names, acronyms, identifiers), most terms matched first
    if keywords:
        patterns = [f"%{kw}%" for kw in keywords[:6]]
        keyword_rows = await db.execute(
            text(f"""
                SELECT {_CHUNK_COLUMNS}
                FROM source_chunks sc JOIN sources s ON sc.source_id = s.id
                WHERE s.user_id = :user_id
                  AND (sc.content ILIKE ANY(CAST(:patterns AS text[])) OR s.title ILIKE ANY(CAST(:patterns AS text[])))
                ORDER BY (
                    SELECT count(*) FROM unnest(CAST(:patterns AS text[])) AS pattern
                    WHERE sc.content ILIKE pattern OR s.title ILIKE pattern
                ) DESC
                LIMIT :limit
            """),  # noqa: S608 - only the _CHUNK_COLUMNS constant is interpolated
            {
                "embedding": embedding,
                "user_id": user_uuid,
                "patterns": patterns,
                "limit": KEYWORD_CANDIDATES,
            },
        )
        for row in keyword_rows.fetchall():
            candidates.setdefault(str(row.id), _chunk_from_row(row))

    # "Summarize this" questions need the opening of the attached sources, whatever the similarity
    if want_intro and session_source_uuids:
        intro_rows = await db.execute(
            text(f"""
                SELECT {_CHUNK_COLUMNS}
                FROM source_chunks sc JOIN sources s ON sc.source_id = s.id
                WHERE sc.source_id = ANY(:source_ids) AND s.user_id = :user_id AND sc.chunk_index IN (0, 1)
                ORDER BY sc.chunk_index ASC
            """),  # noqa: S608 - only the _CHUNK_COLUMNS constant is interpolated
            {"embedding": embedding, "user_id": user_uuid, "source_ids": session_source_uuids},
        )
        for row in intro_rows.fetchall():
            chunk = candidates.setdefault(str(row.id), _chunk_from_row(row))
            chunk["is_intro"] = True

    return candidates


async def _keyword_weights(
    db: AsyncSession, user_uuid: uuid.UUID, keywords: list[str]
) -> dict[str, float]:
    """IDF weight of each keyword across the user's library chunks."""
    if not keywords:
        return {}
    rows = await db.execute(
        text("""
            SELECT p.i, count(sc.id) AS df
            FROM unnest(CAST(:patterns AS text[])) WITH ORDINALITY AS p(pattern, i)
            LEFT JOIN (source_chunks sc JOIN sources s ON sc.source_id = s.id AND s.user_id = :user_id)
              ON sc.content ~* p.pattern OR s.title ~* p.pattern
            GROUP BY p.i
        """),
        {"patterns": [keyword_pattern(kw) for kw in keywords], "user_id": user_uuid},
    )
    doc_freq = {keywords[int(row.i) - 1]: int(row.df) for row in rows.fetchall()}
    total = await db.execute(
        text(
            "SELECT count(*) FROM source_chunks sc JOIN sources s ON sc.source_id = s.id WHERE s.user_id = :user_id"
        ),
        {"user_id": user_uuid},
    )
    return idf_weights(doc_freq, int(total.scalar() or 0))


def _is_relevant(
    chunk: dict, similarity: float, coverage: float, has_keywords: bool, in_session: bool
) -> bool:
    if chunk.get("is_intro", False):
        return True
    # Sources attached to this session get a slightly lower bar
    if in_session and similarity >= settings.RAG_MIN_SIMILARITY - SESSION_SIMILARITY_MARGIN:
        return True
    if similarity >= settings.RAG_STRONG_SIMILARITY or coverage >= settings.RAG_MIN_KEYWORD_OVERLAP:
        return True
    # In between, closeness alone is noise: the chunk must also contain the question's distinctive terms
    return similarity >= settings.RAG_MIN_SIMILARITY and (
        not has_keywords or coverage >= settings.RAG_MIN_BAND_COVERAGE
    )


def _retrieved_via(in_session: bool, via_graph: bool) -> str:
    if in_session:
        return "session"
    if via_graph:
        return "graph"
    return "library"


def _score_relevant_chunks(
    candidates: list[dict],
    keywords: list[str],
    session_source_ids: set[str],
    graph_sources: dict[str, list[str]],
    keyword_weights: dict[str, float] | None = None,
) -> list[dict]:
    """Score and filter library chunks without capping, sorted best-first."""
    scored = []
    for chunk in candidates:
        sid = chunk["source_id"]
        overlap = keyword_overlap(
            keywords,
            f"{chunk.get('source_title', '')}\n{chunk.get('content', '')}",
            keyword_weights,
        )
        similarity = chunk.get("similarity", 0.0)
        in_session = sid in session_source_ids
        via_graph = sid in graph_sources

        if not _is_relevant(chunk, similarity, overlap, bool(keywords), in_session):
            continue

        score = similarity + KEYWORD_WEIGHT * overlap
        score += SESSION_SOURCE_BOOST if in_session else 0.0
        score += GRAPH_SOURCE_BOOST if via_graph else 0.0
        score += 1.0 if chunk.get("is_intro") else 0.0
        scored.append(
            {
                **chunk,
                "score": round(score, 4),
                "keyword_overlap": round(overlap, 3),
                "retrieved_via": _retrieved_via(in_session, via_graph),
                "matched_entities": graph_sources.get(sid, []),
            }
        )

    scored.sort(key=lambda c: c["score"], reverse=True)
    return scored


def select_relevant_chunks(
    candidates: list[dict],
    keywords: list[str],
    session_source_ids: set[str],
    graph_sources: dict[str, list[str]],
    keyword_weights: dict[str, float] | None = None,
) -> list[dict]:
    """Score, filter and diversify library chunks. Only relevant chunks survive, so an empty result
    means the library doesn't cover this."""
    return _diversify(
        _score_relevant_chunks(
            candidates,
            keywords,
            session_source_ids,
            graph_sources,
            keyword_weights,
        )
    )


def apply_rerank_scores(scored: list[dict], raw_scores: list[float]) -> list[dict]:
    """Blend sigmoid-normalized cross-encoder probabilities into Stage-1 scores while preserving boosts."""
    weight = max(0.0, min(1.0, settings.RAG_RERANK_WEIGHT))
    reranked = []
    for chunk, logit in zip(scored, raw_scores, strict=False):
        prob = rerank_probability(logit)
        base_score = float(chunk.get("similarity", 0.0)) + KEYWORD_WEIGHT * float(
            chunk.get("keyword_overlap", 0.0)
        )
        boost = float(chunk.get("score", base_score)) - base_score
        blended = (1.0 - weight) * base_score + weight * prob + boost
        reranked.append(
            {
                **chunk,
                "score": round(blended, 4),
                "rerank_score": round(prob, 4),
            }
        )
    reranked.sort(key=lambda c: c["score"], reverse=True)
    return reranked


async def _rerank_chunks(query: str, scored: list[dict]) -> list[dict]:
    """Cross-encoder rerank the top Stage-1 relevant candidates off the event loop; falls back gracefully."""
    if not settings.RAG_RERANK_ENABLED or len(scored) <= 1:
        return scored
    pool = scored[: settings.RAG_RERANK_CANDIDATES]
    texts = [f"{c.get('source_title', '')}\n{c.get('content', '')}".strip() for c in pool]
    raw_scores = await asyncio.to_thread(reranker.score_texts, query, texts)
    if raw_scores is None or len(raw_scores) != len(pool):
        return scored
    return apply_rerank_scores(pool, raw_scores)


def _diversify(ranked: list[dict]) -> list[dict]:
    """Best-first chunks, capped per source and in total."""
    selected, per_source = [], {}
    for chunk in ranked:
        count = per_source.get(chunk["source_id"], 0)
        if count >= settings.RAG_MAX_CHUNKS_PER_SOURCE:
            continue
        per_source[chunk["source_id"]] = count + 1
        selected.append(chunk)
        if len(selected) >= settings.RAG_MAX_CHUNKS:
            break
    return selected


def _source_key(chunk: dict) -> str:
    """The library source a chunk belongs to, as numbered sources group it."""
    return str(chunk.get("source_id") or chunk.get("source_title", "Document"))


def merge_chunks(previous: list[dict], new: list[dict], rejected=()) -> list[dict]:
    """Combine chunks from several retrieval attempts: dedupe by id (keeping the best score), re-rank, re-cap.
    Chunks of sources the evidence check set aside stay out."""
    rejected = set(rejected)
    by_id = {c["id"]: c for c in previous}
    for chunk in new:
        if _source_key(chunk) in rejected:
            continue
        kept = by_id.get(chunk["id"])
        if kept is None or chunk.get("score", 0.0) > kept.get("score", 0.0):
            by_id[chunk["id"]] = chunk
    return _diversify(sorted(by_id.values(), key=lambda c: c.get("score", 0.0), reverse=True))


def _search_queries(state: ResearchChatState) -> list[str]:
    """The queries the evidence check planned for a retry, else the question (with its context for
    short follow-ups)."""
    planned = [q for q in (state.get("search_queries") or []) if q and q.strip()]
    if planned:
        return planned
    query = state.get("search_query") or _retrieval_query(
        state.get("messages", []), state.get("question")
    )
    return [query] if query else []


def _search_query(state: ResearchChatState) -> str:
    """The first query of the next search."""
    queries = _search_queries(state)
    return queries[0] if queries else ""


async def _library_search(
    db: AsyncSession,
    user_uuid: uuid.UUID,
    query: str,
    embedding: str,
    session_source_uuids: list[uuid.UUID],
    graph_sources: dict[str, list[str]],
) -> list[dict]:
    """Relevant library chunks for one query."""
    keywords = extract_query_keywords(query)
    candidates = await _library_candidates(
        db,
        user_uuid,
        embedding,
        keywords,
        session_source_uuids,
        want_intro=any(hint in query.lower() for hint in SUMMARY_HINTS),
    )
    scored = _score_relevant_chunks(
        list(candidates.values()),
        keywords,
        {str(u) for u in session_source_uuids},
        graph_sources,
        await _keyword_weights(db, user_uuid, keywords),
    )
    reranked = await _rerank_chunks(query, scored)
    return _diversify(reranked)


async def _collect_graph_evidence(
    queries: list[str], user_id: str | None
) -> tuple[dict, list[dict[str, list[str]]]]:
    graph_evidence: dict = {"entities": [], "memories": []}
    graph_by_query: list[dict[str, list[str]]] = []
    for query in queries:
        evidence, graph_sources = await _graph_retrieval(query, user_id)
        if not graph_evidence.get("entities"):
            graph_evidence = evidence
        graph_by_query.append(graph_sources)
    return graph_evidence, graph_by_query


async def _embed_queries(queries: list[str], user_id: str | None) -> list[str]:
    try:
        vectors = await generate_embeddings(queries, user_id=str(user_id))
        return ["[" + ",".join(map(str, v)) + "]" for v in vectors]
    except EmbeddingUnavailable as e:
        # Stored vectors are Gemini's, so there's no meaningful library search without embeddings
        print(f"Embedding model unavailable, skipping library search: {e}")
        return []


async def _has_searchable_content(db: AsyncSession, user_uuid: uuid.UUID) -> bool:
    """Fast check so empty libraries/memories don't burn a Gemini embedding call."""
    if not hasattr(db, "execute"):
        return True
    res = await db.execute(
        text("""
            SELECT (
                EXISTS (
                    SELECT 1 FROM source_chunks sc
                    JOIN sources s ON sc.source_id = s.id
                    WHERE s.user_id = :user_id AND sc.embedding IS NOT NULL
                )
                OR EXISTS (
                    SELECT 1 FROM session_memories sm
                    JOIN research_sessions rs ON sm.session_id = rs.id
                    WHERE rs.user_id = :user_id
                )
            ) AS has_content
        """),
        {"user_id": user_uuid},
    )
    return bool(res.scalar())


async def _retrieve_library_and_memories(
    db: AsyncSession,
    user_id: str | None,
    user_uuid: uuid.UUID,
    session_uuid: uuid.UUID | None,
    queries: list[str],
    session_source_uuids: list[uuid.UUID],
    graph_by_query: list[dict[str, list[str]]],
    chunks: list[dict],
    rejected: list[str],
) -> tuple[list[dict], list[int], list]:
    found = [0] * len(queries)
    retrieved_memories: list = []
    rejected_set = set(rejected)
    try:
        if not await _has_searchable_content(db, user_uuid):
            return chunks, found, retrieved_memories
        embeddings = await _embed_queries(queries, user_id)
        if embeddings:
            from app.services.memory_service import retrieve_session_memories

            retrieved_memories = await retrieve_session_memories(
                db=db,
                session_id=session_uuid,
                query=queries[0],
                user_id=user_uuid,
                query_embedding_str=embeddings[0],
                limit=3,
            )
        # One session, so the queries run one after another
        for i, (query, embedding) in enumerate(zip(queries, embeddings, strict=False)):
            new = await _library_search(
                db, user_uuid, query, embedding, session_source_uuids, graph_by_query[i]
            )
            new = [c for c in new if _source_key(c) not in rejected_set]
            found[i] = len(new)
            chunks = merge_chunks(chunks, new, rejected)
    except Exception as e:
        print(f"Error retrieving library chunks or memories: {e}")
    return chunks, found, retrieved_memories


async def retrieve_node(state: ResearchChatState, config: RunnableConfig | None = None) -> dict:
    """Retrieve knowledge graph evidence, user memory, and relevant library chunks for each planned query."""
    queries = _search_queries(state)
    if not queries:
        return {
            "retrieved_chunks": [],
            "graph_evidence": {"entities": [], "memories": []},
            "session_memories": [],
        }

    user_id = state.get("user_id")
    db: AsyncSession | None = config.get("configurable", {}).get("db") if config else None
    user_uuid = _as_uuid(user_id)
    session_uuid = _as_uuid(state.get("session_id"))
    session_source_uuids = [u for u in (_as_uuid(s) for s in state.get("source_ids", [])) if u]
    rejected = state.get("rejected") or []

    graph_evidence, graph_by_query = await _collect_graph_evidence(queries, user_id)

    chunks = state.get("retrieved_chunks") or []
    found = [0] * len(queries)
    retrieved_memories: list = []
    if db is not None and user_uuid is not None:
        chunks, found, retrieved_memories = await _retrieve_library_and_memories(
            db,
            user_id,
            user_uuid,
            session_uuid,
            queries,
            session_source_uuids,
            graph_by_query,
            chunks,
            rejected,
        )

    # On a retry, keep the evidence earlier attempts found
    if not graph_evidence.get("entities") and (state.get("graph_evidence") or {}).get("entities"):
        graph_evidence = state["graph_evidence"]
    return {
        "retrieved_chunks": chunks,
        "session_memories": retrieved_memories or state.get("session_memories") or [],
        "graph_evidence": graph_evidence,
        "searched": [
            *state.get("searched", []),
            *(
                {"source": "library", "query": q, "found": n}
                for q, n in zip(queries, found, strict=False)
            ),
        ],
    }


# ---------------------------------------------------------------------------
# Evidence check & query rewriting
# ---------------------------------------------------------------------------
GRADER_PROMPT = """You are the evidence check of a research assistant. Before the answer is written, you judge the retrieved evidence and decide what happens next.

CONVERSATION (latest message last):
<<conversation>>

SEARCHES ALREADY RUN:
<<searches>>

EVIDENCE FOUND (numbered sources):
<<evidence>>

SEARCH TOOLS YOU CAN USE NEXT:
<<tools>>

1. Judge only the evidence above, not your own knowledge. It is sufficient when a grounded, useful answer to the core of the latest message can be written from it with specific facts. The answer may synthesize across sources: the evidence need not state the answer verbatim, use the question's wording, match a requested format such as a "top 5" list, or cover every detail. Evidence that is off-topic, only tangential, or covers just a minor part of the question is insufficient.
2. List in "drop" the numbers of LIBRARY sources that are off-topic for the question and would only add noise to the answer. Never drop a source that is even partly relevant, and never drop the KNOWLEDGE GRAPH source.
3. Choose the next action:
   - "answer": the evidence is sufficient, or no library search could plausibly find better evidence.
   - "library": the user's own documents probably cover what's missing (their papers, notes, videos, repositories).
   Only choose a tool listed above.
4. For "library", write 1 to <<max_queries>> search queries: standalone (resolve pronouns and references from the conversation), specific, built on key terms, names and likely synonyms, and different from the searches already run. Use several queries only when the question has distinct parts; otherwise one.

Reply with JSON only, no prose:
{"sufficient": true or false, "reason": "<one short sentence>", "action": "answer" | "library", "queries": ["<query>", ...], "drop": [<source numbers>]}"""

# Roomy enough for every excerpt of a source: the grader can't judge evidence it isn't shown
GRADER_SOURCE_CHARS = 4000
GRADER_MAX_SOURCES = 10
GRADER_HISTORY_MESSAGES = 4
ACTIONS = ("answer", "library")
TOOL_NOTES = {
    "library": "- library: the user's own documents and knowledge graph",
}


def _clean_queries(raw) -> list[str]:
    """Non-empty, case-insensitively unique queries, capped at CHAT_MAX_SEARCH_QUERIES."""
    queries: list[str] = []
    for q in raw:
        q = str(q or "").strip()[:300]
        if q and q.lower() not in {x.lower() for x in queries}:
            queries.append(q)
    return queries[: settings.CHAT_MAX_SEARCH_QUERIES]


def _source_numbers(raw) -> list[int]:
    numbers = set()
    for n in raw if isinstance(raw, list) else []:
        try:
            numbers.add(int(n))
        except (TypeError, ValueError):
            continue
    return sorted(numbers)


def parse_verdict(text_reply: str) -> dict | None:
    """The grader's JSON verdict, or None when it can't be read (the answer then proceeds as is).
    A reply without an action (the older format) reads as: insufficient -> search the library."""
    match = re.search(r"\{.*\}", text_reply or "", re.DOTALL)
    if not match:
        return None
    try:
        data = json.loads(match.group(0))
    except json.JSONDecodeError:
        return None
    if not isinstance(data, dict) or not isinstance(data.get("sufficient"), bool):
        return None

    raw_queries = data.get("queries") if isinstance(data.get("queries"), list) else []
    if data.get("query"):
        raw_queries = [*raw_queries, data["query"]]
    action = str(data.get("action") or "").strip().lower()
    if data["sufficient"]:
        action = "answer"
    elif action not in ACTIONS:
        action = "library"
    return {
        "sufficient": data["sufficient"],
        "reason": str(data.get("reason") or "").strip()[:300],
        "action": action,
        "queries": _clean_queries(raw_queries),
        "drop": _source_numbers(data.get("drop")),
    }


def _available_tools() -> list[str]:
    return ["library"]


def _grader_sources(state: ResearchChatState) -> list[dict]:
    """The numbered sources the grader is shown; its "drop" numbers index into this list."""
    return build_numbered_sources(
        state.get("retrieved_chunks", []),
        state.get("graph_evidence") or {},
    )[:GRADER_MAX_SOURCES]


def _grader_input(state: ResearchChatState) -> str:
    messages = state.get("messages", [])[-GRADER_HISTORY_MESSAGES:]
    conversation = "\n".join(
        f"{'User' if isinstance(m, HumanMessage) else 'Assistant'}: {_message_text(m)[:800]}"
        for m in messages
    )
    searches = (
        "\n".join(
            f'- {s["source"]}: "{s["query"]}" ({s.get("found", 0)} results)'
            for s in state.get("searched", [])
        )
        or "- none"
    )
    evidence = (
        "\n\n".join(
            _format_source_block(i, src)[:GRADER_SOURCE_CHARS]
            for i, src in enumerate(_grader_sources(state), start=1)
        )
        or "(nothing relevant was found)"
    )
    return (
        GRADER_PROMPT.replace("<<conversation>>", conversation)
        .replace("<<searches>>", searches)
        .replace("<<evidence>>", evidence)
        .replace("<<tools>>", "\n".join(TOOL_NOTES[t] for t in _available_tools()))
        .replace("<<max_queries>>", str(settings.CHAT_MAX_SEARCH_QUERIES))
    )


def plan_queries(state: ResearchChatState, verdict: dict, source: str) -> list[str]:
    """The grader's queries for `source` that haven't run there yet (the question itself when it wrote none)."""
    planned = verdict.get("queries") or [
        _retrieval_query(state.get("messages", []), state.get("question"))
    ]
    already_run = {
        s["query"].strip().lower() for s in state.get("searched", []) if s["source"] == source
    }
    return _clean_queries(q for q in planned if (q or "").strip().lower() not in already_run)


def refine_evidence(state: ResearchChatState, drop: list[int]) -> dict:
    """Knowledge refinement: remove the library sources the grader marked off-topic.
    Returns the state update ({} when nothing is dropped)."""
    sources = _grader_sources(state)
    keys = set()
    for n in drop:
        if not 1 <= n <= len(sources):
            continue
        src = sources[n - 1]
        if src["kind"] == "library" and src["chunks"]:
            keys.add(_source_key(src["chunks"][0]))
    if not keys:
        return {}
    earlier = state.get("rejected") or []
    return {
        "retrieved_chunks": [
            c for c in state.get("retrieved_chunks", []) if _source_key(c) not in keys
        ],
        "rejected": [*earlier, *sorted(keys - set(earlier))],
    }


def _has_evidence(state: ResearchChatState) -> bool:
    return bool(
        state.get("retrieved_chunks") or format_graph_facts(state.get("graph_evidence") or {})
    )


def next_search(state: ResearchChatState, verdict: dict) -> dict:
    """The grader's chosen library search, within the guardrails: never a repeated query.
    {} means answer now."""
    if verdict["action"] == "answer":
        return {}
    queries = plan_queries(state, verdict, "library")
    if queries:
        return {"next_source": "library", "search_queries": queries, "search_query": queries[0]}
    return {}


def _is_strong_first_pass(chunks: list[dict]) -> bool:
    """True when first-pass retrieval already returned high-confidence evidence."""
    if not chunks:
        return False
    top = chunks[0]
    sim = float(top.get("similarity") or 0.0)
    overlap = float(top.get("keyword_overlap") or 0.0)
    rerank_score = top.get("rerank_score")
    if rerank_score is not None and float(rerank_score) < 0.35:
        return False
    return sim >= settings.RAG_STRONG_SIMILARITY and overlap >= settings.RAG_MIN_BAND_COVERAGE


async def evaluate_evidence_node(state: ResearchChatState) -> dict:
    """Grade the evidence, set aside off-topic sources, then answer or retry the library."""
    proceed = {"next_source": None, "search_queries": [], "search_query": None}
    attempts = state.get("retrieval_attempts", 0)
    if len(_question(state).split()) < MIN_RESEARCH_WORDS:
        return proceed
    chunks = state.get("retrieved_chunks") or []
    first_pass_hit = attempts == 0 and bool(chunks)
    if not settings.CHAT_EVIDENCE_GRADING:
        return proceed
    if first_pass_hit and not settings.CHAT_GRADE_FIRST_PASS:
        return proceed
    if first_pass_hit and settings.CHAT_SKIP_STRONG_FIRST_PASS and _is_strong_first_pass(chunks):
        return proceed
    if attempts >= settings.CHAT_MAX_RETRIEVAL_RETRIES:
        return proceed

    try:
        enforce_pipeline_rate_limit(
            scope="pipeline:llm",
            limit=settings.PIPELINE_LLM_RPM,
            window=60,
            identifier=state.get("user_id"),
            description="Research chat evidence grading and search planning",
        )
        reply = await grader_llm.ainvoke(
            [HumanMessage(content=_grader_input(state))],
            config={"tags": [GRADER_TAG], "run_name": GRADER_TAG},
        )
        verdict = parse_verdict(_message_text(reply))
    except Exception as e:
        print(f"Evidence grading failed, skipping the planned search: {e}")
        return proceed
    if verdict is None:
        return proceed

    refined = refine_evidence(state, verdict["drop"])
    if refined and verdict["sufficient"] and not _has_evidence({**state, **refined}):
        refined = {}  # Contradictory verdict: "sufficient" yet every source dropped. Keep the evidence.
    update = {**refined, "evidence_verdict": verdict}

    planned = next_search({**state, **refined}, verdict)
    if not planned:
        return {**proceed, **update}
    return {**update, **planned, "retrieval_attempts": attempts + 1}


def route_after_evaluation(state: ResearchChatState) -> str:
    return "retrieve" if state.get("next_source") == "library" else "generate"


# ---------------------------------------------------------------------------
# Generation
# ---------------------------------------------------------------------------
RESEARCH_SYSTEM_PROMPT = """You are Dusk, a research assistant. Answer every question accurately, grounded in the evidence, as precisely as possible, and complete enough to cover every part of the question.

THE EVIDENCE YOU GET
Numbered sources appear under RETRIEVED SOURCES. Each is labelled with its kind:
- LIBRARY: excerpts from documents, videos or repositories the user added. The strongest evidence.
- KNOWLEDGE GRAPH: entities and relationships extracted from the user's documents. Use it to connect ideas across sources; cite the underlying LIBRARY source as well when it is present.

ANSWER FORMAT (follow exactly)
1. One paragraph: the direct answer in 3-5 plain sentences, at most 120 words, first sentence answering the question outright. Every sentence must carry a fact, a reason or a conclusion. Cover every part of a multi-part question, and include the specific names, numbers, steps, and distinctions the sources provide. Do not omit a requested fact just to stay short. No preamble, no restating the question, no hedging filler, no closing summary.
2. Then a blank line and 3-6 bullet points, each starting with "- ", each a single line of at most 24 words, each adding one distinct key fact, step, mechanism or distinction the paragraph didn't spell out. Start each bullet with its content, not a label followed by a colon. A bullet that rests on a source ends with that source's number, exactly like a sentence of the paragraph. Always write the bullets when there are sources to draw on; skip them only for a conversational message or when there is nothing more to add than the paragraph says.
3. Nothing else: no headings, no tables, no bold or italics, no bold labels, no emoji, no notes or disclaimers about which sources were or weren't used, no references or bibliography. Use a fenced code block only when the user asks for code or commands. Never draw ASCII art or text diagrams.
4. Write in a calm, plain register: precise words, short sentences, no superlatives or marketing tone.

EVIDENCE RULES
- Cite every evidence-backed claim, in the paragraph and in every bullet, with its source number at the end of its sentence, just before the final punctuation, e.g. "... seam placement [1]." or "... [2][3]." Only cite numbers that exist below, only for claims they support. Cite the one source that states the claim most directly; add a second number only when the claim needs both.
- General knowledge may explain or fill gaps, but never carries a citation.
- If sources conflict, say so in one clause with both citations. If the evidence can't answer part of the question, state what's missing in one short bullet. Never invent sources, statistics, quotes or URLs.
- Build on the conversation so far; don't repeat what was already established.

AFTER THE ANSWER
Write a line containing only <<follow_ups_marker>>, then these lines, fields separated by " | ", with no numbering or bullets:
- REL | <relation id> | why this link matters to the answer, at most 12 words
  Up to 3 lines. Only ids listed under "Relations:" in the KNOWLEDGE GRAPH source, only links the answer actually relies on. Skip when there are none.
- Then up to <<follow_ups_count>> research threads, the open ends a researcher would pull next, each one of:
  GAP | what the sources don't cover, at most 14 words | the question that would fill it?
  TENSION | where the sources disagree or pull apart, at most 14 words | the question that would settle it?
  DEEPER | the exact name of one concept from the sources | a specific question that digs into it?
  Write a TENSION only when the sources really conflict. Questions are one line, at most 12 words, ending with "?".
  Each digs into an idea, method, claim, assumption or limitation from the sources the answer used, never something generic, and nothing the answer already covers.
- never write a source's title in these lines; say "the paper", "the video", "this repo", "the article", or name the concept itself
For small talk, write no marker and nothing after the answer."""

FOLLOW_UPS_MARKER = "@@FOLLOW_UPS@@"
MAX_FOLLOW_UP_CHARS = 110

RESEARCH_SYSTEM_PROMPT = RESEARCH_SYSTEM_PROMPT.replace(
    "<<follow_ups_marker>>", FOLLOW_UPS_MARKER
).replace("<<follow_ups_count>>", str(settings.CHAT_SUGGESTION_COUNT))


MAX_RELATIONS_SHOWN = 3
MAX_THREAD_TEXT_CHARS = 140
MAX_SESSION_TITLE_CHARS = 42
THREAD_KINDS = {"GAP": "gap", "TENSION": "tension", "DEEPER": "deeper"}

SESSION_TITLE_NOTE = (
    "\n\nFIRST TURN TITLE: Also write one line right after "
    f"{FOLLOW_UPS_MARKER}: TITLE | <specific 3-6 word session title, max 40 chars, no quotes>."
)


def _clean_field(value: str) -> str:
    return " ".join(value.strip().strip("\"'“”*_").split())


def _parse_relation(fields: list[str], known: dict[str, dict], relations: list[dict]) -> None:
    rel = known.get(fields[0].upper()) if fields else None
    if (
        not rel
        or len(relations) >= MAX_RELATIONS_SHOWN
        or any(r["id"] == rel["id"] for r in relations)
    ):
        return
    relations.append(
        {
            **rel,
            "definition": rel.get("definition", ""),
            "note": _clean_field(fields[1])[:MAX_THREAD_TEXT_CHARS] if len(fields) > 1 else "",
        }
    )


def _parse_thread(kind: str, fields: list[str]) -> dict | None:
    if len(fields) < 2:
        return None
    text, question = _clean_field(fields[0]), _clean_field(fields[1])
    if (
        not text
        or not question
        or len(text) > MAX_THREAD_TEXT_CHARS
        or len(question) > MAX_FOLLOW_UP_CHARS
    ):
        return None
    thread = {"kind": kind, "text": text, "question": question}
    if kind == "deeper":
        thread["concept"] = text
    return thread


def _parse_thread_line(line: str, head_word: str, fields: list[str]) -> dict | None:
    if head_word in THREAD_KINDS:
        return _parse_thread(THREAD_KINDS[head_word], fields)
    if not fields:
        bare = _clean_field(line)
        if bare.endswith("?") and len(bare) <= MAX_FOLLOW_UP_CHARS:
            return {"kind": "deeper", "text": "", "question": bare}
    return None


def split_answer_extras(
    text: str, relations: list[dict] | None = None, limit: int | None = None
) -> tuple[str, list[dict], list[dict]]:
    """
    Separate the answer from what the model writes after FOLLOW_UPS_MARKER: relations it picked from the graph
    (REL lines, kept only when the id is one it was given) and typed research threads (GAP, TENSION, DEEPER).
    A bare question line, as older prompts produced, becomes a "deeper" thread with no concept.
    """
    at = text.find(FOLLOW_UPS_MARKER)
    if at < 0:
        return text.rstrip(), [], []
    answer, tail = text[:at].rstrip(), text[at + len(FOLLOW_UPS_MARKER) :]
    limit = settings.CHAT_SUGGESTION_COUNT if limit is None else limit
    known = {r["id"].upper(): r for r in relations or []}
    picked: list[dict] = []
    threads: list[dict] = []
    seen: set[str] = set()
    for line in tail.splitlines():
        line = re.sub(r"^\s*(?:[-*•]|\d+[.)])\s*", "", line).strip()
        if not line:
            continue
        head, *fields = [f.strip() for f in line.split("|")]
        head_word = _clean_field(head).upper()
        if head_word == "REL":
            _parse_relation(fields, known, picked)
            continue
        if head_word == "TITLE":
            continue
        thread = _parse_thread_line(line, head_word, fields)
        if not thread or thread["question"].lower() in seen or len(threads) >= limit:
            continue
        seen.add(thread["question"].lower())
        threads.append(thread)
    return answer, picked, threads


def extract_session_title(text: str) -> str | None:
    """Extract an optional `TITLE | <title>` line from the FOLLOW_UPS_MARKER trailer."""
    at = text.find(FOLLOW_UPS_MARKER)
    if at < 0:
        return None
    tail = text[at + len(FOLLOW_UPS_MARKER) :]
    for line in tail.splitlines():
        line = re.sub(r"^\s*(?:[-*•]|\d+[.)])\s*", "", line).strip()
        if not line:
            continue
        head, *fields = [f.strip() for f in line.split("|")]
        if _clean_field(head).upper() == "TITLE" and fields:
            title = _clean_field(fields[0]).strip(" .:-")
            if not title:
                return None
            if len(title) > MAX_SESSION_TITLE_CHARS:
                title = title[:MAX_SESSION_TITLE_CHARS].rsplit(" ", 1)[0].strip()
            return title or None
    return None


def split_follow_ups(text: str, limit: int | None = None) -> tuple[str, list[str]]:
    """The answer and just the questions of its research threads."""
    answer, _, threads = split_answer_extras(text, limit=limit)
    return answer, [t["question"] for t in threads]


NO_CONTEXT_NOTE = (
    "\n\nNo library sources or knowledge graph facts were found for this message. If it is brief small talk, "
    "reply briefly in plain text without citations. Otherwise, state plainly that this is not covered in the "
    "current library or knowledge graph, without inventing facts or adding citation markers."
)

RETRY_NOTE = (
    "\n\nThe first search did not find enough evidence, so the query was rewritten and searched again. Searches run: "
    "<<searches>>. The sources above combine every search. If they still don't fully answer the question, "
    "state what is missing in one short bullet rather than filling the gap with uncited claims."
)

KIND_LABEL = {"library": "LIBRARY", "graph": "KNOWLEDGE GRAPH"}


def build_numbered_sources(chunks: list[dict], graph_evidence: dict | None) -> list[dict]:
    """Library sources first (grouped by document), then the knowledge graph."""
    sources_map: dict[str, dict] = {}
    for chunk in chunks:
        sid = str(chunk.get("source_id") or chunk.get("source_title", "Document"))
        if sid not in sources_map:
            sources_map[sid] = {
                "kind": "library",
                "source_id": chunk.get("source_id"),
                "source_title": chunk.get("source_title", "Document"),
                "canonical_uri": chunk.get("canonical_uri"),
                "source_type": chunk.get("source_type", "document"),
                "retrieved_via": chunk.get("retrieved_via", "library"),
                "matched_entities": chunk.get("matched_entities", []),
                "chunks": [],
            }
        sources_map[sid]["chunks"].append(chunk)
    sources = list(sources_map.values())

    graph_facts = format_graph_facts(graph_evidence or {})
    if graph_facts:
        labels = [e["label"] for e in (graph_evidence or {}).get("entities", [])[:3]]
        sources.append(
            {
                "kind": "graph",
                "source_id": None,
                "source_title": "Knowledge graph: " + ", ".join(labels),
                "canonical_uri": None,
                "source_type": "graph",
                "retrieved_via": "graph",
                "matched_entities": labels,
                "chunks": [{"content": graph_facts, "chunk_index": 0}],
            }
        )
    return sources


def _format_source_block(index: int, src: dict) -> str:
    header = f"[{index}] {KIND_LABEL[src['kind']]} · {src.get('source_title') or f'Source {index}'}"
    if src.get("canonical_uri"):
        header += f" · {src['canonical_uri']}"
    if src["kind"] == "library" and src.get("matched_entities"):
        header += f" · linked via graph concepts: {', '.join(src['matched_entities'][:4])}"
    excerpts = [
        ch.get("content", "").strip()
        for ch in src["chunks"][: settings.RAG_MAX_CHUNKS_PER_SOURCE]
        if ch.get("content")
    ]
    return header + "\n" + "\n\n".join(excerpts)


def _build_system_prompt(
    state: ResearchChatState,
    sources_list: list[dict],
    graph_evidence: dict,
    session_memories: list[dict],
) -> str:
    context_sections = []
    user_context = [f"- {m}" for m in graph_evidence.get("memories", [])]
    user_context += [f"- {m.get('content')}" for m in session_memories if m.get("content")]
    if user_context:
        context_sections.append(
            "=== USER CONTEXT (interests and past session insights; not citable) ===\n"
            + "\n".join(user_context)
        )
    if sources_list:
        blocks = [_format_source_block(i, src) for i, src in enumerate(sources_list, start=1)]
        context_sections.append("=== RETRIEVED SOURCES ===\n" + "\n\n---\n\n".join(blocks))

    system_prompt = RESEARCH_SYSTEM_PROMPT
    if context_sections:
        system_prompt += "\n\nPROVIDED CONTEXT:\n" + "\n\n".join(context_sections)

    if not sources_list:
        system_prompt += NO_CONTEXT_NOTE
    elif state.get("retrieval_attempts"):
        searches = "; ".join(f'{s["source"]} "{s["query"]}"' for s in state.get("searched", []))
        system_prompt += RETRY_NOTE.replace("<<searches>>", searches)

    if state.get("needs_session_title"):
        system_prompt += SESSION_TITLE_NOTE
    return system_prompt


def _collect_actual_citations(response_text: str, sources_list: list[dict]) -> list[dict]:
    """Keep only sources the answer actually cites (by number, or by naming a library source)."""
    cited_nums = {int(m) for m in re.findall(r"\[(\d+)\]", response_text)}
    lowered = response_text.lower()
    actual_citations = []
    for i, src in enumerate(sources_list, start=1):
        title_lower = (src.get("source_title") or "").lower()
        named = src["kind"] == "library" and len(title_lower) > 4 and title_lower in lowered
        if i not in cited_nums and not named:
            continue
        first_chunk = src["chunks"][0] if src["chunks"] else {}
        snippet = " ... ".join(
            c.get("content", "").strip() for c in src["chunks"][:2] if c.get("content")
        )
        actual_citations.append(
            {
                "citation_index": i,
                "source_id": src.get("source_id"),
                "source_title": src.get("source_title", f"Source {i}"),
                "canonical_uri": src.get("canonical_uri"),
                "source_type": src.get("source_type", "document"),
                "retrieved_via": src.get("retrieved_via"),
                "matched_entities": src.get("matched_entities", []),
                "content": snippet[:300] or first_chunk.get("content", "")[:300],
                "chunk_index": first_chunk.get("chunk_index", 0),
            }
        )
    return actual_citations


async def generate_node(state: ResearchChatState) -> dict:
    """Generate the final, cited response from library and graph evidence."""
    messages = state.get("messages", [])
    chunks = state.get("retrieved_chunks", [])
    graph_evidence = state.get("graph_evidence") or {}
    session_memories = state.get("session_memories", [])
    user_id = state.get("user_id")

    sources_list = build_numbered_sources(chunks, graph_evidence)
    system_prompt = _build_system_prompt(state, sources_list, graph_evidence, session_memories)

    # System prompt + recent conversation (chat_service already caps the history length)
    llm_messages = [SystemMessage(content=system_prompt)]
    llm_messages.extend(messages)

    enforce_pipeline_rate_limit(
        scope="pipeline:llm",
        limit=settings.PIPELINE_LLM_RPM,
        window=60,
        identifier=user_id,
        description="LangGraph research assistant synthesis LLM invocation",
    )

    response = await llm.ainvoke(llm_messages)
    raw_response_text = _message_text(response)
    response_text, relations, threads = split_answer_extras(
        raw_response_text, graph_evidence.get("relations")
    )
    session_title = (
        extract_session_title(raw_response_text) if state.get("needs_session_title") else None
    )
    follow_ups = [t["question"] for t in threads]
    actual_citations = _collect_actual_citations(response_text, sources_list)

    return {
        "messages": [AIMessage(content=response_text)],
        "citations": actual_citations,
        "follow_ups": follow_ups,
        "relations": relations,
        "threads": threads,
        "session_title": session_title,
        "evidence": select_evidence(response_text, sources_list),
        # The numbered source blocks the answer was grounded in, for RAGAS (app/evaluation)
        "contexts": [_format_source_block(i, src) for i, src in enumerate(sources_list, start=1)],
    }
