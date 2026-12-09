"""
Unit tests for knowledge graph extraction writes.
Tests:
- Only research relationship types (or their aliases) are accepted; node labels are sanitized for Cypher
- Reserved (app-written) relationship names can't be produced by extraction
- _write_extraction stores descriptions and research relations, skipping self-loops and everything else
"""

from app.graph.engine import (
    Edge,
    GraphExtractionResult,
    Node,
    ResolvedNode,
    _entity_key,
    _research_rel_type,
    _resolve_nodes,
    _same_entity,
    _sanitize_label,
    _short,
    graph_engine,
)


# ---------------------------------------------------------------------------
# Sanitizers
# ---------------------------------------------------------------------------
def test_rel_type_normalises_to_research_set():
    assert _research_rel_type("uses") == "USES"
    assert _research_rel_type("is a") == "IS_A"
    assert _research_rel_type("  part-of ") == "PART_OF"


def test_rel_type_folds_aliases():
    assert _research_rel_type("improves") == "OUTPERFORMS"
    assert _research_rel_type("created by") == "PROPOSED_BY"
    assert _research_rel_type("EXAMPLE_OF") == "IS_A"


def test_rel_type_rejects_anything_outside_the_set():
    for value in ("", "!!!", "INTEGRATES_WITH", "RELATES_TO", "USES]->(x) DETACH DELETE x //"):
        assert _research_rel_type(value) is None
    for reserved in ("MENTIONS", "extracted from", "LIKES", "curious_about"):
        assert _research_rel_type(reserved) is None


def test_label_keeps_capitalize_casing():
    # Must match the casing used before sanitizing existed, or MERGE would duplicate entities
    assert _sanitize_label("Person") == "Person"
    assert _sanitize_label("machine learning") == "Machinelearning"
    assert _sanitize_label("Technology`) DETACH DELETE n //") == "Technologydetachdeleten"


def test_label_falls_back_to_concept():
    assert _sanitize_label("") == "Concept"
    assert _sanitize_label("42") == "Concept"
    assert _sanitize_label("document") == "Concept"
    assert _sanitize_label("user") == "Concept"


def test_short_collapses_whitespace_and_truncates():
    assert _short("  a \n b  ") == "a b"
    out = _short("word " * 100, 20)
    assert len(out) <= 20
    assert out.endswith("…")


# ---------------------------------------------------------------------------
# Writes
# ---------------------------------------------------------------------------
def test_write_extraction_stores_descriptions_and_typed_relations(monkeypatch):
    calls = []
    monkeypatch.setattr(graph_engine, "_execute_write", lambda q, p=None: calls.append((q, p)))
    monkeypatch.setattr(graph_engine, "_execute_read", lambda q, p=None: [])

    result = GraphExtractionResult(
        nodes=[
            Node(
                id="langchain",
                label="LangChain",
                type="Technology",
                description="A framework for LLM apps.",
            ),
            Node(
                id="gemini", label="Gemini", type="Technology", description="Google's LLM family."
            ),
        ],
        edges=[
            Edge(
                source="langchain",
                target="gemini",
                relationship="uses",
                description="Ships a Gemini chat model.",
            ),
            Edge(
                source="langchain",
                target="gemini",
                relationship="integrates with",
                description="Not a research relation.",
            ),
            Edge(source="gemini", target="gemini", relationship="IS_A", description="loop"),
            Edge(source="gemini", target="langchain", relationship="MENTIONS"),
        ],
    )
    graph_engine._write_extraction(result, "src-1", "Doc", "user-1")

    node_writes = [(q, p) for q, p in calls if p and "node_id" in p]
    assert [p["description"] for _, p in node_writes] == [
        "A framework for LLM apps.",
        "Google's LLM family.",
    ]
    assert all("n.description = CASE" in q for q, _ in node_writes)

    # Unknown type, self-loop and the reserved name are all dropped
    edge_writes = [(q, p) for q, p in calls if p and "target" in p]
    assert len(edge_writes) == 1
    assert "[r:USES]" in edge_writes[0][0]
    # Both ends are looked up among this document's mentions
    assert "(d:Document {id: $source_id})-[:MENTIONS]->(a" in edge_writes[0][0]
    assert edge_writes[0][1] == {
        "source": "user-1:langchain",
        "target": "user-1:gemini",
        "description": "Ships a Gemini chat model.",
        "source_id": "src-1",
    }


# ---------------------------------------------------------------------------
# One node per entity
# ---------------------------------------------------------------------------
def test_entity_key_ignores_case_punctuation_and_leading_article():
    assert _entity_key("A Philosophy of Software Design") == "philosophy of software design"
    assert _entity_key("philosophy-of-software  design") == "philosophy of software design"
    assert _entity_key("/setup-matt-pocock-skills") == "setup matt pocock skills"
    assert _entity_key("R&D") == "r and d"
    assert _entity_key("!!!") == ""


def test_near_duplicates_are_the_same_entity():
    same = [
        ("john ousterhout", "john osterhout"),  # misspelling
        ("transformer", "transformers"),  # plural
        ("llm", "llms"),
        ("vibe coding", "vibe coding"),
    ]
    for a, b in same:
        assert _same_entity(a, b), (a, b)


def test_distinct_entities_stay_apart():
    different = [
        ("encoder model", "decoder model"),  # different first letter
        ("gpt 3", "gpt 4"),  # digits
        ("llama 2", "llama 3"),
        ("pre training", "post training"),  # short words
        ("hard dependency skill", "soft dependency skills"),
        ("to spec skill", "to tickets skill"),
        ("claude", "clause"),
        ("vibe coding", "vibe coding movement"),  # different length
    ]
    for a, b in different:
        assert not _same_entity(a, b), (a, b)


def _node(id, label, type="Concept"):
    return Node(id=id, label=label, type=type)


def test_resolve_reuses_the_users_entity_whatever_the_models_id_or_type():
    existing = [
        {
            "id": "old-1",
            "label": "A Philosophy of Software Design",
            "type": "Book",
            "documents": ["s1"],
        },
        {"id": "old-2", "label": "John Ousterhout", "type": "Person", "documents": ["s1"]},
    ]
    resolved = _resolve_nodes(
        [
            _node("philosophy_of_software_design", "Philosophy of Software Design"),
            _node("osterhout", "John Osterhout", "Concept"),
            _node("llm", "LLM"),
        ],
        existing,
        "u1",
        "s2",
    )
    assert resolved["philosophy_of_software_design"] == ResolvedNode("old-1", "Book", True)
    assert resolved["osterhout"] == ResolvedNode("old-2", "Person", True)
    assert resolved["llm"] == ResolvedNode("u1:llm", "Concept", False)  # new, scoped to the user


def test_resolve_folds_duplicates_within_one_extraction():
    resolved = _resolve_nodes(
        [_node("a", "Vibe Coding"), _node("b", "vibe-coding"), _node("--", "")], [], "u1"
    )
    assert resolved["a"] == resolved["b"] == ResolvedNode("u1:vibe coding", "Concept", False)
    assert "--" not in resolved  # no usable name, not even in its id


def test_resolve_prefers_the_entity_other_documents_mention():
    # Rebuilding s2, which wrote the misspelling: the spelling s1 uses wins, so the twins converge
    existing = [
        {"id": "typo", "label": "John Osterhout", "type": "Person", "documents": ["s2"]},
        {"id": "right", "label": "John Ousterhout", "type": "Person", "documents": ["s1"]},
    ]
    resolved = _resolve_nodes([_node("x", "John Osterhout")], existing, "u1", "s2")
    assert resolved["x"].id == "right"


def test_write_extraction_writes_each_entity_once_with_its_existing_type(monkeypatch):
    calls = []
    monkeypatch.setattr(graph_engine, "_execute_write", lambda q, p=None: calls.append((q, p)))
    existing = [{"id": "old-1", "label": "Vibe Coding", "type": "Trend", "documents": ["s1"]}]
    monkeypatch.setattr(graph_engine, "_execute_read", lambda q, p=None: existing)

    result = GraphExtractionResult(
        nodes=[_node("vc", "Vibe coding"), _node("vc2", "Vibe-Coding"), _node("ai", "AI Coding")],
        edges=[
            Edge(source="vc", target="vc2", relationship="IS_A"),  # same entity: a self-loop
            Edge(source="ai", target="vc", relationship="ENABLES"),
            Edge(source="ai", target="ghost", relationship="USES"),  # not extracted
        ],
    )
    graph_engine._write_extraction(result, "s2", "Doc", "u1")

    node_writes = [(q, p) for q, p in calls if p and "node_id" in p]
    assert [p["node_id"] for _, p in node_writes] == ["old-1", "u1:ai coding"]
    assert "MERGE (n:Trend {id: $node_id})" in node_writes[0][0]
    edge_writes = [p for _, p in calls if p and "target" in p]
    assert edge_writes == [
        {"source": "u1:ai coding", "target": "old-1", "description": "", "source_id": "s2"}
    ]


def test_reextract_keeps_the_old_graph_when_extraction_fails(monkeypatch):
    calls = []
    monkeypatch.setattr(graph_engine, "_extract", lambda text, user_id: None)
    monkeypatch.setattr(graph_engine, "_execute_write", lambda q, p=None: calls.append((q, p)))
    graph_engine.reextract_source("text", "s1", "Doc", "u1")
    assert calls == []


def test_reextract_drops_entities_no_document_mentions_any_longer(monkeypatch):
    calls = []

    def write(q, p=None):
        calls.append((q, p))
        return [{"ids": ["old-typo", "old-1"]}] if "DELETE m" in q else []

    result = GraphExtractionResult(nodes=[_node("vc", "Vibe Coding")], edges=[])
    monkeypatch.setattr(graph_engine, "_extract", lambda text, user_id: result)
    monkeypatch.setattr(graph_engine, "_execute_read", lambda q, p=None: [])
    monkeypatch.setattr(graph_engine, "_execute_write", write)
    graph_engine.reextract_source("text", "s1", "Doc", "u1")

    queries = [q for q, _ in calls]
    # Old mentions go before the new ones are written; orphans are cleared last
    mentions_at = next(i for i, q in enumerate(queries) if "DELETE m" in q)
    node_at = next(i for i, (_, p) in enumerate(calls) if p and "node_id" in p)
    assert mentions_at < node_at
    assert "DETACH DELETE n" in queries[-1]
    assert "NOT (n)<-[:MENTIONS]-(:Document)" in queries[-1]
    assert calls[-1][1] == {"ids": ["old-typo", "old-1"]}


# ---------------------------------------------------------------------------
# Connection & Schema Initialization
# ---------------------------------------------------------------------------
def test_connect_disables_unrecognized_notifications_and_ensures_schema(monkeypatch):
    from neo4j import NotificationDisabledClassification

    import app.graph.engine as engine_module

    captured: dict = {}
    ran_queries: list[str] = []

    class FakeResult:
        def consume(self):
            return None

    class FakeSession:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def run(self, query):
            ran_queries.append(query)
            return FakeResult()

    class FakeDriver:
        def verify_connectivity(self):
            captured["verified"] = True

        def session(self):
            return FakeSession()

        def close(self):
            captured["closed"] = True

    def fake_driver(uri, **kwargs):
        captured["uri"] = uri
        captured["kwargs"] = kwargs
        return FakeDriver()

    monkeypatch.setattr(engine_module.GraphDatabase, "driver", fake_driver)

    engine = engine_module.Neo4jGraphEngine.__new__(engine_module.Neo4jGraphEngine)
    engine.uri = "neo4j+s://example.databases.neo4j.io"
    engine.user = "neo4j"
    engine.password = "secret"
    engine._driver = None
    engine._last_attempt = 0.0

    engine._connect()

    assert captured["verified"] is True
    assert captured["kwargs"]["notifications_disabled_classifications"] == [
        NotificationDisabledClassification.UNRECOGNIZED
    ]
    assert engine._driver is not None
    assert ran_queries == list(engine_module.NEO4J_SCHEMA_CONSTRAINTS)


def test_connect_survives_schema_constraint_failure(monkeypatch):
    import app.graph.engine as engine_module

    class FailingSession:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def run(self, query):
            raise RuntimeError("Insufficient privileges")

    class FakeDriver:
        def verify_connectivity(self):
            return None

        def session(self):
            return FailingSession()

        def close(self):
            raise AssertionError("Driver should remain open when schema setup fails")

    monkeypatch.setattr(engine_module.GraphDatabase, "driver", lambda uri, **kwargs: FakeDriver())

    engine = engine_module.Neo4jGraphEngine.__new__(engine_module.Neo4jGraphEngine)
    engine.uri = "neo4j+s://example.databases.neo4j.io"
    engine.user = "neo4j"
    engine.password = "secret"
    engine._driver = None
    engine._last_attempt = 0.0

    engine._connect()

    assert engine._driver is not None
