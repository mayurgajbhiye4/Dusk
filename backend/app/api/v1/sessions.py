"""Sessions API router."""

import uuid

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user, get_db
from app.api.uploads import read_upload
from app.core.rate_limit import (
    rate_limit_sessions_create,
    rate_limit_sessions_delete,
    rate_limit_sessions_read,
    rate_limit_sessions_update,
    rate_limit_sources_delete,
    rate_limit_sources_ingest,
    rate_limit_sources_read,
)
from app.db.models.source import SourceStatus
from app.db.models.user import User
from app.schemas.pagination import PageLimit, PageSkip
from app.schemas.sessions import SessionCreate, SessionRead, SessionUpdate
from app.schemas.sources import SourceCreate, SourceRead
from app.services.session_lifecycle import InvalidSessionTransition
from app.services.session_service import (
    SessionSortKey,
    SessionStatusFilter,
    add_source_to_session,
    create_session,
    delete_session,
    get_session,
    get_session_source_ids,
    get_session_sources,
    get_user_sessions,
    remove_source_from_session,
    update_session,
)
from app.services.source_service import create_uploaded_source

router = APIRouter()
SESSION_NOT_FOUND = "Session not found"


@router.get("/", response_model=list[SessionRead], dependencies=[Depends(rate_limit_sessions_read)])
async def read_sessions(
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
    skip: PageSkip = 0,
    limit: PageLimit = 20,
    session_status: SessionStatusFilter | None = Query(
        None,
        alias="status",
        description="Filter by status: 'active' (non-archived), 'archived', or 'all'",
    ),
    sort: SessionSortKey = Query(
        "last_activity",
        description="Sort order: 'last_activity', 'newest', 'most_sources', or 'title'",
    ),
    pinned: bool | None = Query(
        None,
        description="Filter by pinned state: true for pinned only, false for unpinned only",
    ),
):
    """One page of the current user's research sessions, filtered and sorted on the server."""
    return await get_user_sessions(
        db,
        current_user.id,
        skip=skip,
        limit=limit,
        status=session_status,
        sort=sort,
        pinned=pinned,
    )


@router.post(
    "/",
    response_model=SessionRead,
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(rate_limit_sessions_create)],
    responses={404: {"description": "Source not found"}},
)
async def create_new_session(
    *,
    db: AsyncSession = Depends(get_db),
    session_in: SessionCreate,
    current_user: User = Depends(get_current_user),
):
    """Create a new research session."""
    session = await create_session(db=db, session_in=session_in, user_id=current_user.id)
    if session is None:
        # Same answer for "doesn't exist" and "someone else's", so ids can't be probed
        raise HTTPException(status_code=404, detail="Source not found")
    return session


@router.get(
    "/{session_id}",
    response_model=SessionRead,
    dependencies=[Depends(rate_limit_sessions_read)],
    responses={404: {"description": SESSION_NOT_FOUND}},
)
async def read_session(
    *,
    db: AsyncSession = Depends(get_db),
    session_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
):
    """Get a specific session by id."""
    session = await get_session(db, session_id=session_id, user_id=current_user.id)
    if not session:
        raise HTTPException(status_code=404, detail=SESSION_NOT_FOUND)
    return session


@router.patch(
    "/{session_id}",
    response_model=SessionRead,
    dependencies=[Depends(rate_limit_sessions_update)],
    responses={404: {"description": SESSION_NOT_FOUND}},
)
async def update_session_endpoint(
    *,
    db: AsyncSession = Depends(get_db),
    session_id: uuid.UUID,
    session_in: SessionUpdate,
    current_user: User = Depends(get_current_user),
):
    """Update a specific session title, status, summary, or pinned state."""
    try:
        session = await update_session(
            db, session_id=session_id, session_in=session_in, user_id=current_user.id
        )
    except InvalidSessionTransition as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if not session:
        raise HTTPException(status_code=404, detail=SESSION_NOT_FOUND)
    return session


@router.delete(
    "/{session_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    dependencies=[Depends(rate_limit_sessions_delete)],
    responses={404: {"description": SESSION_NOT_FOUND}},
)
async def delete_session_endpoint(
    *,
    db: AsyncSession = Depends(get_db),
    session_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
):
    """Delete a specific research session."""
    success = await delete_session(db, session_id=session_id, user_id=current_user.id)
    if not success:
        raise HTTPException(status_code=404, detail=SESSION_NOT_FOUND)
    return None


@router.get(
    "/{session_id}/sources",
    response_model=list[SourceRead],
    dependencies=[Depends(rate_limit_sources_read)],
    responses={404: {"description": SESSION_NOT_FOUND}},
)
async def read_session_sources_endpoint(
    *,
    db: AsyncSession = Depends(get_db),
    session_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
    skip: PageSkip = 0,
    limit: PageLimit = 20,
):
    """One page of the sources attached to a session, most recently added first."""
    sources = await get_session_sources(
        db, session_id=session_id, user_id=current_user.id, skip=skip, limit=limit
    )
    if sources is None:
        raise HTTPException(status_code=404, detail=SESSION_NOT_FOUND)
    return sources


@router.get(
    "/{session_id}/source-ids",
    response_model=list[uuid.UUID],
    dependencies=[Depends(rate_limit_sources_read)],
    responses={404: {"description": SESSION_NOT_FOUND}},
)
async def read_session_source_ids_endpoint(
    *,
    db: AsyncSession = Depends(get_db),
    session_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
):
    """Every source id in a session, without the sources, for scoping the map and counting."""
    ids = await get_session_source_ids(db, session_id=session_id, user_id=current_user.id)
    if ids is None:
        raise HTTPException(status_code=404, detail=SESSION_NOT_FOUND)
    return ids


@router.post(
    "/{session_id}/sources",
    response_model=SourceRead,
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(rate_limit_sources_ingest)],
    responses={404: {"description": SESSION_NOT_FOUND}},
)
async def attach_source_to_session_endpoint(
    *,
    db: AsyncSession = Depends(get_db),
    session_id: uuid.UUID,
    source_in: SourceCreate,
    current_user: User = Depends(get_current_user),
):
    """Attach a source to a session, creating/ingesting it if needed."""
    from app.services.source_service import create_source

    if not await get_session(db, session_id=session_id, user_id=current_user.id):
        raise HTTPException(status_code=404, detail=SESSION_NOT_FOUND)

    src = await create_source(db=db, source_in=source_in, user_id=current_user.id)
    if src.status != SourceStatus.failed:
        await add_source_to_session(
            db, session_id=session_id, source_id=src.id, user_id=current_user.id
        )
    return src


@router.post(
    "/{session_id}/sources/upload",
    response_model=SourceRead,
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(rate_limit_sources_ingest)],
    responses={404: {"description": SESSION_NOT_FOUND}},
)
async def upload_source_to_session_endpoint(
    *,
    db: AsyncSession = Depends(get_db),
    session_id: uuid.UUID,
    file: UploadFile = File(..., description="PDF, Word (.docx), text or Markdown file"),
    title: str | None = Form(None),
    current_user: User = Depends(get_current_user),
):
    """Create a source from an uploaded file, ingest it, and attach it to the session."""
    # Checked first, so a large file isn't parsed and embedded for a session that doesn't exist
    if not await get_session(db, session_id=session_id, user_id=current_user.id):
        raise HTTPException(status_code=404, detail=SESSION_NOT_FOUND)

    src = await create_uploaded_source(
        db,
        data=await read_upload(file),
        filename=file.filename or "upload",
        content_type=file.content_type or "",
        title=title,
        user_id=current_user.id,
    )
    if src.status != SourceStatus.failed:
        await add_source_to_session(
            db, session_id=session_id, source_id=src.id, user_id=current_user.id
        )
    return src


@router.put(
    "/{session_id}/sources/{source_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    dependencies=[Depends(rate_limit_sessions_update)],
    responses={404: {"description": "Session or source not found"}},
)
async def attach_existing_source_endpoint(
    *,
    db: AsyncSession = Depends(get_db),
    session_id: uuid.UUID,
    source_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
):
    """Add a source already in the user's library to a session. Idempotent; 404 unless both are the user's."""
    success = await add_source_to_session(
        db, session_id=session_id, source_id=source_id, user_id=current_user.id
    )
    if not success:
        raise HTTPException(status_code=404, detail="Session or source not found")
    return None


@router.delete(
    "/{session_id}/sources/{source_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    dependencies=[Depends(rate_limit_sources_delete)],
    responses={404: {"description": "Session or source link not found"}},
)
async def detach_source_from_session_endpoint(
    *,
    db: AsyncSession = Depends(get_db),
    session_id: uuid.UUID,
    source_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
):
    """Detach a source from a session."""
    success = await remove_source_from_session(
        db, session_id=session_id, source_id=source_id, user_id=current_user.id
    )
    if not success:
        raise HTTPException(status_code=404, detail="Session or source link not found")
    return None
