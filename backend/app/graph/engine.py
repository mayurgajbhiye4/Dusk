import re
import time
from difflib import SequenceMatcher
from typing import Any, NamedTuple

from dotenv import load_dotenv
from langchain_core.prompts import PromptTemplate
from langchain_google_genai import ChatGoogleGenerativeAI
from neo4j import GraphDatabase, NotificationDisabledClassification
from pydantic import BaseModel

from app.core.config import settings
from app.core.rate_limit import enforce_pipeline_rate_limit
from app.retrieval.graph_facts import format_graph_facts, relations_from_entities
from app.retrieval.keywords import extract_query_keywords

load_dotenv()


class Node(BaseModel):
    id: str
    label: str
    type: str
    description: str = ""


class Edge(BaseModel):
    source: str
    target: str
    relationship: str
    description: str = ""


class GraphExtractionResult(BaseModel):
    nodes: list[Node]
    edges: list[Edge]


# Relationships the app itself writes (source → entity, source → user, user memory). Extracted
# entity-to-entity relations may not use these names, and "semantic" queries exclude them.
MEMORY_RELATIONSHIPS = ["LIKES", "DISLIKES", "EXPLORED", "CURIOUS_ABOUT"]
STRUCTURAL_RELATIONSHIPS = ["MENTIONS", "EXTRACTED_FROM", *MEMORY_RELATIONSHIPS]

# The only entity-to-entity relations stored and shown, each read as "source RELATIONSHIP target".
RESEARCH_RELATIONSHIPS: dict[str, str] = {
    # Evidence & argument
    "SUPPORTS": "source evidence or finding backs the target claim or hypothesis",
    "CONTRADICTS": "source conflicts with or refutes the target claim or finding",
    "EXTENDS": "source builds on the target prior work, idea or method",
    # Causal & dependency
    "CAUSES": "source brings about or leads to the target effect",
    "CORRELATES_WITH": "source is associated with the target, causation not shown",
    "ENABLES": "source makes the target possible",
    "DEPENDS_ON": "source requires the target in order to work",
    # Methods & evaluation
    "USES": "source method or system employs the target technique, tool or dataset",
    "EVALUATED_ON": "source is tested on the target dataset or benchmark",
    "MEASURED_BY": "source quantity or outcome is assessed with the target metric",
    "OUTPERFORMS": "source does better than the target baseline or alternative",
    "CONTRASTS_WITH": "source is a competing or opposing approach to the target, no winner stated",
    "APPLIED_TO": "source is used for the target problem, task or domain",
    "LIMITED_BY": "source has the target weakness, constraint or open problem",
    # Taxonomy
    "IS_A": "source is a type or instance of the target",
    "PART_OF": "source is a component of the target",
    # Provenance
    "PROPOSED_BY": "source idea or method was introduced by the target person or organization",
}
RESEARCH_TYPES = list(RESEARCH_RELATIONSHIPS)

# Close synonyms the model may still produce, folded into the research set
RELATION_ALIASES = {
    "IMPROVES": "OUTPERFORMS",
    "IMPROVES_ON": "OUTPERFORMS",
    "BUILDS_ON": "EXTENDS",
    "CREATED_BY": "PROPOSED_BY",
    "INTRODUCED_BY": "PROPOSED_BY",
    "DEVELOPED_BY": "PROPOSED_BY",
    "EXAMPLE_OF": "IS_A",
    "TYPE_OF": "IS_A",
    "INSTANCE_OF": "IS_A",
    "REQUIRES": "DEPENDS_ON",
    "REFUTES": "CONTRADICTS",
    "TESTED_ON": "EVALUATED_ON",
    "LEADS_TO": "CAUSES",
}


def _research_rel_type(value: str) -> str | None:
    """The research relationship a model-given name stands for, or None if it is none of them. Only names from
    RESEARCH_RELATIONSHIPS come back, so the result is safe to interpolate into Cypher."""
    rel = re.sub(r"[^A-Z0-9]+", "_", (value or "").upper()).strip("_")
    rel = RELATION_ALIASES.get(rel, rel)
    return rel if rel in RESEARCH_RELATIONSHIPS else None


def _sanitize_label(value: str) -> str:
    """A node label that is safe to interpolate into Cypher. Keeps the original `capitalize()` casing
    so entities extracted before this existed still MERGE onto the same label."""
    label = re.sub(r"[^A-Za-z0-9]", "", (value or "").capitalize())[:40]
    if not label or not label[0].isalpha() or label in ("User", "Document"):
        return "Concept"
    return label


_LEADING_ARTICLE = re.compile(r"^(?:the|a|an)\s+")


def _entity_key(label: str) -> str:
    """What two names of the same entity have in common: lower case, punctuation as spaces, no leading article.
    'A Philosophy of Software Design' and 'philosophy-of-software design' share one key."""
    key = re.sub(r"[^a-z0-9]+", " ", (label or "").lower().replace("&", " and ")).strip()
    return _LEADING_ARTICLE.sub("", key)


def _same_word(a: str, b: str) -> bool:
    """Equal, a plural of the other, or a likely misspelling: both long, same first letter, no digits, nearly alike.
    Strict on purpose: 'encoder'/'decoder', 'GPT 3'/'GPT 4' and 'pre'/'post' stay apart."""
    if a == b:
        return True
    if min(len(a), len(b)) >= 3 and (a + "s" == b or b + "s" == a):
        return True
    if min(len(a), len(b)) < 5 or a[0] != b[0] or any(c.isdigit() for c in a + b):
        return False
    return SequenceMatcher(None, a, b).ratio() >= 0.85


def _same_entity(key_a: str, key_b: str) -> bool:
    """Whether two entity keys name the same thing, word by word ('john ousterhout' ~ 'john osterhout')."""
    if key_a == key_b:
        return True
    words_a, words_b = key_a.split(), key_b.split()
    return (
        bool(words_a)
        and len(words_a) == len(words_b)
        and all(_same_word(a, b) for a, b in zip(words_a, words_b, strict=True))
    )


class ResolvedNode(NamedTuple):
    id: str
    type_label: str
    existing: bool


def _resolve_nodes(
    nodes: list[Node], existing: list[dict[str, Any]], user_id: str, source_id: str | None = None
) -> dict[str, ResolvedNode]:
    """Maps each extracted node's id to the entity it is: one the user already has with the same name (or a near
    miss of it), one named earlier in this extraction, or a new one. New ids are scoped to the user, so two users'
    graphs never share a node. Nodes without a usable name are left out.

    Among several matches, the one the most of the user's other documents mention wins, then an exact name, then
    the lowest id. Counting only other documents means rebuilding each of two sources that hold near-duplicates
    lands both on the same node."""
    # (key, entity, how many documents other than this one mention it)
    known: list[tuple[str, ResolvedNode, int]] = [
        (
            _entity_key(e["label"]),
            ResolvedNode(e["id"], _sanitize_label(e.get("type") or ""), True),
            len(set(e.get("documents") or []) - {source_id}),
        )
        for e in existing
        if e.get("id") and e.get("label")
    ]
    resolved: dict[str, ResolvedNode] = {}
    for node in nodes:
        key = _entity_key(node.label or node.id)
        if not key:
            continue
        # Sort key: most other documents first, then an exact name, then the lowest id
        candidates = [(-reach, k != key, r.id, r) for k, r, reach in known if _same_entity(k, key)]
        if candidates:
            match = min(candidates)[3]
        else:
            match = ResolvedNode(f"{user_id}:{key}", _sanitize_label(node.type), False)
            known.append((key, match, 0))
        resolved[node.id] = match
    return resolved


def _short(text: str, limit: int = 240) -> str:
    text = " ".join((text or "").split())
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def _dedupe_nodes(raw_nodes: list[dict[str, Any]], seen: set[str]) -> list[dict[str, Any]]:
    unique: list[dict[str, Any]] = []
    for node in raw_nodes:
        node_id = node.get("id") if node else None
        if node_id and node_id not in seen:
            seen.add(node_id)
            unique.append(node)
    return unique


def _valid_edges(raw_edges: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [edge for edge in raw_edges if edge and edge.get("source") and edge.get("target")]


NEO4J_RETRY_SECONDS = 30
PIPELINE_GRAPH_DB_SCOPE = "pipeline:graph_db"
NEO4J_SCHEMA_CONSTRAINTS = (
    "CREATE CONSTRAINT user_id_unique IF NOT EXISTS FOR (u:User) REQUIRE u.id IS UNIQUE",
    "CREATE CONSTRAINT document_id_unique IF NOT EXISTS FOR (d:Document) REQUIRE d.id IS UNIQUE",
)


class Neo4jGraphEngine:
    def __init__(self):
        self.uri = settings.NEO4J_URI
        self.user = settings.NEO4J_USER
        self.password = settings.NEO4J_PASSWORD
        self._driver = None
        self._last_attempt = 0.0
        self._connect()

        self.llm = ChatGoogleGenerativeAI(**settings.aux_llm_kwargs)

    def _connect(self) -> None:
        self._last_attempt = time.monotonic()
        driver = None
        try:
            driver = GraphDatabase.driver(
                self.uri,
                auth=(self.user, self.password),
                notifications_disabled_classifications=[
                    NotificationDisabledClassification.UNRECOGNIZED
                ],
            )
            driver.verify_connectivity()
            self._driver = driver
            self._ensure_schema()
            print("Connected to Neo4j successfully.")
        except Exception as e:
            if driver is not None:
                driver.close()
            print(f"Failed to connect to Neo4j: {e}. Ensure Neo4j is running.")

    def _ensure_schema(self) -> None:
        """Create idempotent uniqueness constraints for core node lookups (User.id, Document.id).

        Registers core labels and the `id` property key on fresh databases and provides
        indexed lookups. Failures are logged and ignored so read-only or legacy instances
        still connect cleanly.
        """
        if not self._driver:
            return
        try:
            with self._driver.session() as session:
                for constraint in NEO4J_SCHEMA_CONSTRAINTS:
                    session.run(constraint).consume()
        except Exception as e:
            print(f"Warning: failed to ensure Neo4j schema constraints: {e}")

    @property
    def driver(self):
        """The Neo4j driver, or None while Neo4j is unreachable. If it was down when the app started, a new
        connection is tried at most every NEO4J_RETRY_SECONDS, so the graph comes back without a restart."""
        if self._driver is None and time.monotonic() - self._last_attempt >= NEO4J_RETRY_SECONDS:
            self._connect()
        return self._driver

    def close(self):
        if self._driver:
            self._driver.close()

    def _execute_write(self, query: str, parameters: dict[str, Any] = None):
        if not self.driver:
            return None
        with self.driver.session() as session:
            return session.execute_write(lambda tx: tx.run(query, parameters).data())

    def _execute_read(self, query: str, parameters: dict[str, Any] = None):
        if not self.driver:
            return []
        with self.driver.session() as session:
            return session.execute_read(lambda tx: tx.run(query, parameters).data())

    def ensure_user_node(self, user_id: str):
        """Creates the root User node for the Universal User Graph."""
        query = """
        MERGE (u:User {id: $user_id})
        ON CREATE SET u.label = 'User', u.created_at = timestamp()
        RETURN u
        """
        self._execute_write(query, {"user_id": user_id})

    def extract_graph_from_text(
        self, text: str, source_id: str, source_title: str, user_id: str
    ) -> None:
        """Uses LLM to extract entities/relationships and injects them into Neo4j."""
        result = self._extract(text, user_id)
        if result is not None:
            self._write_extraction(result, source_id, source_title, user_id)

    def _extract(self, text: str, user_id: str) -> GraphExtractionResult | None:
        """The model's entities and relations for a text, or None if extraction failed."""
        enforce_pipeline_rate_limit(
            scope="pipeline:llm",
            limit=settings.PIPELINE_LLM_RPM,
            window=60,
            identifier=user_id,
            description="Knowledge graph entity extraction LLM chain",
        )
        enforce_pipeline_rate_limit(
            scope=PIPELINE_GRAPH_DB_SCOPE,
            limit=settings.PIPELINE_GRAPH_RPM,
            window=60,
            identifier=user_id,
            description="Neo4j graph entity and relationship write",
        )

        prompt = PromptTemplate.from_template(
            "Extract the key entities and the relationships between them from the following text.\n"
            "Return JSON with 'nodes' (id, label, type, description) and 'edges' (source, target, relationship, description).\n"
            "Nodes: give each a clear type (e.g., Concept, Person, Technology, Organization) and a description: "
            "one plain sentence (max 20 words) saying what it is, as the text presents it.\n"
            "Edges: 'source' and 'target' are node ids. 'relationship' is read as 'source RELATIONSHIP target' and "
            "MUST be exactly one of these:\n{vocabulary}\n"
            "If none of them fits, leave the edge out. 'description' says in max 15 words how they are related in the text.\n"
            "Text: {text}\n"
        )

        chain = prompt | self.llm.with_structured_output(GraphExtractionResult)
        vocabulary = "\n".join(
            f"- {name}: {meaning}" for name, meaning in RESEARCH_RELATIONSHIPS.items()
        )

        try:
            # We process a chunk for MVP
            return chain.invoke({"text": text[:2500], "vocabulary": vocabulary})
        except Exception as e:
            print(f"Graph extraction failed: {e}")
            return None

    def _user_entities(self, user_id: str) -> list[dict[str, Any]]:
        """Every entity the user's documents mention, for matching new names against."""
        q = """
        MATCH (:User {id: $user_id})<-[:EXTRACTED_FROM]-(d:Document)-[:MENTIONS]->(n)
        WHERE NOT n:User AND NOT n:Document AND n.id IS NOT NULL AND n.label IS NOT NULL
        RETURN n.id AS id, n.label AS label, labels(n)[0] AS type, collect(DISTINCT d.id) AS documents
        """
        return self._execute_read(q, {"user_id": user_id}) or []

    def _write_extraction(
        self,
        result: GraphExtractionResult,
        source_id: str,
        source_title: str,
        user_id: str,
        resolved: dict[str, ResolvedNode] | None = None,
    ) -> None:
        """Writes an extraction result: the Document node, its MENTIONS edges and the typed relations. Each entity
        is matched to one the user already has by name first (see _resolve_nodes), so the same concept from another
        source, under another type or with a small misspelling, isn't added twice."""
        if resolved is None:
            resolved = _resolve_nodes(
                result.nodes, self._user_entities(user_id), user_id, source_id
            )

        # 1. Ensure User node
        self.ensure_user_node(user_id)

        # 2. Add Document Node connected to User
        doc_query = """
        MATCH (u:User {id: $user_id})
        MERGE (d:Document {id: $source_id})
        ON CREATE SET d.title = $source_title, d.type = 'source', d.created_at = timestamp()
        ON MATCH SET d.title = $source_title, d.updated_at = timestamp(), d.created_at = coalesce(d.created_at, timestamp())
        MERGE (d)-[r:EXTRACTED_FROM]->(u)
        SET r.timestamp = timestamp()
        """
        self._execute_write(
            doc_query, {"user_id": user_id, "source_id": source_id, "source_title": source_title}
        )

        # 3. Add Extracted Nodes and link to Document. The first non-empty description is kept. Two extracted
        # nodes that resolve to one entity are written once.
        written: set[str] = set()
        for node in result.nodes:
            entity = resolved.get(node.id)
            if entity is None or entity.id in written:
                continue
            written.add(entity.id)
            node_query = f"""
            MATCH (d:Document {{id: $source_id}})
            MERGE (n:{entity.type_label} {{id: $node_id}})
            ON CREATE SET n.label = $node_label, n.type = $node_type, n.created_at = timestamp()
            SET n.description = CASE WHEN coalesce(n.description, '') = '' THEN $description ELSE n.description END
            MERGE (d)-[m:MENTIONS]->(n)
            SET m.timestamp = timestamp()
            """
            self._execute_write(
                node_query,
                {
                    "source_id": source_id,
                    "node_id": entity.id,
                    "node_label": node.label,
                    "node_type": node.type,
                    "description": _short(node.description),
                },
            )

        # 4. Add research relationships between extracted nodes; anything outside the set is dropped. Both ends are
        # looked up among this document's mentions, so a relation never lands on a node outside it.
        for edge in result.edges:
            rel_type = _research_rel_type(edge.relationship)
            source, target = resolved.get(edge.source), resolved.get(edge.target)
            if not rel_type or source is None or target is None or source.id == target.id:
                continue
            edge_query = f"""
            MATCH (d:Document {{id: $source_id}})-[:MENTIONS]->(a {{id: $source}})
            MATCH (d)-[:MENTIONS]->(b {{id: $target}})
            MERGE (a)-[r:{rel_type}]->(b)
            SET r.timestamp = timestamp(), r.description = $description, r.source_id = $source_id
            """
            self._execute_write(
                edge_query,
                {
                    "source": source.id,
                    "target": target.id,
                    "description": _short(edge.description, 160),
                    "source_id": source_id,
                },
            )

    def reextract_source(self, text: str, source_id: str, source_title: str, user_id: str) -> None:
        """Rebuilds a source's part of the graph. Extracts first, so a failed extraction leaves the old graph as it
        was. Entities are matched against the user's graph as it stands, so the ones this source mentioned before
        keep their nodes. Then this document's mentions, the relations outside the research set among its entities
        and the research relations it wrote itself are dropped, and the new extraction written. Entities no
        document mentions any longer, such as a near-duplicate now folded into its twin, are deleted."""
        result = self._extract(text, user_id)
        if result is None:
            return
        resolved = _resolve_nodes(result.nodes, self._user_entities(user_id), user_id, source_id)

        relations_query = """
        MATCH (d:Document {id: $source_id})-[:MENTIONS]->(a)-[r]->(b)<-[:MENTIONS]-(d)
        WHERE NOT type(r) IN $structural
          AND (NOT type(r) IN $research OR r.source_id = $source_id)
        DELETE r
        """
        self._execute_write(
            relations_query,
            {
                "source_id": source_id,
                "structural": STRUCTURAL_RELATIONSHIPS,
                "research": RESEARCH_TYPES,
            },
        )
        mentions_query = """
        MATCH (d:Document {id: $source_id})-[m:MENTIONS]->(n)
        DELETE m
        RETURN collect(DISTINCT n.id) AS ids
        """
        rows = self._execute_write(mentions_query, {"source_id": source_id}) or []
        previous = rows[0]["ids"] if rows else []

        self._write_extraction(result, source_id, source_title, user_id, resolved)

        if previous:
            orphans_query = """
            MATCH (n) WHERE n.id IN $ids AND NOT n:User AND NOT n:Document
              AND NOT (n)<-[:MENTIONS]-(:Document)
            DETACH DELETE n
            """
            self._execute_write(orphans_query, {"ids": previous})

    def get_related_entities(self, user_id: str, limit: int = 5) -> list[dict[str, Any]]:
        """Find nodes connected to the user's graph that might be relevant."""
        enforce_pipeline_rate_limit(
            scope=PIPELINE_GRAPH_DB_SCOPE,
            limit=settings.PIPELINE_GRAPH_RPM,
            window=60,
            identifier=user_id,
            description="Neo4j related entities retrieval",
        )
        # MVP: Return the most connected concepts in the user's universal graph
        q = """
        MATCH (u:User {id: $user_id})<-[:EXTRACTED_FROM]-(d:Document)-[:MENTIONS]->(n)
        WHERE NOT n:User AND NOT n:Document
        WITH n, count(d) as degree
        ORDER BY degree DESC
        LIMIT $limit
        RETURN n.id AS id, n.label AS label, labels(n)[0] AS type, degree
        """
        results = self._execute_read(q, {"user_id": user_id, "limit": limit})
        return results

    def _fetch_user_memories(self, user_id: str) -> list[str]:
        mem_query = """
        MATCH (u:User {id: $user_id})-[r]->(t)
        WHERE type(r) IN ['LIKES', 'DISLIKES', 'EXPLORED', 'CURIOUS_ABOUT']
        RETURN type(r) AS rel, t.label AS label, labels(t)[0] AS type
        ORDER BY r.timestamp DESC
        LIMIT 8
        """
        memories: list[str] = []
        for m in self._execute_read(mem_query, {"user_id": user_id}) or []:
            label = m.get("label")
            if label:
                rel = (m.get("rel") or "EXPLORED").replace("_", " ").lower()
                memories.append(f"User {rel}: '{label}' ({m.get('type') or 'Concept'})")
        return memories

    def _fetch_matching_entities(
        self, user_id: str, keywords: list[str], limit: int
    ) -> list[dict[str, Any]]:
        entity_query = """
        MATCH (u:User {id: $user_id})<-[:EXTRACTED_FROM]-(d:Document)-[:MENTIONS]->(n)
        WHERE NOT n:User AND NOT n:Document AND n.label IS NOT NULL
          AND any(kw IN $keywords WHERE toLower(n.label) CONTAINS kw)
        WITH n, collect(DISTINCT {id: d.id, title: d.title})[..4] AS documents, count(DISTINCT d) AS doc_count
        ORDER BY doc_count DESC
        LIMIT $limit
        OPTIONAL MATCH (n)-[sr]-(m)
        WHERE type(sr) IN $research AND m.label IS NOT NULL
          AND (m)<-[:MENTIONS]-(:Document)-[:EXTRACTED_FROM]->(:User {id: $user_id})
        WITH n, documents, doc_count, collect(DISTINCT {
            label: m.label, type: labels(m)[0], relationship: type(sr),
            outgoing: startNode(sr) = n, description: sr.description
        })[..6] AS neighbors
        RETURN n.label AS label, labels(n)[0] AS type, documents, doc_count, neighbors
        ORDER BY doc_count DESC
        """
        rows = (
            self._execute_read(
                entity_query,
                {
                    "user_id": user_id,
                    "keywords": keywords,
                    "limit": limit,
                    "research": RESEARCH_TYPES,
                },
            )
            or []
        )
        return [
            {
                "label": row.get("label"),
                "type": row.get("type") or "Concept",
                "documents": [d for d in (row.get("documents") or []) if d and d.get("id")],
                "neighbors": [nb for nb in (row.get("neighbors") or []) if nb and nb.get("label")],
            }
            for row in rows
        ]

    def get_graph_evidence(self, query: str, user_id: str, limit: int = 8) -> dict[str, Any]:
        """
        Question-targeted knowledge graph evidence, scoped to the user's own documents.

        Returns:
            entities: matched entities with the documents that mention them and their
                related neighbours (each also from the user's graph).
            memories: the user's recent explorations / interests (personalisation, not evidence).
        """
        evidence: dict[str, Any] = {"entities": [], "memories": []}
        if not self.driver or not user_id:
            return evidence

        enforce_pipeline_rate_limit(
            scope=PIPELINE_GRAPH_DB_SCOPE,
            limit=settings.PIPELINE_GRAPH_RPM,
            window=60,
            identifier=user_id,
            description="Neo4j query context graph retrieval",
        )

        try:
            evidence["memories"] = self._fetch_user_memories(user_id)
            keywords = extract_query_keywords(query)
            if not keywords:
                return evidence

            evidence["entities"] = self._fetch_matching_entities(user_id, keywords, limit)
            evidence["relations"] = relations_from_entities(
                evidence["entities"], definitions=RESEARCH_RELATIONSHIPS
            )
        except Exception as e:
            print(f"Error extracting graph evidence: {e}")

        return evidence

    def get_query_context(self, query: str, user_id: str) -> str:
        """Graph facts and user memory for a query as prompt-ready text."""
        evidence = self.get_graph_evidence(query, user_id)
        sections = []
        if evidence["memories"]:
            sections.append(
                "User Mindmap & Past Explorations:\n"
                + "\n".join(f"- {m}" for m in evidence["memories"])
            )
        facts = format_graph_facts(evidence)
        if facts:
            sections.append("Knowledge Graph Entities & Semantic Relationships:\n" + facts)
        return "\n\n".join(sections)

    def get_related_sources_from_graph(
        self, query: str, user_id: str, limit: int = 4
    ) -> list[dict[str, Any]]:
        """User documents linked to the query through the graph: they mention a matching entity,
        an entity one relation hop away from one, or have a matching title."""
        if not self.driver or not user_id:
            return []
        keywords = extract_query_keywords(query)
        if not keywords:
            return []
        try:
            q = """
            MATCH (u:User {id: $user_id})<-[:EXTRACTED_FROM]-(d:Document)-[:MENTIONS]->(n)
            WHERE n.label IS NOT NULL
            OPTIONAL MATCH (n)-[sr]-(nb) WHERE type(sr) IN $research
            WITH d, n, collect(DISTINCT toLower(coalesce(nb.label, ''))) AS nb_labels
            WITH d, n,
                 any(kw IN $keywords WHERE toLower(n.label) CONTAINS kw) AS direct,
                 any(kw IN $keywords WHERE any(l IN nb_labels WHERE l CONTAINS kw)) AS via_neighbor,
                 any(kw IN $keywords WHERE toLower(coalesce(d.title, '')) CONTAINS kw) AS by_title
            WHERE direct OR via_neighbor OR by_title
            WITH d, collect(DISTINCT CASE WHEN direct OR via_neighbor THEN n.label END) AS matched,
                 sum(CASE WHEN direct THEN 2 WHEN via_neighbor THEN 1 ELSE 0 END) + max(CASE WHEN by_title THEN 2 ELSE 0 END) AS score
            RETURN d.id AS source_id, d.title AS source_title, matched[..5] AS matched_entities, score
            ORDER BY score DESC
            LIMIT $limit
            """
            results = (
                self._execute_read(
                    q,
                    {
                        "user_id": str(user_id),
                        "keywords": keywords,
                        "limit": limit,
                        "research": RESEARCH_TYPES,
                    },
                )
                or []
            )
            return [r for r in results if r.get("source_id")]
        except Exception as e:
            print(f"Error querying related sources from graph: {e}")
            return []

    def get_document_entities(
        self, source_ids: list[str], user_id: str, limit: int = 12
    ) -> list[dict[str, Any]]:
        """Entities mentioned in the given user documents, most central first (mentioned by the most
        of the user's documents). Used to suggest follow-up questions without an LLM call."""
        if not self.driver or not user_id or not source_ids:
            return []
        try:
            q = """
            MATCH (u:User {id: $user_id})<-[:EXTRACTED_FROM]-(d:Document)-[:MENTIONS]->(n)
            WHERE d.id IN $source_ids AND n.label IS NOT NULL AND NOT n:User AND NOT n:Document
            OPTIONAL MATCH (n)<-[:MENTIONS]-(other:Document)-[:EXTRACTED_FROM]->(u)
            WITH d, n, count(DISTINCT other) AS reach
            RETURN d.id AS source_id, d.title AS source_title, n.label AS label, labels(n)[0] AS type, reach
            ORDER BY reach DESC
            LIMIT $limit
            """
            return (
                self._execute_read(
                    q,
                    {
                        "user_id": str(user_id),
                        "source_ids": [str(s) for s in source_ids],
                        "limit": limit,
                    },
                )
                or []
            )
        except Exception as e:
            print(f"Error querying document entities: {e}")
            return []

    def search_graph(
        self, query: str, user_id: str, limit: int = 6
    ) -> dict[str, list[dict[str, Any]]]:
        """The user's concepts and relations matching a search, best first. A concept matches on its name or
        description; a relation on either end's name, its type ('depends on') or its description. Each comes with
        the user's documents that hold it, so the client can open it on the map."""
        found: dict[str, list[dict[str, Any]]] = {"entities": [], "relations": []}
        q = " ".join((query or "").lower().split())
        if not self.driver or not user_id or not q:
            return found
        entities_query = """
        MATCH (:User {id: $user_id})<-[:EXTRACTED_FROM]-(d:Document)-[:MENTIONS]->(n)
        WHERE NOT n:User AND NOT n:Document AND n.label IS NOT NULL
          AND (toLower(n.label) CONTAINS $q OR toLower(coalesce(n.description, '')) CONTAINS $q)
        WITH n, collect(DISTINCT d.id) AS source_ids
        WITH n, source_ids, toLower(n.label) AS name
        RETURN n.id AS id, n.label AS label, labels(n)[0] AS type, n.description AS description, source_ids
        ORDER BY CASE WHEN name = $q THEN 0 WHEN name STARTS WITH $q THEN 1
                      WHEN name CONTAINS $q THEN 2 ELSE 3 END,
                 size(source_ids) DESC, name
        LIMIT $limit
        """
        # Relations are written between two entities the same document mentions, so that document scopes them
        relations_query = """
        MATCH (:User {id: $user_id})<-[:EXTRACTED_FROM]-(d:Document)-[:MENTIONS]->(a)-[r]->(b)<-[:MENTIONS]-(d)
        WHERE type(r) IN $research AND a.label IS NOT NULL AND b.label IS NOT NULL
          AND (toLower(a.label) CONTAINS $q OR toLower(b.label) CONTAINS $q
               OR replace(toLower(type(r)), '_', ' ') CONTAINS $q
               OR toLower(coalesce(r.description, '')) CONTAINS $q)
        WITH a, r, b, collect(DISTINCT d.id) AS source_ids
        RETURN a.id AS from_id, a.label AS from_label, labels(a)[0] AS from_type,
               type(r) AS relationship, r.description AS description,
               b.id AS to_id, b.label AS to_label, labels(b)[0] AS to_type, source_ids
        ORDER BY CASE WHEN toLower(a.label) STARTS WITH $q OR toLower(b.label) STARTS WITH $q THEN 0
                      WHEN replace(toLower(type(r)), '_', ' ') CONTAINS $q THEN 1 ELSE 2 END,
                 size(source_ids) DESC, toLower(a.label)
        LIMIT $limit
        """
        params = {"user_id": str(user_id), "q": q, "limit": limit}
        try:
            found["entities"] = self._execute_read(entities_query, params) or []
            found["relations"] = (
                self._execute_read(relations_query, {**params, "research": RESEARCH_TYPES}) or []
            )
        except Exception as e:
            print(f"Error searching the graph: {e}")
        return found

    def get_full_user_graph(self, user_id: str, limit: int = 300) -> dict[str, Any]:
        """Return the full knowledge graph for a user: all nodes and edges for UI visualization."""
        # Get all nodes connected to the user
        nodes_query = """
        MATCH (u:User {id: $user_id})
        OPTIONAL MATCH (u)<-[:EXTRACTED_FROM]-(d:Document)-[:MENTIONS]->(n)
        WITH collect(DISTINCT {id: d.id, label: d.title, type: 'Document'}) +
             collect(DISTINCT {id: n.id, label: n.label, type: labels(n)[0], description: n.description}) AS all_nodes,
             u
        UNWIND all_nodes AS node
        WITH DISTINCT node, u
        WHERE node.id IS NOT NULL
        RETURN collect(node) AS nodes
        """

        # Source → entity, source → user, and typed relations between the user's own entities
        edges_query = """
        MATCH (u:User {id: $user_id})
        OPTIONAL MATCH (u)<-[:EXTRACTED_FROM]-(d:Document)-[:MENTIONS]->(n)
        WITH u, collect(DISTINCT {source: d.id, target: n.id, relationship: 'MENTIONS'}) AS mention_edges
        OPTIONAL MATCH (u)<-[:EXTRACTED_FROM]-(doc:Document)
        WITH u, mention_edges, collect(DISTINCT {source: doc.id, target: u.id, relationship: 'EXTRACTED_FROM'}) AS extracted_edges
        OPTIONAL MATCH (u)<-[:EXTRACTED_FROM]-(:Document)-[:MENTIONS]->(a)-[r]->(b)
        WHERE type(r) IN $research
          AND (b)<-[:MENTIONS]-(:Document)-[:EXTRACTED_FROM]->(u)
        WITH mention_edges, extracted_edges,
             collect(DISTINCT {source: a.id, target: b.id, relationship: type(r), description: r.description}) AS relation_edges
        WITH mention_edges + extracted_edges + relation_edges AS all_edges
        UNWIND all_edges AS edge
        WITH DISTINCT edge
        WHERE edge.source IS NOT NULL AND edge.target IS NOT NULL
        RETURN collect(edge) AS edges
        """

        # Also get user memory edges (LIKES, EXPLORED, etc.)
        memory_query = """
        MATCH (u:User {id: $user_id})-[r]->(t)
        WHERE type(r) IN $memory
        RETURN collect(DISTINCT {source: u.id, target: t.id, relationship: type(r)}) AS memory_edges,
               collect(DISTINCT {id: t.id, label: t.label, type: labels(t)[0], description: t.description}) AS memory_nodes
        """

        nodes_result = self._execute_read(nodes_query, {"user_id": user_id})
        edges_result = self._execute_read(
            edges_query, {"user_id": user_id, "research": RESEARCH_TYPES}
        )
        memory_result = self._execute_read(
            memory_query, {"user_id": user_id, "memory": MEMORY_RELATIONSHIPS}
        )

        all_nodes = []
        all_edges = []

        # Add user root node
        all_nodes.append({"id": user_id, "label": "You", "type": "User"})

        if nodes_result and nodes_result[0].get("nodes"):
            all_nodes.extend(nodes_result[0]["nodes"])

        if edges_result and edges_result[0].get("edges"):
            all_edges.extend(edges_result[0]["edges"])

        if memory_result:
            mr = memory_result[0]
            if mr.get("memory_nodes"):
                all_nodes.extend(mr["memory_nodes"])
            if mr.get("memory_edges"):
                all_edges.extend(mr["memory_edges"])

        # Deduplicate nodes by id
        seen_ids = set()
        unique_nodes = []
        for node in all_nodes:
            nid = node.get("id")
            if nid and nid not in seen_ids:
                seen_ids.add(nid)
                unique_nodes.append(node)

        return {"nodes": unique_nodes[:limit], "edges": all_edges}

    def _universal_graph_summary(self, user_id: str) -> dict[str, Any]:
        univ_q = """
        MATCH (u:User {id: $user_id})<-[:EXTRACTED_FROM]-(d:Document)
        OPTIONAL MATCH (d)-[:MENTIONS]->(n)
        WHERE NOT n:User AND NOT n:Document
        WITH u, collect(DISTINCT d) AS docs, collect(DISTINCT n) AS entities
        OPTIONAL MATCH (u)<-[:EXTRACTED_FROM]-(:Document)-[:MENTIONS]->(a)-[r]->(b)
        WHERE type(r) IN $research
          AND (b)<-[:MENTIONS]-(:Document)-[:EXTRACTED_FROM]->(u)
        WITH docs, entities, count(DISTINCT r) AS rel_count
        RETURN size(docs) + size(entities) AS node_count,
               rel_count,
               [x IN entities WHERE x.label IS NOT NULL | x.label][0..5] AS top_entities
        """
        univ_res = self._execute_read(univ_q, {"user_id": user_id, "research": RESEARCH_TYPES})
        row = univ_res[0] if univ_res else {}
        node_count = row.get("node_count")
        return {
            "id": "universal",
            "title": "Universal Knowledge Graph",
            "description": "Complete interconnected neural map across all research sources, entities, and concepts",
            "type": "universal",
            "node_count": node_count + 1 if node_count else 0,
            "edge_count": row.get("rel_count") or 0,
            "top_entities": [e for e in (row.get("top_entities") or []) if e],
        }

    def _memory_graph_summary(self, user_id: str) -> dict[str, Any]:
        mem_q = """
        MATCH (u:User {id: $user_id})-[r]->(t)
        WHERE type(r) IN ['LIKES', 'DISLIKES', 'EXPLORED', 'CURIOUS_ABOUT']
        RETURN count(DISTINCT t) AS node_count,
               count(r) AS edge_count,
               collect(DISTINCT t.label)[0..5] AS top_entities
        """
        mem_res = self._execute_read(mem_q, {"user_id": user_id})
        row = mem_res[0] if mem_res else {}
        node_count = row.get("node_count")
        return {
            "id": "memory",
            "title": "Personal Research Mindmap",
            "description": "Active interests, curiosity graph, and concepts you have explored",
            "type": "memory",
            "node_count": node_count + 1 if node_count else 1,
            "edge_count": row.get("edge_count") or 0,
            "top_entities": [e for e in (row.get("top_entities") or []) if e],
        }

    def _document_graph_summaries(self, user_id: str) -> list[dict[str, Any]]:
        doc_q = """
        MATCH (d:Document)-[:EXTRACTED_FROM]->(:User {id: $user_id})
        OPTIONAL MATCH (d)-[:MENTIONS]->(n)
        WITH d, collect(DISTINCT n) AS mentions
        UNWIND (CASE WHEN mentions = [] THEN [null] ELSE mentions END) AS a
        OPTIONAL MATCH (a)-[r]->(b)
        WHERE b IN mentions AND type(r) IN $research
        WITH d, mentions, count(DISTINCT r) AS rel_count
        RETURN d.id AS id,
               d.title AS title,
               d.type AS doc_type,
               CASE WHEN mentions = [] THEN 1 ELSE size(mentions) + 1 END AS node_count,
               CASE WHEN mentions = [] THEN 0 ELSE size(mentions) + rel_count END AS edge_count,
               [x IN mentions WHERE x.label IS NOT NULL | x.label][0..5] AS top_entities
        ORDER BY d.title ASC
        """
        doc_res = self._execute_read(doc_q, {"user_id": user_id, "research": RESEARCH_TYPES})
        return [
            {
                "id": r["id"],
                "source_id": r["id"],
                "title": r.get("title") or "Document Knowledge Graph",
                "description": f"Entities and relationships extracted from '{r.get('title') or 'source'}'",
                "type": "document",
                "node_count": r.get("node_count", 0),
                "edge_count": r.get("edge_count", 0),
                "top_entities": r.get("top_entities") or [],
            }
            for r in doc_res or []
            if r.get("id")
        ]

    def list_user_graphs(
        self, user_id: str, skip: int = 0, limit: int = 20
    ) -> list[dict[str, Any]]:
        """Lists all individual graphs available to the user for graph browsing."""
        graphs = [
            self._universal_graph_summary(user_id),
            self._memory_graph_summary(user_id),
            *self._document_graph_summaries(user_id),
        ]
        if limit is None:
            return graphs[skip:]
        return graphs[skip : skip + limit]

    def get_document_graph(self, document_id: str, user_id: str) -> dict[str, Any]:
        """Returns the knowledge subgraph for one of the user's documents (empty for anyone else's)."""
        query = """
        MATCH (d:Document {id: $doc_id})-[:EXTRACTED_FROM]->(:User {id: $user_id})
        OPTIONAL MATCH (d)-[:MENTIONS]->(n)
        WITH d, collect(DISTINCT n) AS mentions
        UNWIND (CASE WHEN mentions = [] THEN [null] ELSE mentions END) AS a
        OPTIONAL MATCH (a)-[r]->(b)
        WHERE b IN mentions AND type(r) IN $research
        RETURN d.id AS doc_id, d.title AS doc_title,
               [node IN mentions WHERE node.id IS NOT NULL | {id: node.id, label: node.label, type: labels(node)[0], description: node.description}] AS entity_nodes,
               [node IN mentions WHERE node.id IS NOT NULL | {source: d.id, target: node.id, relationship: 'MENTIONS'}] AS mention_edges,
               collect(DISTINCT {source: a.id, target: b.id, relationship: type(r), description: r.description}) AS rel_edges
        """
        results = self._execute_read(
            query, {"doc_id": document_id, "user_id": user_id, "research": RESEARCH_TYPES}
        )
        if not results:
            return {"nodes": [], "edges": []}

        row = results[0]
        doc_id = row.get("doc_id") or document_id
        doc_title = row.get("doc_title") or "Document"
        nodes = [{"id": doc_id, "label": doc_title, "type": "Document"}]
        nodes.extend(_dedupe_nodes(row.get("entity_nodes") or [], {doc_id}))
        edges = [
            *_valid_edges(row.get("mention_edges") or []),
            *_valid_edges(row.get("rel_edges") or []),
        ]

        return {"nodes": nodes, "edges": edges}

    def get_memory_graph(self, user_id: str) -> dict[str, Any]:
        """Returns the user's personal curiosity and memory subgraph."""
        query = """
        MATCH (u:User {id: $user_id})-[r]->(t)
        WHERE type(r) IN ['LIKES', 'DISLIKES', 'EXPLORED', 'CURIOUS_ABOUT']
        RETURN collect(DISTINCT {id: t.id, label: t.label, type: labels(t)[0]}) AS nodes,
               collect(DISTINCT {source: u.id, target: t.id, relationship: type(r)}) AS edges
        """
        results = self._execute_read(query, {"user_id": user_id})
        nodes = [{"id": user_id, "label": "You", "type": "User"}]
        edges = []

        if results:
            row = results[0]
            seen = {user_id}
            for n in row.get("nodes") or []:
                if n and n.get("id") and n["id"] not in seen:
                    seen.add(n["id"])
                    nodes.append(n)
            for e in row.get("edges") or []:
                if e and e.get("source") and e.get("target"):
                    edges.append(e)

        return {"nodes": nodes, "edges": edges}

    def get_graph_by_id(self, user_id: str, graph_id: str = "universal") -> dict[str, Any]:
        """Dispatches to the appropriate graph resolver based on graph_id."""
        if not graph_id or graph_id == "universal":
            return self.get_full_user_graph(user_id)
        elif graph_id == "memory":
            return self.get_memory_graph(user_id)
        else:
            return self.get_document_graph(graph_id, user_id)


graph_engine = Neo4jGraphEngine()
