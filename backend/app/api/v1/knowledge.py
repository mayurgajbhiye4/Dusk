"""Knowledge Graph & User Memory API router."""

import asyncio
import logging
from typing import Any, Literal

from fastapi import APIRouter, BackgroundTasks, Depends, Query
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user, get_db
from app.core.exceptions import RateLimitError
from app.core.rate_limit import (
    rate_limit_knowledge_curiosity,
    rate_limit_knowledge_graphs,
    rate_limit_knowledge_interact,
    rate_limit_knowledge_reextract,
)
from app.db.models.source import Source, SourceStatus
from app.db.models.user import User
from app.graph.engine import graph_engine
from app.graph.mindmap import build_mindmap_prompt, build_mindmaps_from_graph
from app.memory.store import UserMemoryStore, invalidate_prompts_cache
from app.schemas.pagination import PageLimit, PageSkip

logger = logging.getLogger(__name__)

router = APIRouter()


class MemoryInteractionRequest(BaseModel):
    # Becomes a relationship type in Cypher, so only these four are accepted
    action: Literal["LIKES", "DISLIKES", "EXPLORED", "CURIOUS_ABOUT"]
    target_node_id: str = Field(min_length=1, max_length=512)
    target_label: str | None = Field(default=None, max_length=512)
    target_type: str = Field(default="Concept", max_length=40)


class CuriosityResponse(BaseModel):
    suggested_prompts: list[str]
    curiosity_map: list[dict[str, Any]]


class KnowledgeGraphResponse(BaseModel):
    nodes: list[dict[str, Any]]
    edges: list[dict[str, Any]]


class ReextractResponse(BaseModel):
    queued: int
    already_running: bool = False


class GraphSummaryItem(BaseModel):
    id: str
    title: str
    description: str | None = None
    type: str  # 'universal', 'document', 'memory'
    source_id: str | None = None
    node_count: int
    edge_count: int
    top_entities: list[str] = []
    created_at: str | None = None


class MindMapNodeResponse(BaseModel):
    id: str
    label: str
    kind: Literal["root", "concept", "source"]
    edge_label: str | None = None
    tone: Literal["agree", "oppose", "neutral"] | None = None
    entity_id: str | None = None
    entity_type: str | None = None
    source_id: str | None = None
    description: str | None = None
    sample_prompt: str = ""
    children: list["MindMapNodeResponse"] = Field(default_factory=list)


MindMapNodeResponse.model_rebuild()


class MindMapItemResponse(BaseModel):
    id: str
    title: str
    relation_label: str
    relationship: str
    tone: Literal["agree", "oppose", "neutral"]
    description: str | None = None
    source_label: str
    target_label: str
    source_ids: list[str] = Field(default_factory=list)
    concept_count: int = 0
    root: MindMapNodeResponse


class MindMapsResponse(BaseModel):
    mindmaps: list[MindMapItemResponse] = Field(default_factory=list)
    total: int = 0


class MindMapExploreRequest(BaseModel):
    entity_id: str = Field(min_length=1, max_length=512)
    entity_label: str = Field(min_length=1, max_length=512)
    root_label: str | None = Field(default=None, max_length=512)
    entity_type: str = Field(default="Concept", max_length=40)
    mindmap_id: str | None = Field(default=None, max_length=512)


class MindMapExploreResponse(BaseModel):
    prompt: str
    recorded: bool = False


@router.post("/memory/interact", dependencies=[Depends(rate_limit_knowledge_interact)])
async def record_interaction(
    req: MemoryInteractionRequest, current_user: User = Depends(get_current_user)
):
    """Record a user memory interaction (like, dislike, explore, curious_about)."""
    store = UserMemoryStore(str(current_user.id))
    await asyncio.to_thread(
        store.record_interaction,
        action=req.action,
        target_node_id=req.target_node_id,
        target_label=req.target_label,
        target_type=req.target_type,
    )
    return {"status": "success"}


@router.get(
    "/memory/curiosity",
    response_model=CuriosityResponse,
    dependencies=[Depends(rate_limit_knowledge_curiosity)],
)
async def get_curiosity(refresh: bool = False, current_user: User = Depends(get_current_user)):
    """Get personalized prompt suggestions and curiosity map for the user with parallel non-blocking execution."""
    store = UserMemoryStore(str(current_user.id))
    prompts, curiosity_map = await asyncio.gather(
        store.suggest_prompts(force_refresh=refresh), store.get_curiosity_map()
    )
    return CuriosityResponse(suggested_prompts=prompts, curiosity_map=curiosity_map)


@router.get(
    "/graphs",
    response_model=list[GraphSummaryItem],
    dependencies=[Depends(rate_limit_knowledge_graphs)],
)
async def list_graphs(
    current_user: User = Depends(get_current_user),
    skip: PageSkip = 0,
    limit: PageLimit = 20,
):
    """List all available knowledge graphs (universal, mindmap, and per-document subgraphs) for graph browser."""
    return await asyncio.to_thread(
        graph_engine.list_user_graphs, str(current_user.id), skip=skip, limit=limit
    )


@router.get(
    "/graph",
    response_model=KnowledgeGraphResponse,
    dependencies=[Depends(rate_limit_knowledge_graphs)],
)
async def get_knowledge_graph(
    graph_id: str = "universal", current_user: User = Depends(get_current_user)
):
    """Get a specific knowledge graph by ID (universal, memory, or document subgraph)."""
    graph_data = await asyncio.to_thread(
        graph_engine.get_graph_by_id, str(current_user.id), graph_id
    )
    return KnowledgeGraphResponse(
        nodes=graph_data.get("nodes", []), edges=graph_data.get("edges", [])
    )


@router.get(
    "/graphs/{graph_id}",
    response_model=KnowledgeGraphResponse,
    dependencies=[Depends(rate_limit_knowledge_graphs)],
)
async def get_graph_by_id_endpoint(graph_id: str, current_user: User = Depends(get_current_user)):
    """Get a specific knowledge graph by path ID."""
    graph_data = await asyncio.to_thread(
        graph_engine.get_graph_by_id, str(current_user.id), graph_id
    )
    return KnowledgeGraphResponse(
        nodes=graph_data.get("nodes", []), edges=graph_data.get("edges", [])
    )


# Users with a rebuild in flight, so a second click doesn't start a parallel run
_REEXTRACT_RUNNING: set[str] = set()
_REEXTRACT_MAX_RETRIES = 3


async def _reextract_sources(user_id: str, sources: list[tuple[str, str, str]]) -> None:
    """Re-runs extraction for each source in turn, waiting out the pipeline LLM limit when it trips."""
    try:
        for source_id, title, text in sources:
            for _ in range(_REEXTRACT_MAX_RETRIES):
                try:
                    await asyncio.to_thread(
                        graph_engine.reextract_source, text, source_id, title, user_id
                    )
                    break
                except RateLimitError as e:
                    await asyncio.sleep((e.retry_after or 30) + 1)
            else:
                logger.warning(
                    "Gave up rebuilding relations for source %s after rate-limit retries", source_id
                )
    finally:
        invalidate_prompts_cache(user_id)
        _REEXTRACT_RUNNING.discard(user_id)


@router.post(
    "/graph/reextract",
    response_model=ReextractResponse,
    dependencies=[Depends(rate_limit_knowledge_reextract)],
)
async def reextract_graph(
    background_tasks: BackgroundTasks,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Rebuild typed, described relations for every indexed source. Returns at once; the work runs in the background."""
    user_id = str(current_user.id)
    if user_id in _REEXTRACT_RUNNING:
        return ReextractResponse(queued=0, already_running=True)

    stmt = select(Source.id, Source.title, Source.content_text).where(
        Source.user_id == current_user.id,
        Source.status == SourceStatus.indexed,
        Source.content_text.is_not(None),
    )
    rows = (await db.execute(stmt)).all()
    sources = [
        (str(sid), title or "Untitled Source", text[:2500]) for sid, title, text in rows if text
    ]
    if sources and graph_engine.driver:
        _REEXTRACT_RUNNING.add(user_id)
        background_tasks.add_task(_reextract_sources, user_id, sources)
        return ReextractResponse(queued=len(sources))
    return ReextractResponse(queued=0)


@router.get(
    "/mindmaps",
    response_model=MindMapsResponse,
    dependencies=[Depends(rate_limit_knowledge_graphs)],
)
async def get_mindmaps(
    graph_id: str = "universal",
    source_ids: list[str] | None = Query(default=None),
    current_user: User = Depends(get_current_user),
):
    """Build expandable hierarchical Mind Maps from the user's knowledge graph."""
    graph_data = await asyncio.to_thread(
        graph_engine.get_graph_by_id, str(current_user.id), graph_id
    )
    scoped_ids: set[str] | None = None
    if source_ids:
        flat: set[str] = set()
        for raw in source_ids:
            for part in raw.split(","):
                cleaned = part.strip()
                if cleaned:
                    flat.add(cleaned)
        if flat:
            scoped_ids = flat

    items = build_mindmaps_from_graph(
        graph_data.get("nodes", []),
        graph_data.get("edges", []),
        source_ids=scoped_ids,
    )
    return MindMapsResponse(
        mindmaps=[MindMapItemResponse.model_validate(item) for item in items],
        total=len(items),
    )


@router.post(
    "/mindmaps/explore",
    response_model=MindMapExploreResponse,
    dependencies=[Depends(rate_limit_knowledge_interact)],
)
async def explore_mindmap_entity(
    req: MindMapExploreRequest,
    current_user: User = Depends(get_current_user),
):
    """Record a mind-map entity exploration and return its contextual discussion prompt."""
    prompt = build_mindmap_prompt(req.entity_label, req.root_label)
    recorded = False
    try:
        store = UserMemoryStore(str(current_user.id))
        await asyncio.to_thread(
            store.record_interaction,
            action="EXPLORED",
            target_node_id=req.entity_id,
            target_label=req.entity_label,
            target_type=req.entity_type,
        )
        recorded = True
    except Exception as exc:
        logger.debug("Mind map exploration tracking skipped: %s", exc)
    return MindMapExploreResponse(prompt=prompt, recorded=recorded)
