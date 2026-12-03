import asyncio
import hashlib
import logging
import re
import time
import uuid
from datetime import UTC, datetime
from typing import Any

from app.core.config import settings
from app.core.rate_limit import enforce_pipeline_rate_limit
from app.graph.engine import MEMORY_RELATIONSHIPS, RESEARCH_TYPES, _sanitize_label, graph_engine

logger = logging.getLogger(__name__)

# L1 in-memory prompt cache (backed by L2 PostgreSQL curiosity_prompt_caches):
# user_id -> {"timestamp": float, "hash": str, "prompts": List[str]}
_PROMPTS_CACHE: dict[str, dict[str, Any]] = {}
_CACHE_TTL_SECONDS = 86400  # 24 hours; graph_hash + force_refresh govern freshness


def _parse_user_uuid(user_id: str) -> uuid.UUID | None:
    try:
        return uuid.UUID(str(user_id))
    except (ValueError, TypeError):
        return None


async def _delete_db_cached_prompts(user_id: str) -> None:
    user_uuid = _parse_user_uuid(user_id)
    if user_uuid is None:
        return
    try:
        from sqlalchemy import delete

        from app.db.models.curiosity_prompt_cache import CuriosityPromptCache
        from app.db.session import async_session_factory

        async with async_session_factory() as db:
            await db.execute(
                delete(CuriosityPromptCache).where(CuriosityPromptCache.user_id == user_uuid)
            )
            await db.commit()
    except Exception as e:
        logger.debug(f"Could not delete persistent curiosity cache: {e}")


def invalidate_prompts_cache(user_id: str) -> None:
    """Invalidates cached prompt suggestions for a user (L1 memory + best-effort L2 DB)."""
    uid = str(user_id)
    _PROMPTS_CACHE.pop(uid, None)
    try:
        loop = asyncio.get_running_loop()
        loop.create_task(_delete_db_cached_prompts(uid))
    except RuntimeError:
        # No running event loop (e.g. sync context / unit tests); graph_hash still prevents stale hits
        pass


_WHO_ARE_YOU = "who are you"

_STOP_WORDS_BOILERPLATE = {
    "hi",
    "hello",
    "hey",
    _WHO_ARE_YOU,
    "what can you do",
    "help me",
    "test",
    "testing",
    "2+2",
    "count 1, 2, 3",
    "count 1 2 3",
}

_BOILERPLATE_PREFIXES = [
    "extract key insights",
    "extract insights",
    "summarize this video",
    "summarize this",
    "summarize in",
    "tell me more about",
    "tell me about",
    "what are the prerequisites for understanding",
    "what are the prerequisites for",
    "what is",
    "what are",
    "how does",
    "explain to me",
    "explain",
    "explore",
    "synthesize",
    "compare",
    "analyze",
]


def clean_concept_label(label: str | None) -> str:
    """Cleans conversational prefixes, prompt wrappers, and trailing punctuation from concept labels."""
    if not label:
        return ""
    cleaned = label.strip().strip("\"'`")
    # Replace unicode artifact with hyphen
    cleaned = cleaned.replace("\ufffd", "-")

    changed = True
    while changed:
        changed = False
        lower = cleaned.lower()
        for p in _BOILERPLATE_PREFIXES:
            if lower.startswith(p):
                cleaned = cleaned[len(p) :].strip()
                changed = True
                break

    if "relate to other concepts" in cleaned.lower():
        cleaned = cleaned.lower().split("relate to other concepts")[0].strip()

    cleaned = cleaned.strip(".?!:;,- ")
    return cleaned


def is_valid_concept(label: str | None) -> bool:
    """Validates whether a string represents a substantive concept rather than a prompt instruction or greeting."""
    if not label:
        return False
    cleaned = clean_concept_label(label)
    if len(cleaned) < 3 or len(cleaned) > 75:
        return False
    lower = cleaned.lower()
    if lower in _STOP_WORDS_BOILERPLATE:
        return False
    if lower.startswith((_WHO_ARE_YOU, "count ", "extract key", "summarize")):
        return False
    # If it has more than 7 words, it's a sentence or question rather than a concept name
    return len(cleaned.split()) <= 7


def clean_source_title(title: str | None) -> str:
    """Produces a clean, displayable title from a source/document name."""
    if not title:
        return "Recent Document"
    cleaned = title.strip().replace("\ufffd", "-")
    # If GitHub repo format user/repo -> repo
    if "/" in cleaned and len(cleaned.split("/")) == 2 and not cleaned.startswith("http"):
        parts = cleaned.split("/")
        return parts[1]
    # Strip URL domain if raw URL
    if cleaned.startswith(("http://", "https://")):
        return cleaned.split("/")[-1] or cleaned
    # Trim trailing parentheticals if too long
    if len(cleaned) > 45:
        cleaned = cleaned[:45].rstrip(" -:,") + "..."
    return cleaned


class UserMemoryStore:
    def __init__(self, user_id: str):
        self.user_id = str(user_id)

    def cleanup_legacy_query_nodes(self):
        """Cleans up legacy query_ nodes and non-concept junk linked to this user in Neo4j."""
        query = """
        MATCH (:User {id: $user_id})-[r]->(t)
        WHERE NOT t:User AND NOT t:Document
          AND (t.id STARTS WITH 'query_'
               OR (t.label IS NOT NULL AND t.label =~ '(?i)^(who are you|hi|hello|test|count .*|summarize .*|extract key .*|2\\+2.*)$'))
        DELETE r
        WITH t
        WHERE NOT (t)<--()
        DETACH DELETE t
        """
        try:
            graph_engine._execute_write(query, {"user_id": self.user_id})
        except Exception as e:
            logger.debug(f"Failed to cleanup legacy query nodes: {e}")

    def record_interaction(
        self,
        action: str,
        target_node_id: str,
        target_label: str = None,
        target_type: str = "Concept",
    ):
        """
        Action can be 'LIKES', 'DISLIKES', 'EXPLORED', 'CURIOUS_ABOUT'.
        Links the user's root node to the target entity in the universal graph.
        """
        # Both are interpolated into the Cypher below (labels and relationship types can't be parameters),
        # so only the four memory relationships and a sanitized label may get through
        action_rel = action.upper().replace(" ", "_")
        if action_rel not in MEMORY_RELATIONSHIPS:
            raise ValueError(f"Unknown memory action: {action!r}")
        target_label = target_label or target_node_id
        target_type = _sanitize_label(target_type)

        # Validate concept to avoid polluting the graph with chat sentences
        if target_type == "Concept" and not is_valid_concept(target_label):
            return

        query = f"""
        MERGE (u:User {{id: $user_id}})
        ON CREATE SET u.label = 'User', u.created_at = timestamp()
        MERGE (t:{target_type} {{id: $target_id}})
        ON CREATE SET t.label = $target_label, t.type = $target_type, t.created_at = timestamp()
        ON MATCH SET t.label = coalesce($target_label, t.label)
        MERGE (u)-[r:{action_rel}]->(t)
        SET r.timestamp = timestamp()
        """
        graph_engine._execute_write(
            query,
            {
                "user_id": self.user_id,
                "target_id": target_node_id,
                "target_label": target_label,
                "target_type": target_type,
            },
        )

    def record_chat_interaction(self, user_query: str):
        """
        Smartly records chat interaction in the user's graph:
        1. Avoids conversational noise ("hi", "who are you", etc.).
        2. Detects mentions of existing knowledge graph concepts and connects them.
        3. If attached sources exist, connects EXPLORED to the source documents.
        """
        if not user_query or not graph_engine.driver:
            return

        query_cleaned = user_query.strip()
        lower_query = query_cleaned.lower()

        # Ignore pure filler / test prompts
        if lower_query in _STOP_WORDS_BOILERPLATE or lower_query.startswith(
            (_WHO_ARE_YOU, "count 1")
        ):
            return

        # 1. Match query against existing Knowledge Graph concepts/entities for this user
        match_query = """
        MATCH (u:User {id: $user_id})<-[:EXTRACTED_FROM]-(d:Document)-[:MENTIONS]->(n)
        WHERE n.label IS NOT NULL AND length(n.label) > 2
        RETURN DISTINCT n.id AS id, n.label AS label, labels(n)[0] AS type
        LIMIT 50
        """
        try:
            entities = graph_engine._execute_read(match_query, {"user_id": self.user_id})
            matched_nodes = []
            for ent in entities:
                lbl = ent.get("label", "")
                if lbl and len(lbl) > 2 and lbl.lower() in lower_query:
                    matched_nodes.append(ent)

            for m in matched_nodes[:3]:
                self.record_interaction(
                    action="EXPLORED",
                    target_node_id=m["id"],
                    target_label=m["label"],
                    target_type=m.get("type", "Concept"),
                )
        except Exception as e:
            logger.debug(f"Chat concept matching failed: {e}")

    async def get_curiosity_map(self) -> list[dict[str, Any]]:
        """Returns the user's connected nodes (likes, explores, curious_about) for the UI Mindmap."""
        query = """
        MATCH (u:User {id: $user_id})-[r]->(t)
        WHERE type(r) IN ['LIKES', 'DISLIKES', 'EXPLORED', 'CURIOUS_ABOUT']
          AND NOT t.id STARTS WITH 'query_'
          AND NOT (t.label =~ '(?i)^(who are you|hi|hello|count .*|what is .*|tell me .*|explore .*|extract key .*|2\\+2.*)$')
        RETURN t.id AS id, t.label AS label, labels(t)[0] AS type, type(r) AS relationship
        ORDER BY coalesce(r.timestamp, 0) DESC
        LIMIT 20
        """
        results = await asyncio.to_thread(
            graph_engine._execute_read, query, {"user_id": self.user_id}
        )
        # Clean labels
        cleaned = []
        for r in results or []:
            lbl = clean_concept_label(r.get("label"))
            if is_valid_concept(lbl):
                r["label"] = lbl
                cleaned.append(r)
        return cleaned

    async def _fetch_graph_context(self) -> tuple[list, list, list]:
        """Queries sources, user interests, and cross-entity relationships in parallel."""
        params = {"user_id": self.user_id, "research": RESEARCH_TYPES}
        sources_res, interactions_res, rels_res = await asyncio.gather(
            asyncio.to_thread(graph_engine._execute_read, _Q_SOURCES, params),
            asyncio.to_thread(graph_engine._execute_read, _Q_INTERACTIONS, params),
            asyncio.to_thread(graph_engine._execute_read, _Q_RELATIONSHIPS, params),
        )
        return sources_res, interactions_res, rels_res

    async def _generate_llm_prompts(
        self,
        sources_res: list,
        rels_res: list,
        interactions_res: list,
    ) -> list[str] | None:
        """Generates research exploration prompts via LLM, returning None on timeout or failure."""
        if not graph_engine.llm:
            return None
        try:
            enforce_pipeline_rate_limit(
                scope="pipeline:llm",
                limit=settings.PIPELINE_LLM_RPM,
                window=60,
                identifier=self.user_id,
                description="Curiosity prompt suggestions LLM generation",
            )
            prompt_input = _build_llm_prompt_input(sources_res, rels_res, interactions_res)
            response = await asyncio.wait_for(graph_engine.llm.ainvoke(prompt_input), timeout=10.0)
            content_text = _extract_response_text(response.content)
            valid_suggestions = _parse_llm_suggestions(content_text)
            if len(valid_suggestions) >= 2:
                return valid_suggestions[:4]
        except Exception as e:
            logger.warning(
                f"Knowledge Graph prompt LLM generation timed out or failed: {e}. Using smart heuristic generator."
            )
        return None

    async def suggest_prompts(self, force_refresh: bool = False) -> list[str]:
        """
        Generates proactive prompts by deeply exploring the user's Knowledge Graph:
        - Prioritizes the user's latest 5 to 10 ingested sources (EXTRACTED_FROM, MENTIONS).
        - Traverses semantic connections (typed entity-to-entity relations).
        - Incorporates active interests (CURIOUS_ABOUT, LIKES, EXPLORED).
        - Always queries fresh data from the Graph DB to avoid stale prompts.
        """
        # Cleanup legacy query_ nodes if present
        await asyncio.to_thread(self.cleanup_legacy_query_nodes)

        sources_res, interactions_res, rels_res = await self._fetch_graph_context()

        # Empty graph: return nothing so the client shows its own generic
        # starters under a heading that doesn't claim they came from the map.
        if not sources_res and not interactions_res and not rels_res:
            return []

        graph_hash = _compute_graph_hash(sources_res, interactions_res)
        if not force_refresh:
            cached = _get_cached_prompts(self.user_id, graph_hash)
            if cached:
                return cached
            db_cached = await _get_db_cached_prompts(self.user_id, graph_hash)
            if db_cached:
                return _cache_prompts(self.user_id, graph_hash, db_cached)

        llm_prompts = await self._generate_llm_prompts(sources_res, rels_res, interactions_res)
        if llm_prompts is not None:
            await _save_db_cached_prompts(self.user_id, graph_hash, llm_prompts)
            return _cache_prompts(self.user_id, graph_hash, llm_prompts)

        # Heuristic fallback if LLM times out or is offline
        fallback = _generate_heuristic_prompts(sources_res, rels_res, interactions_res)
        await _save_db_cached_prompts(self.user_id, graph_hash, fallback)
        return _cache_prompts(self.user_id, graph_hash, fallback)


_Q_SOURCES = """
MATCH (u:User {id: $user_id})<-[r:EXTRACTED_FROM]-(d:Document)
OPTIONAL MATCH (d)-[:MENTIONS]->(n)
OPTIONAL MATCH (n)-[sr]-(rel) WHERE type(sr) IN $research
WITH d, r,
     collect(DISTINCT n.label)[0..6] AS entities,
     collect(DISTINCT rel.label)[0..4] AS related
ORDER BY coalesce(r.timestamp, d.created_at, 0) DESC
LIMIT 10
RETURN d.id AS doc_id, d.title AS title,
       coalesce(r.timestamp, d.created_at, 0) AS ts,
       entities, related
"""

_Q_INTERACTIONS = """
MATCH (u:User {id: $user_id})-[r]->(t)
WHERE type(r) IN ['CURIOUS_ABOUT', 'LIKES', 'EXPLORED']
  AND NOT t:Document
  AND NOT t.id STARTS WITH 'query_'
  AND NOT (t.label =~ '(?i)^(who are you|hi|hello|count .*|what is .*|tell me .*|explore .*|extract key .*|2\\+2.*)$')
OPTIONAL MATCH (t)-[sr]-(neighbor) WHERE type(sr) IN $research
RETURN type(r) AS rel, t.label AS label, labels(t)[0] AS type,
       coalesce(r.timestamp, 0) AS ts,
       collect(DISTINCT neighbor.label)[0..3] AS related
ORDER BY ts DESC
LIMIT 8
"""

_Q_RELATIONSHIPS = """
MATCH (u:User {id: $user_id})<-[:EXTRACTED_FROM]-(d:Document)-[:MENTIONS]->(a)
MATCH (a)-[rel]->(b)
WHERE type(rel) IN $research AND a.label IS NOT NULL AND b.label IS NOT NULL AND a.label <> b.label
RETURN a.label AS source, labels(a)[0] AS source_type,
       b.label AS target, labels(b)[0] AS target_type,
       d.title AS doc_title
LIMIT 12
"""


def _compute_graph_hash(sources_res: list | None, interactions_res: list | None) -> str:
    """Deterministic SHA-256 fingerprint of the user's graph (order-independent)."""
    sources_sig = "|".join(
        sorted({f"{s.get('doc_id')}:{s.get('ts')}" for s in (sources_res or [])})
    )
    interactions_sig = "|".join(
        sorted({f"{i.get('label')}:{i.get('rel')}" for i in (interactions_res or [])})
    )
    raw = f"{sources_sig}::{interactions_sig}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _get_cached_prompts(user_id: str, graph_hash: str) -> list[str] | None:
    cached = _PROMPTS_CACHE.get(user_id)
    if not cached:
        return None
    is_fresh = (time.time() - cached.get("timestamp", 0)) < _CACHE_TTL_SECONDS
    if is_fresh and cached.get("hash") == graph_hash and cached.get("prompts"):
        return cached["prompts"]
    return None


def _cache_prompts(user_id: str, graph_hash: str, prompts: list[str]) -> list[str]:
    _PROMPTS_CACHE[user_id] = {
        "timestamp": time.time(),
        "hash": graph_hash,
        "prompts": prompts,
    }
    return prompts


async def _get_db_cached_prompts(user_id: str, graph_hash: str) -> list[str] | None:
    """L2 persistent PostgreSQL cache lookup; returns None on miss or DB error."""
    user_uuid = _parse_user_uuid(user_id)
    if user_uuid is None:
        return None
    try:
        from sqlalchemy import select

        from app.db.models.curiosity_prompt_cache import CuriosityPromptCache
        from app.db.session import async_session_factory

        async with async_session_factory() as db:
            res = await db.execute(
                select(CuriosityPromptCache).where(CuriosityPromptCache.user_id == user_uuid)
            )
            row = res.scalars().first()
            if not row or row.graph_hash != graph_hash or not row.prompts:
                return None
            updated = row.updated_at
            if updated.tzinfo is None:
                updated = updated.replace(tzinfo=UTC)
            if (datetime.now(UTC) - updated).total_seconds() >= _CACHE_TTL_SECONDS:
                return None
            return list(row.prompts)
    except Exception as e:
        logger.debug(f"Persistent curiosity cache lookup skipped: {e}")
        return None


async def _save_db_cached_prompts(user_id: str, graph_hash: str, prompts: list[str]) -> None:
    """Upsert L2 persistent PostgreSQL prompt cache; never raises."""
    user_uuid = _parse_user_uuid(user_id)
    if user_uuid is None or not prompts:
        return
    try:
        from sqlalchemy import select

        from app.db.models.curiosity_prompt_cache import CuriosityPromptCache
        from app.db.session import async_session_factory

        now = datetime.now(UTC)
        async with async_session_factory() as db:
            res = await db.execute(
                select(CuriosityPromptCache).where(CuriosityPromptCache.user_id == user_uuid)
            )
            row = res.scalars().first()
            if row is None:
                db.add(
                    CuriosityPromptCache(
                        user_id=user_uuid,
                        graph_hash=graph_hash,
                        prompts=list(prompts),
                        updated_at=now,
                    )
                )
            else:
                row.graph_hash = graph_hash
                row.prompts = list(prompts)
                row.updated_at = now
            await db.commit()
    except Exception as e:
        logger.debug(f"Persistent curiosity cache write skipped: {e}")


def _clean_valid_entities(source: dict[str, Any]) -> list[str]:
    return [clean_concept_label(e) for e in source.get("entities", []) if is_valid_concept(e)]


def _source_heuristic_prompts(sources_res: list | None) -> list[str]:
    valid_sources = [s for s in (sources_res or []) if s.get("title")]
    if not valid_sources:
        return []

    prompts: list[str] = []
    latest_doc = valid_sources[0]
    doc_title = clean_source_title(latest_doc.get("title"))
    entities = _clean_valid_entities(latest_doc)
    if entities:
        prompts.append(f"How is {entities[0]} architected in {doc_title}?")
    else:
        prompts.append(f"Key architectural patterns and insights from {doc_title}")

    if len(valid_sources) > 1:
        second_doc = valid_sources[1]
        doc2_title = clean_source_title(second_doc.get("title"))
        entities2 = _clean_valid_entities(second_doc)
        if entities2:
            prompts.append(f"Analyze trade-offs of {entities2[0]} in {doc2_title}")
        else:
            prompts.append(f"Explore core takeaways and methodology from {doc2_title}")

    return prompts


def _relation_heuristic_prompts(rels_res: list | None, current_count: int) -> list[str]:
    valid_rels = [
        r
        for r in (rels_res or [])
        if is_valid_concept(r.get("source")) and is_valid_concept(r.get("target"))
    ]
    if not valid_rels:
        return []

    rel = valid_rels[0]
    src = clean_concept_label(rel["source"])
    tgt = clean_concept_label(rel["target"])
    prompts = [f"How does {src} connect to {tgt} in your research?"]
    if len(valid_rels) > 1 and current_count + 1 < 3:
        rel2 = valid_rels[1]
        s2 = clean_concept_label(rel2["source"])
        t2 = clean_concept_label(rel2["target"])
        prompts.append(f"Compare implementation strategies: {s2} vs {t2}")
    return prompts


def _generate_heuristic_prompts(
    sources_res: list | None,
    rels_res: list | None,
    interactions_res: list | None,
) -> list[str]:
    prompts = _source_heuristic_prompts(sources_res)
    prompts.extend(_relation_heuristic_prompts(rels_res, len(prompts)))

    valid_interests = [i for i in (interactions_res or []) if is_valid_concept(i.get("label"))]
    if valid_interests and len(prompts) < 3:
        top_interest = clean_concept_label(valid_interests[0]["label"])
        prompts.append(f"Explore emerging breakthroughs and applications in {top_interest}")

    # No generic padding: everything returned here comes from the
    # user's graph. If nothing does, the client shows its own starters.
    return prompts[:4]


def _format_sources_context(sources_res: list | None) -> str:
    lines = []
    for s in (sources_res or [])[:8]:
        title = clean_source_title(s.get("title"))
        ents = _clean_valid_entities(s)
        ents_str = f" (Key entities: {', '.join(ents[:4])})" if ents else ""
        lines.append(f"- Source: '{title}'{ents_str}")
    return "\n".join(lines) if lines else "None"


def _format_rels_context(rels_res: list | None) -> str:
    lines = []
    for r in (rels_res or [])[:8]:
        src = clean_concept_label(r.get("source"))
        tgt = clean_concept_label(r.get("target"))
        if is_valid_concept(src) and is_valid_concept(tgt):
            lines.append(f"- {src} relates to {tgt}")
    return "\n".join(lines) if lines else "None"


def _format_interests_context(interactions_res: list | None) -> str:
    lines = []
    for i in (interactions_res or [])[:6]:
        lbl = clean_concept_label(i.get("label"))
        rel = i.get("rel", "EXPLORED").replace("_", " ").lower()
        if is_valid_concept(lbl):
            lines.append(f"- User {rel}: '{lbl}'")
    return "\n".join(lines) if lines else "None"


def _build_llm_prompt_input(
    sources_res: list | None,
    rels_res: list | None,
    interactions_res: list | None,
) -> str:
    return (
        "The user has ingested sources and explored concepts in their personal research knowledge graph.\n\n"
        "LATEST INGESTED SOURCES (most recent first):\n"
        f"{_format_sources_context(sources_res)}\n\n"
        "KEY CONNECTED RELATIONSHIPS:\n"
        f"{_format_rels_context(rels_res)}\n\n"
        "ACTIVE USER INTERESTS & RECENT TOPICS:\n"
        f"{_format_interests_context(interactions_res)}\n\n"
        "TASK: Generate 3 to 4 natural, thought-provoking, and concise research exploration prompts (under 13 words each) "
        "that the user might want to explore next.\n"
        "CRITICAL RULES:\n"
        "1. Heavily prioritize their latest ingested sources and cross-entity relationships (e.g. trade-offs, synthesis, mechanisms).\n"
        "2. DO NOT concatenate templates with entire sentences. Prompts must be fluid, specific, and grammatically complete.\n"
        "3. DO NOT include phrases like 'who are you', 'tell me about', or echo raw URLs.\n"
        "4. Return ONLY the 3-4 prompts, one per line, with no bullets, numbers, or quotes."
    )


def _extract_response_text(content: Any) -> str:
    if not isinstance(content, list):
        return str(content)
    parts: list[str] = []
    for part in content:
        if isinstance(part, dict):
            parts.append(part.get("text", ""))
        elif hasattr(part, "text"):
            parts.append(part.text)
        else:
            parts.append(str(part))
    return "".join(parts)


def _parse_llm_suggestions(content_text: str) -> list[str]:
    lines = [
        re.sub(r"^[0-9\.\-\*\•\s]+", "", line).strip().strip("\"'`")
        for line in content_text.split("\n")
        if line.strip()
    ]
    return [
        candidate
        for candidate in lines
        if len(candidate) > 10
        and not candidate.startswith(("{", "}", "[", "]"))
        and not candidate.lower().startswith("here are")
    ]
