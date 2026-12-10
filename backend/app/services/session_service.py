"""Session service."""

import re
import uuid
from datetime import UTC, datetime
from typing import Literal

from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.research_session import ResearchSession, SessionMode, SessionStatus
from app.schemas.sessions import SessionCreate, SessionUpdate
from app.services.session_lifecycle import transition_session

SessionStatusFilter = Literal["all", "active", "archived"]
SessionSortKey = Literal["last_activity", "newest", "most_sources", "title"]


def _source_count():
    """How many usable (non-failed) sources a session holds, counted in SQL so no source rows are loaded."""
    from app.db.models.session_source import SessionSource
    from app.db.models.source import Source, SourceStatus

    return (
        select(func.count())
        .select_from(SessionSource)
        .join(Source, Source.id == SessionSource.source_id)
        .where(
            SessionSource.session_id == ResearchSession.id,
            Source.status != SourceStatus.failed,
        )
        .correlate(ResearchSession)
        .scalar_subquery()
        .label("source_count")
    )


def _with_count(row) -> ResearchSession:
    session, count = row
    session.source_count = count or 0
    return session


async def get_user_sessions(
    db: AsyncSession,
    user_id: uuid.UUID,
    skip: int = 0,
    limit: int = 20,
    status: SessionStatusFilter | None = None,
    sort: SessionSortKey = "last_activity",
    pinned: bool | None = None,
) -> list[ResearchSession]:
    """One page of the user's sessions, filtered and stably ordered, each with its source count."""
    source_count = _source_count()
    stmt = select(ResearchSession, source_count).where(ResearchSession.user_id == user_id)

    if status == "active":
        stmt = stmt.where(ResearchSession.status != SessionStatus.archived)
    elif status == "archived":
        stmt = stmt.where(ResearchSession.status == SessionStatus.archived)

    if pinned is not None:
        stmt = stmt.where(ResearchSession.is_pinned.is_(pinned))

    if sort == "newest":
        order_by = (ResearchSession.created_at.desc(), ResearchSession.id.desc())
    elif sort == "most_sources":
        order_by = (
            source_count.desc(),
            ResearchSession.last_activity_at.desc(),
            ResearchSession.id.desc(),
        )
    elif sort == "title":
        order_by = (func.lower(ResearchSession.title).asc(), ResearchSession.id.asc())
    else:
        order_by = (
            ResearchSession.last_activity_at.desc(),
            ResearchSession.created_at.desc(),
            ResearchSession.id.desc(),
        )

    stmt = stmt.order_by(*order_by).offset(skip).limit(limit)
    result = await db.execute(stmt)
    return [_with_count(row) for row in result.all()]


async def get_session(
    db: AsyncSession, session_id: uuid.UUID, user_id: uuid.UUID
) -> ResearchSession | None:
    stmt = select(ResearchSession, _source_count()).where(
        ResearchSession.id == session_id, ResearchSession.user_id == user_id
    )
    row = (await db.execute(stmt)).first()
    return _with_count(row) if row else None


async def create_session(
    db: AsyncSession, session_in: SessionCreate, user_id: uuid.UUID
) -> ResearchSession | None:
    """Create a session with its starting sources. None if any source isn't the user's.

    Ownership is checked before anything is written, so a rejected request leaves no session behind.
    """
    from app.db.models.session_source import SessionSource
    from app.db.models.source import Source

    source_ids = list(dict.fromkeys(session_in.source_ids or []))
    if source_ids:
        owned = (
            await db.execute(
                select(func.count())
                .select_from(Source)
                .where(Source.id.in_(source_ids), Source.user_id == user_id)
            )
        ).scalar_one()
        if owned != len(source_ids):
            return None

    title = session_in.title or "New Session"
    if source_ids and is_default_session_title(title):
        first_source = (
            await db.execute(
                select(Source).where(Source.id == source_ids[0], Source.user_id == user_id)
            )
        ).scalar_one_or_none()
        if isinstance(first_source, Source):
            derived = derive_session_title_from_source(first_source)
            if derived:
                title = derived

    session = ResearchSession(
        user_id=user_id,
        title=title,
        mode=SessionMode.research,
        source_policy=session_in.source_policy,
        last_activity_at=datetime.now(UTC),
    )
    db.add(session)
    await db.flush()
    for sid in source_ids:
        db.add(SessionSource(session_id=session.id, source_id=sid))
    await db.commit()
    await db.refresh(session)

    session.source_count = len(source_ids)
    return session


async def update_session(
    db: AsyncSession, session_id: uuid.UUID, session_in: SessionUpdate, user_id: uuid.UUID
) -> ResearchSession | None:
    session = await get_session(db, session_id=session_id, user_id=user_id)
    if not session:
        return None
    if session_in.status is not None:
        transition_session(session, session_in.status)
    if session_in.title is not None:
        session.title = session_in.title
    if session_in.session_summary is not None:
        session.session_summary = session_in.session_summary
    if session_in.source_policy is not None:
        session.source_policy = session_in.source_policy
    if session_in.is_pinned is not None:
        session.is_pinned = session_in.is_pinned
    if any(
        v is not None
        for v in (
            session_in.title,
            session_in.session_summary,
            session_in.status,
            session_in.source_policy,
        )
    ):
        session.last_activity_at = datetime.now(UTC)
    count = session.source_count
    await db.commit()
    await db.refresh(session)
    session.source_count = count
    return session


async def touch_session(db: AsyncSession, session_id: uuid.UUID) -> None:
    """Bump last_activity_at so the session rises to the top of the history list.

    The caller commits.
    """
    await db.execute(
        update(ResearchSession)
        .where(ResearchSession.id == session_id)
        .values(last_activity_at=func.now())
    )


async def get_session_sources(
    db: AsyncSession, session_id: uuid.UUID, user_id: uuid.UUID, skip: int = 0, limit: int = 20
) -> list | None:
    """One page of the usable (non-failed) sources attached to a session, most recently added first. None if the session isn't the user's."""
    from app.db.models.session_source import SessionSource
    from app.db.models.source import Source, SourceStatus

    if not await _owns_session(db, session_id, user_id):
        return None
    stmt = (
        select(Source)
        .join(SessionSource, SessionSource.source_id == Source.id)
        .where(
            SessionSource.session_id == session_id,
            Source.status != SourceStatus.failed,
        )
        .order_by(SessionSource.added_at.desc(), Source.id.desc())
        .offset(skip)
        .limit(limit)
    )
    return list((await db.execute(stmt)).scalars().all())


async def get_session_source_ids(
    db: AsyncSession, session_id: uuid.UUID, user_id: uuid.UUID
) -> list[uuid.UUID] | None:
    """Every usable (non-failed) source id in a session: small, so the whole set comes in one go. None if the session isn't the user's."""
    from app.db.models.session_source import SessionSource
    from app.db.models.source import Source, SourceStatus

    if not await _owns_session(db, session_id, user_id):
        return None
    stmt = (
        select(SessionSource.source_id)
        .join(Source, Source.id == SessionSource.source_id)
        .where(
            SessionSource.session_id == session_id,
            Source.status != SourceStatus.failed,
        )
        .order_by(SessionSource.added_at.desc(), SessionSource.source_id.desc())
    )
    return list((await db.execute(stmt)).scalars().all())


async def _owns_session(db: AsyncSession, session_id: uuid.UUID, user_id: uuid.UUID) -> bool:
    stmt = select(ResearchSession.id).where(
        ResearchSession.id == session_id, ResearchSession.user_id == user_id
    )
    return (await db.execute(stmt)).scalar_one_or_none() is not None


async def add_source_to_session(
    db: AsyncSession, session_id: uuid.UUID, source_id: uuid.UUID, user_id: uuid.UUID
) -> bool:
    """Link one of the user's usable sources to one of their sessions; adding it twice is a no-op.

    False if either isn't the user's, or if the source failed extraction: a session may only hold usable sources its owner owns.
    Also sets the session title from the first ingested source when the session still has a default/placeholder title.
    """
    session = await get_session(db, session_id=session_id, user_id=user_id)
    if not session:
        return False
    from app.db.models.session_source import SessionSource
    from app.db.models.source import Source, SourceStatus

    source = (
        await db.execute(select(Source).where(Source.id == source_id, Source.user_id == user_id))
    ).scalar_one_or_none()
    if source is None:
        return False
    if getattr(source, "status", None) == SourceStatus.failed:
        return False

    stmt = select(SessionSource).where(
        SessionSource.session_id == session_id, SessionSource.source_id == source_id
    )
    res = await db.execute(stmt)
    if not res.scalars().first():
        db.add(SessionSource(session_id=session_id, source_id=source_id))
        if (
            getattr(session, "source_count", 0) == 0
            and is_default_session_title(getattr(session, "title", None))
            and isinstance(source, Source)
        ):
            derived = derive_session_title_from_source(source)
            if derived:
                session.title = derived
        await touch_session(db, session_id)
        await db.commit()
    return True


async def remove_source_from_session(
    db: AsyncSession, session_id: uuid.UUID, source_id: uuid.UUID, user_id: uuid.UUID
) -> bool:
    session = await get_session(db, session_id=session_id, user_id=user_id)
    if not session:
        return False
    from app.db.models.session_source import SessionSource

    stmt = select(SessionSource).where(
        SessionSource.session_id == session_id, SessionSource.source_id == source_id
    )
    res = await db.execute(stmt)
    ss = res.scalars().first()
    if ss:
        await db.delete(ss)
        await touch_session(db, session_id)
        await db.commit()
    return True


async def delete_session(db: AsyncSession, session_id: uuid.UUID, user_id: uuid.UUID) -> bool:
    session = await get_session(db, session_id=session_id, user_id=user_id)
    if not session:
        return False
    await db.delete(session)
    await db.commit()
    return True


def clean_fallback_title(prompt: str, source_titles: list[str] | None = None) -> str:
    """Fast algorithmic title cleaner if LLM is unavailable."""
    import re

    if source_titles and len(source_titles) > 0 and source_titles[0]:
        st = source_titles[0].strip()
        if len(st) <= 32:
            return (
                f"{st} Analysis"
                if not any(w in st.lower() for w in ["analysis", "summary", "guide"])
                else st
            )
        return st[:32].rsplit(" ", 1)[0]

    clean = prompt.strip()
    clean = re.sub(r"https?://\S+", "", clean).strip()

    patterns = [
        r"^(extract key insights,?\s*chapters,?\s*and fact-check arguments from this lecture video:?\s*)",
        r"^(synthesize methodology and empirical conclusions from the uploaded pdf paper\.?\s*)",
        r"^(analyze repository architecture and summarize technical design tradeoffs:?\s*)",
        r"^(index this documentation site and explain core api patterns:?\s*)",
        r"^(identify emerging breakthroughs and paradigm shifts in\s*)",
        r"^(synthesize consensus and conflicting findings across\s*)",
        r"^(summarize this video in \d+ lines?:?\s*)",
        r"^(summarize this in \d+ lines?:?\s*)",
        r"^(can you please explain to me\s*)",
        r"^(can you explain to me\s*)",
        r"^(can you explain\s*)",
        r"^(tell me more about\s*)",
        r"^(what is\s*)",
        r"^(how does\s*)",
        r"^(explain\s*)",
    ]
    for p in patterns:
        clean = re.sub(p, "", clean, flags=re.IGNORECASE).strip()

    if not clean:
        return "Research Discussion"

    if len(clean) > 36:
        truncated = clean[:36].rsplit(" ", 1)[0]
        clean = truncated if truncated else clean[:36]

    clean = clean.strip(" :,-.?!")
    words = clean.split()
    capitalized = " ".join(
        [
            w.capitalize()
            if w.lower()
            not in ("a", "an", "the", "and", "or", "in", "on", "of", "to", "for", "with", "vs")
            or i == 0
            else w.lower()
            for i, w in enumerate(words)
        ]
    )
    return capitalized or "Research Session"


_MAX_SESSION_TITLE_LEN = 48
_PLACEHOLDER_TITLES = frozenset(
    {
        "new session",
        "research session",
        "untitled session",
        "untitled source",
        "untitled",
        "youtube video",
        "document",
        "index",
        "home",
    }
)
_URL_RE = re.compile(r"^(?:https?://|www\.)", re.IGNORECASE)
_PLACEHOLDER_SOURCE_TITLE_RE = re.compile(
    r"^(?:youtube(?::\s*video|\s+video)?\s*\([^)]+\)|youtube:\s*[0-9A-Za-z_-]{11}|arxiv:\s*\S+|\d{4}\.\d{4,5}(?:v\d+)?)$",
    re.IGNORECASE,
)
_FILE_EXT_RE = re.compile(r"\.(?:pdf|docx?|txt|md|markdown|html?)$", re.IGNORECASE)
_WORD_PREFIX_RE = re.compile(r"^microsoft\s+word\s*[-–—:]\s*", re.IGNORECASE)
_ARXIV_BRACKET_PREFIX_RE = re.compile(r"^\[\d{4}\.\d{4,5}(?:v\d+)?\]\s*", re.IGNORECASE)
_GENERIC_FILENAME_RE = re.compile(
    r"^(?:doc(?:ument)?|file|download|upload|paper|report|scan|img|screenshot|untitled)[\s_-]*\d*$",
    re.IGNORECASE,
)
_SITE_SUFFIX_SEPS = (" | ", " — ", " – ", " · ", " - YouTube")
_CONTENT_NOISE_RE = re.compile(
    r"^(?:https?://|www\.|arxiv:|doi:|issn:|isbn:|page\s+\d+|\d+[\d\s./-]*$|[\w.+-]+@[\w.-]+)",
    re.IGNORECASE,
)


def _truncate_session_title(text: str, max_len: int = _MAX_SESSION_TITLE_LEN) -> str:
    cleaned = " ".join(text.split()).strip(" :,-|.;/")
    if len(cleaned) > max_len:
        cut = cleaned[:max_len]
        last_space = cut.rfind(" ")
        cleaned = cut[:last_space] if last_space >= 16 else cut
        cleaned = cleaned.strip(" :,-|.;/")
    return cleaned


def _clean_source_title_candidate(raw: str | None) -> str | None:
    if not raw:
        return None
    text = " ".join(raw.replace("\x00", " ").split()).strip()
    if not text:
        return None

    text = _WORD_PREFIX_RE.sub("", text).strip()
    text = _ARXIV_BRACKET_PREFIX_RE.sub("", text).strip()
    if _URL_RE.match(text):
        return None

    # Strip trailing file extension if present (e.g. "attention_paper.pdf" -> "attention_paper")
    had_ext = bool(_FILE_EXT_RE.search(text))
    if had_ext:
        text = _FILE_EXT_RE.sub("", text).strip()

    if (
        not text
        or text.lower() in _PLACEHOLDER_TITLES
        or _PLACEHOLDER_SOURCE_TITLE_RE.match(text)
        or _GENERIC_FILENAME_RE.match(text)
    ):
        return None

    # Strip common web page site suffixes (e.g. "Article Title | Blog Name") when left side is substantial
    for sep in _SITE_SUFFIX_SEPS:
        if sep in text:
            left = text.split(sep, 1)[0].strip()
            if len(left) >= 10:
                text = left
                break

    # Turn raw filename slugs ("quarterly_research-notes") into readable words
    if had_ext and " " not in text and ("_" in text or "-" in text):
        words = [w for w in re.split(r"[_-]+", text) if w]
        text = " ".join(w if (w.isupper() and len(w) > 1) else w.capitalize() for w in words)

    result = _truncate_session_title(text)
    if not result or len(result) < 3 or result.lower() in _PLACEHOLDER_TITLES:
        return None
    return result


def _extract_title_from_content(content_text: str | None) -> str | None:
    if not content_text:
        return None
    lines = [ln.strip() for ln in content_text.splitlines() if ln.strip()]
    fallback_long: str | None = None
    for raw_line in lines[:15]:
        # Strip leading markdown heading markers and bullets
        line = re.sub(r"^(?:#+\s*|[-*•]\s*)", "", raw_line).strip()
        line = " ".join(line.split())
        if len(line) < 4 or _CONTENT_NOISE_RE.match(line):
            continue
        if len(line) <= 120:
            candidate = _truncate_session_title(line)
            if candidate and len(candidate) >= 4 and candidate.lower() not in _PLACEHOLDER_TITLES:
                return candidate
        elif fallback_long is None:
            # First sentence/clause of an opening paragraph as last resort
            first_clause = re.split(r"[.!?](?:\s|$)", line, maxsplit=1)[0].strip()
            candidate = _truncate_session_title(first_clause or line)
            if candidate and len(candidate) >= 4:
                fallback_long = candidate
    return fallback_long


def derive_session_title_from_source(source) -> str | None:
    """Extract a concise, valid session title from an ingested source's metadata title or opening text."""
    from_title = _clean_source_title_candidate(getattr(source, "title", None))
    if from_title:
        return from_title
    from_content = _extract_title_from_content(getattr(source, "content_text", None))
    if from_content:
        return from_content
    return None


def is_default_session_title(title: str | None, user_query: str = "") -> bool:
    """True when the session still has a placeholder or truncated title that should be replaced."""
    if not title or not isinstance(title, str):
        return True
    stripped = title.strip()
    if not stripped or stripped.lower() in _PLACEHOLDER_TITLES:
        return True
    if _URL_RE.match(stripped) or _PLACEHOLDER_SOURCE_TITLE_RE.match(stripped):
        return True
    if user_query and len(title) == min(len(user_query), 45) and user_query.startswith(title):
        return True
    if len(title) > 45 or title.endswith("..."):
        return True
    return title.lower().startswith(
        ("summarize this", "extract key insights", "synthesize methodology")
    )


async def session_needs_title(
    db: AsyncSession, session_id: uuid.UUID, user_query: str = ""
) -> bool:
    """Check whether this session still needs a generated title (no LLM call)."""
    stmt = select(ResearchSession.title).where(ResearchSession.id == session_id)
    res = await db.execute(stmt)
    row = res.first()
    if row is None:
        return False
    return is_default_session_title(row[0], user_query)


async def update_session_title(
    db: AsyncSession,
    session_id: uuid.UUID,
    user_query: str,
    generated_title: str | None = None,
    source_titles: list[str] | None = None,
) -> str | None:
    """Persist an inline-generated title (or heuristic fallback) without a separate LLM call."""
    stmt = select(ResearchSession).where(ResearchSession.id == session_id)
    res = await db.execute(stmt)
    session = res.scalars().first()
    if not session:
        return None

    if not is_default_session_title(session.title, user_query):
        return session.title

    title = (generated_title or "").strip().strip('"').strip("'")
    if title:
        if len(title) > 42:
            title = title[:42].rsplit(" ", 1)[0].strip()
    else:
        title = clean_fallback_title(user_query, source_titles)

    if title:
        session.title = title
        await db.commit()
        await db.refresh(session)
    return session.title
