"""Universal search API router."""

from typing import Annotated

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user, get_db
from app.core.rate_limit import rate_limit_search
from app.db.models.user import User
from app.schemas.search import SearchResults
from app.services.search_service import search_everything

router = APIRouter()


@router.get("", response_model=SearchResults, dependencies=[Depends(rate_limit_search)])
async def search(
    q: Annotated[str, Query(min_length=1, max_length=200)],
    db: Annotated[AsyncSession, Depends(get_db)],
    current_user: Annotated[User, Depends(get_current_user)],
    limit: Annotated[int, Query(ge=1, le=20)] = 5,
):
    """The current user's sessions, sources, concepts and relations matching `q`, up to `limit` of each."""
    return await search_everything(db, current_user.id, q, limit)
