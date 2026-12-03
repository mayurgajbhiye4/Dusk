"""Universal search: one query over the user's sessions, sources, and knowledge-map concepts and relations."""

import asyncio
import uuid

from sqlalchemy import case, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.research_session import ResearchSession
from app.db.models.source import Source
from app.schemas.search import EntityHit, EntityRef, RelationHit, SearchResults
from app.services.session_service import _source_count, _with_count
from app.services.source_service import _library_filters


def _name_rank(column, q: str):
    """0 for an exact name, 1 when the name starts with the query, 2 otherwise: best matches first."""
    lowered = func.lower(column)
    return case(
        (lowered == q.lower(), 0), (lowered.startswith(q.lower(), autoescape=True), 1), else_=2
    )


async def search_sessions(
    db: AsyncSession, user_id: uuid.UUID, q: str, limit: int
) -> list[ResearchSession]:
    stmt = (
        select(ResearchSession, _source_count())
        .where(
            ResearchSession.user_id == user_id,
            or_(
                ResearchSession.title.icontains(q, autoescape=True),
                ResearchSession.session_summary.icontains(q, autoescape=True),
            ),
        )
        .order_by(
            _name_rank(ResearchSession.title, q),
            ResearchSession.last_activity_at.desc(),
            ResearchSession.id.desc(),
        )
        .limit(limit)
    )
    return [_with_count(row) for row in (await db.execute(stmt)).all()]


async def search_sources(db: AsyncSession, user_id: uuid.UUID, q: str, limit: int) -> list[Source]:
    # The library's own filter (title or URL, owner only); unlike listing the library, searching writes nothing
    stmt = (
        select(Source)
        .where(*_library_filters(user_id, query=q))
        .order_by(
            _name_rank(Source.title, q),
            func.coalesce(Source.last_indexed_at, Source.created_at).desc(),
            Source.id.desc(),
        )
        .limit(limit)
    )
    return list((await db.execute(stmt)).scalars().all())


def _relation(row: dict) -> RelationHit:
    return RelationHit(
        relationship=row["relationship"],
        description=row.get("description"),
        source=EntityRef(
            id=row["from_id"], label=row["from_label"], type=row.get("from_type") or "Concept"
        ),
        target=EntityRef(
            id=row["to_id"], label=row["to_label"], type=row.get("to_type") or "Concept"
        ),
        source_ids=row.get("source_ids") or [],
    )


async def search_everything(
    db: AsyncSession, user_id: uuid.UUID, q: str, limit: int = 5
) -> SearchResults:
    """Everything of the user's that matches `q`, best first within each group. The graph is searched in a thread
    while Postgres answers; one AsyncSession runs its two queries in turn."""
    from app.graph.engine import graph_engine

    q = " ".join(q.split())
    graph_available = graph_engine is not None and graph_engine.driver is not None
    if not q:
        return SearchResults(query="", graph_available=graph_available)

    graph_task = (
        asyncio.create_task(asyncio.to_thread(graph_engine.search_graph, q, str(user_id), limit))
        if graph_available
        else None
    )
    try:
        sessions = await search_sessions(db, user_id, q, limit)
        sources = await search_sources(db, user_id, q, limit)
    except Exception:
        if graph_task and not graph_task.done():
            graph_task.cancel()
        raise
    graph = await graph_task if graph_task else {"entities": [], "relations": []}

    return SearchResults(
        query=q,
        sessions=sessions,
        sources=sources,
        entities=[
            EntityHit(
                id=row["id"],
                label=row["label"],
                type=row.get("type") or "Concept",
                description=row.get("description"),
                source_ids=row.get("source_ids") or [],
            )
            for row in graph["entities"]
            if row.get("id") and row.get("label")
        ],
        relations=[
            _relation(row) for row in graph["relations"] if row.get("from_id") and row.get("to_id")
        ],
        graph_available=graph_available,
    )
