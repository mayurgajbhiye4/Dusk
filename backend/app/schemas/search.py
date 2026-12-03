"""Universal search schemas."""

from pydantic import BaseModel

from app.schemas.sessions import SessionRead
from app.schemas.sources import SourceRead


class EntityHit(BaseModel):
    """A concept, person, technology, ... on the user's knowledge map."""

    id: str
    label: str
    type: str
    description: str | None = None
    # The user's documents that mention it, so the client can open it on the map
    source_ids: list[str] = []


class EntityRef(BaseModel):
    id: str
    label: str
    type: str


class RelationHit(BaseModel):
    """A typed relation between two of the user's entities, read as 'from RELATIONSHIP to'."""

    relationship: str
    description: str | None = None
    source: EntityRef
    target: EntityRef
    source_ids: list[str] = []


class SearchResults(BaseModel):
    query: str
    sessions: list[SessionRead] = []
    sources: list[SourceRead] = []
    entities: list[EntityHit] = []
    relations: list[RelationHit] = []
    # False when the knowledge graph couldn't be searched (Neo4j down), so empty concepts aren't read as "none"
    graph_available: bool = True
