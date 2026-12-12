"""Shared deterministic AI pipeline harness for integration and E2E test suites.

Provides:
- Topic-aware deterministic 768-dim unit vectors (exercising real pgvector `<=>` cosine distance)
- Stateful in-memory Neo4j Knowledge Graph + UserMemoryStore using real `app.graph.engine` entity
  resolution (`_resolve_nodes`), relation allow-listing (`_research_rel_type`), and fact formatting
- Isolated PostgreSQL + pgvector async session fixture with automatic cascade cleanup
- Realistic document payload builders (PDF, DOCX, TXT, Markdown) and HTTP/YouTube/GitHub transports
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import json
import math
import re
import uuid
from collections.abc import AsyncIterator, Callable
from typing import Any
from unittest.mock import MagicMock

import httpx
from docx import Document
from langchain_core.callbacks import AsyncCallbackManagerForLLMRun, CallbackManagerForLLMRun
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, AIMessageChunk, BaseMessage
from langchain_core.outputs import ChatGeneration, ChatGenerationChunk, ChatResult
from pydantic import PrivateAttr
from sqlalchemy import text
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from app.core.config import settings
from app.db.base import Base
from app.graph.engine import (
    MEMORY_RELATIONSHIPS,
    RESEARCH_RELATIONSHIPS,
    Edge,
    GraphExtractionResult,
    Node,
    ResolvedNode,
    _entity_key,
    _research_rel_type,
    _resolve_nodes,
    _short,
)
from app.retrieval.graph_facts import relations_from_entities
from app.retrieval.keywords import extract_query_keywords

# Semantic topic clusters mapped onto dedicated basis dimensions (0..63), plus token-hashed
# dimensions (64..767) so semantically related texts share high cosine similarity (> 0.72) while
# unrelated topics stay low (< 0.25).
_TOPIC_CLUSTERS: list[tuple[int, tuple[str, ...]]] = [
    (0, ("hybrid", "retrieval", "rag", "search", "retriever", "passage", "chunk", "chunks")),
    (
        4,
        ("pgvector", "vector", "vectors", "embedding", "embeddings", "semantic", "dense", "cosine"),
    ),
    (8, ("idf", "keyword", "keywords", "lexical", "term", "exact", "identifier", "bm25")),
    (
        12,
        (
            "attention",
            "transformer",
            "transformers",
            "dot-product",
            "scaled",
            "sequence",
            "context",
        ),
    ),
    (
        16,
        (
            "neo4j",
            "graph",
            "knowledge",
            "mindmap",
            "mindmaps",
            "entity",
            "entities",
            "relation",
            "relations",
        ),
    ),
    (
        20,
        (
            "corrective",
            "grader",
            "grading",
            "evaluate",
            "verdict",
            "retry",
            "rewritten",
            "sufficient",
        ),
    ),
    (
        24,
        (
            "citation",
            "citations",
            "faithfulness",
            "grounded",
            "quote",
            "evidence",
            "ragas",
            "precision",
        ),
    ),
    (28, ("github", "repository", "setup", "package", "python", "module", "code")),
    (32, ("youtube", "video", "lecture", "neural", "network", "gradient", "backpropagation")),
    (48, ("sourdough", "bread", "baking", "fermentation", "flour", "yeast", "oven", "crust")),
]

_WORD_RE = re.compile(r"[a-z0-9][a-z0-9_-]{1,}")


def _stem(token: str) -> str:
    if len(token) > 5 and token.endswith("ing"):
        return token[:-3]
    if len(token) > 4 and token.endswith("es"):
        return token[:-2]
    if len(token) > 3 and token.endswith("s"):
        return token[:-1]
    return token


def topic_embedding(text_input: str, dims: int | None = None) -> list[float]:
    """Deterministic unit-length vector whose cosine similarity reflects topic & lexical overlap."""
    target_dims = dims or settings.EMBEDDING_DIMENSIONS
    vec = [0.0] * target_dims
    lower = (text_input or "").lower()
    raw_tokens = _WORD_RE.findall(lower)
    stems = [_stem(t) for t in raw_tokens]

    # 1. Project onto semantic topic subspaces (strong signal across paraphrases)
    for base_idx, terms in _TOPIC_CLUSTERS:
        hits = sum(1 for t in raw_tokens if t in terms or _stem(t) in terms)
        if hits:
            weight = 2.6 * (1.0 + math.log1p(hits))
            for offset in range(4):
                if base_idx + offset < target_dims:
                    vec[base_idx + offset] += weight * (1.0 - 0.1 * offset)

    # 2. Project hashed word stems onto remaining dimensions [64..target_dims)
    span = max(1, target_dims - 64)
    for stem in stems:
        digest = hashlib.sha256(stem.encode("utf-8")).digest()
        slot = 64 + (int.from_bytes(digest[:4], "big") % span)
        sign = 1.0 if (digest[4] & 1) == 0 else -1.0
        vec[slot] += sign * 0.85

    norm = math.sqrt(sum(v * v for v in vec))
    if norm == 0.0:
        vec[0] = 1.0
        return vec
    return [round(v / norm, 6) for v in vec]


def install_deterministic_genai_embeddings(monkeypatch) -> MagicMock:
    """Patch `google.genai.Client` so `generate_embeddings` runs its real batching/caching logic."""
    from app.services import embedding_service

    embedding_service.clear_embedding_cache()
    monkeypatch.setattr(settings, "GEMINI_API_KEY", "test-gemini-key")

    client = MagicMock()

    def _embed_content(*, model: str, contents: list[str], config: dict[str, Any]):
        dims = int(config.get("output_dimensionality") or settings.EMBEDDING_DIMENSIONS)
        return MagicMock(
            embeddings=[MagicMock(values=topic_embedding(item, dims=dims)) for item in contents]
        )

    client.models.embed_content.side_effect = _embed_content
    ctor = MagicMock(return_value=client)
    monkeypatch.setattr("google.genai.Client", ctor)
    return client


# ---------------------------------------------------------------------------
# Stateful Knowledge Graph & Memory Store (executes real entity resolution)
# ---------------------------------------------------------------------------

_CONCEPT_PATTERNS: list[tuple[str, str, str, tuple[str, ...]]] = [
    (
        "hybrid_retrieval",
        "Hybrid Retrieval",
        "Concept",
        ("hybrid retrieval", "hybrid search"),
    ),
    (
        "pgvector",
        "pgvector",
        "Technology",
        ("pgvector", "vector embeddings", "768-dimensional"),
    ),
    (
        "idf_scoring",
        "Lexical IDF Scoring",
        "Concept",
        ("idf", "lexical", "keyword scoring"),
    ),
    (
        "corrective_rag",
        "Corrective RAG",
        "Concept",
        ("corrective rag", "evidence grading", "evidence check"),
    ),
    (
        "scaled_attention",
        "Scaled Dot-Product Attention",
        "Concept",
        ("scaled dot-product attention", "transformer attention", "self-attention"),
    ),
    (
        "recurrent_arch",
        "Recurrent Architectures",
        "Concept",
        ("recurrent architectures", "rnn", "recurrent"),
    ),
    (
        "neo4j_kg",
        "Neo4j Knowledge Graph",
        "Technology",
        ("neo4j", "knowledge graph"),
    ),
    (
        "mindmap_synthesis",
        "Hierarchical MindMaps",
        "Concept",
        ("mindmap", "mindmaps", "hierarchical mindmap"),
    ),
    (
        "faithfulness",
        "Faithfulness Metric",
        "Metric",
        ("faithfulness", "citation verification"),
    ),
    (
        "python_packaging",
        "Python Packaging",
        "Technology",
        ("setup.py", "setuptools", "packaging"),
    ),
    (
        "neural_networks",
        "Neural Networks",
        "Concept",
        ("neural network", " multilayer perceptron", "gradient descent"),
    ),
]


def default_rule_extractor(text_body: str) -> GraphExtractionResult:
    """Deterministic concept & research-relation extractor driven by actual document content."""
    lower = (text_body or "").lower()
    found_nodes: list[Node] = []
    present: set[str] = set()

    for nid, label, ntype, triggers in _CONCEPT_PATTERNS:
        if any(t in lower for t in triggers):
            found_nodes.append(
                Node(
                    id=nid,
                    label=label,
                    type=ntype,
                    description=f"{label} extracted from research source.",
                )
            )
            present.add(nid)

    edges: list[Edge] = []
    candidate_edges = [
        ("hybrid_retrieval", "pgvector", "USES", "Hybrid retrieval queries pgvector embeddings."),
        ("hybrid_retrieval", "idf_scoring", "USES", "Hybrid retrieval weights rare terms via IDF."),
        ("hybrid_retrieval", "neo4j_kg", "EXTENDS", "Combines vector search with graph traversal."),
        (
            "corrective_rag",
            "hybrid_retrieval",
            "IMPROVES",
            "Filters noisy chunks and retries queries.",
        ),
        (
            "scaled_attention",
            "recurrent_arch",
            "OUTPERFORMS",
            "Captures long-range dependencies in parallel.",
        ),
        (
            "scaled_attention",
            "pgvector",
            "ENABLES",
            "Produces contextual representations for indexing.",
        ),
        ("neo4j_kg", "mindmap_synthesis", "ENABLES", "Builds hierarchical MindMap concept trees."),
        ("faithfulness", "corrective_rag", "MEASURED_BY", "Evaluates citation support accuracy."),
        (
            "neural_networks",
            "scaled_attention",
            "EXTENDS",
            "Forms foundation of transformer layers.",
        ),
        (
            "python_packaging",
            "hybrid_retrieval",
            "APPLIED_TO",
            "Packages backend research tooling.",
        ),
    ]
    for src, tgt, rel, desc in candidate_edges:
        if src in present and tgt in present:
            edges.append(Edge(source=src, target=tgt, relationship=rel, description=desc))

    # Guarantee at least two linked concepts when a custom document doesn't hit predefined triggers
    if len(found_nodes) < 2:
        words = [w.capitalize() for w in extract_query_keywords(text_body)[:2]]
        if len(words) == 2:
            n1 = Node(
                id="c1", label=words[0], type="Concept", description=f"Core topic {words[0]}."
            )
            n2 = Node(
                id="c2", label=words[1], type="Concept", description=f"Related topic {words[1]}."
            )
            found_nodes = [n1, n2]
            edges = [
                Edge(
                    source="c1",
                    target="c2",
                    relationship="SUPPORTS",
                    description=f"{words[0]} supports {words[1]}.",
                )
            ]

    return GraphExtractionResult(nodes=found_nodes, edges=edges)


class StatefulKnowledgeGraph:
    """In-memory multi-tenant Knowledge Graph executing real `app.graph.engine` resolution rules."""

    def __init__(
        self,
        extractor_fn: Callable[[str], GraphExtractionResult | None] | None = None,
    ) -> None:
        self.driver = object()  # Truthy so callers treat Neo4j as online
        self._extractor_fn = extractor_fn or default_rule_extractor
        # user_id -> {doc_id -> {"id": doc_id, "title": title}}
        self.documents: dict[str, dict[str, dict[str, Any]]] = {}
        # entity_id -> {"id", "user_id", "label", "type", "description"}
        self.entities: dict[str, dict[str, Any]] = {}
        # doc_id -> set(entity_id)
        self.mentions: dict[str, set[str]] = {}
        # list of {"user_id", "source", "target", "relationship", "description", "source_id"}
        self.relations: list[dict[str, Any]] = []
        # user_id -> list of {"action", "entity_id", "label", "type", "ts"}
        self.memories: dict[str, list[dict[str, Any]]] = {}
        self._clock = 0

    def ensure_user_node(self, user_id: str) -> None:
        self.documents.setdefault(str(user_id), {})

    def _user_entities(self, user_id: str) -> list[dict[str, Any]]:
        uid = str(user_id)
        user_docs = self.documents.get(uid, {})
        out: list[dict[str, Any]] = []
        for eid, ent in self.entities.items():
            if ent["user_id"] != uid:
                continue
            docs = [did for did in user_docs if eid in self.mentions.get(did, set())]
            if docs:
                out.append(
                    {
                        "id": eid,
                        "label": ent["label"],
                        "type": ent["type"],
                        "documents": docs,
                    }
                )
        return out

    def extract_graph_from_text(
        self, text: str, source_id: str, source_title: str, user_id: str
    ) -> None:
        result = self._extractor_fn(text[:2500])
        if result is not None:
            self.write_extraction(result, source_id, source_title, str(user_id))

    def write_extraction(
        self,
        result: GraphExtractionResult,
        source_id: str,
        source_title: str,
        user_id: str,
        resolved: dict[str, ResolvedNode] | None = None,
    ) -> None:
        uid = str(user_id)
        sid = str(source_id)
        if resolved is None:
            resolved = _resolve_nodes(result.nodes, self._user_entities(uid), uid, sid)

        self.ensure_user_node(uid)
        self.documents[uid][sid] = {"id": sid, "title": source_title}
        doc_mentions = self.mentions.setdefault(sid, set())

        written: set[str] = set()
        for node in result.nodes:
            entity = resolved.get(node.id)
            if entity is None or entity.id in written:
                continue
            written.add(entity.id)
            existing = self.entities.get(entity.id)
            if existing is None:
                self.entities[entity.id] = {
                    "id": entity.id,
                    "user_id": uid,
                    "label": node.label,
                    "type": entity.type_label,
                    "description": _short(node.description),
                }
            elif not existing.get("description") and node.description:
                existing["description"] = _short(node.description)
            doc_mentions.add(entity.id)

        for edge in result.edges:
            rel_type = _research_rel_type(edge.relationship)
            src = resolved.get(edge.source)
            tgt = resolved.get(edge.target)
            if not rel_type or src is None or tgt is None or src.id == tgt.id:
                continue
            if src.id not in doc_mentions or tgt.id not in doc_mentions:
                continue
            # Upsert typed edge
            desc = _short(edge.description, 160)
            for existing_edge in self.relations:
                if (
                    existing_edge["user_id"] == uid
                    and existing_edge["source"] == src.id
                    and existing_edge["target"] == tgt.id
                    and existing_edge["relationship"] == rel_type
                ):
                    existing_edge["description"] = desc
                    existing_edge["source_id"] = sid
                    break
            else:
                self.relations.append(
                    {
                        "user_id": uid,
                        "source": src.id,
                        "target": tgt.id,
                        "relationship": rel_type,
                        "description": desc,
                        "source_id": sid,
                    }
                )

    def reextract_source(self, text: str, source_id: str, source_title: str, user_id: str) -> None:
        uid = str(user_id)
        sid = str(source_id)
        result = self._extractor_fn(text[:2500])
        if result is None:
            return
        resolved = _resolve_nodes(result.nodes, self._user_entities(uid), uid, sid)
        previous_entities = set(self.mentions.get(sid, set()))
        self.relations = [
            r for r in self.relations if not (r["user_id"] == uid and r.get("source_id") == sid)
        ]
        self.mentions[sid] = set()
        self.write_extraction(result, sid, source_title, uid, resolved)

        still_mentioned = {
            eid
            for doc_id, eids in self.mentions.items()
            if doc_id in self.documents.get(uid, {})
            for eid in eids
        }
        for orphan_id in previous_entities - still_mentioned:
            self.entities.pop(orphan_id, None)
            self.relations = [
                r for r in self.relations if r["source"] != orphan_id and r["target"] != orphan_id
            ]

    def record_interaction(
        self,
        user_id: str,
        action: str,
        target_node_id: str,
        target_label: str | None = None,
        target_type: str = "Concept",
    ) -> None:
        if action not in MEMORY_RELATIONSHIPS:
            raise ValueError(f"Unsupported memory action: {action}")
        uid = str(user_id)
        self._clock += 1
        ent = self.entities.get(target_node_id)
        label = target_label or (ent["label"] if ent else target_node_id)
        self.memories.setdefault(uid, []).append(
            {
                "action": action,
                "entity_id": target_node_id,
                "label": label,
                "type": target_type,
                "ts": self._clock,
            }
        )

    def _active_entity_ids(self, uid: str, doc_filter: set[str] | None = None) -> set[str]:
        user_docs = self.documents.get(uid, {})
        docs = (set(user_docs) & doc_filter) if doc_filter is not None else set(user_docs)
        return {eid for did in docs for eid in self.mentions.get(did, set())}

    def get_full_user_graph(self, user_id: str, limit: int = 300) -> dict[str, Any]:
        return self.get_graph_by_id(user_id, "universal")

    def get_graph_by_id(self, user_id: str, graph_id: str = "universal") -> dict[str, Any]:
        uid = str(user_id)
        user_docs = self.documents.get(uid, {})
        if graph_id == "memory":
            nodes: list[dict[str, Any]] = [{"id": uid, "label": "You", "type": "User"}]
            edges: list[dict[str, Any]] = []
            seen = {uid}
            for mem in self.memories.get(uid, []):
                eid = mem["entity_id"]
                if eid not in seen:
                    seen.add(eid)
                    nodes.append({"id": eid, "label": mem["label"], "type": mem["type"]})
                edges.append({"source": uid, "target": eid, "relationship": mem["action"]})
            return {"nodes": nodes, "edges": edges}

        doc_filter: set[str] | None = None
        if graph_id != "universal":
            doc_id = graph_id.removeprefix("doc_")
            if doc_id not in user_docs:
                return {"nodes": [], "edges": []}
            doc_filter = {doc_id}

        docs_to_include = (
            {did: user_docs[did] for did in doc_filter} if doc_filter is not None else user_docs
        )
        active_eids = self._active_entity_ids(uid, doc_filter)

        nodes = [{"id": uid, "label": "You", "type": "User"}]
        edges = []
        for did, doc in docs_to_include.items():
            nodes.append({"id": did, "label": doc["title"], "type": "Document"})
            edges.append({"source": did, "target": uid, "relationship": "EXTRACTED_FROM"})
            for eid in sorted(self.mentions.get(did, set())):
                if eid in active_eids:
                    edges.append({"source": did, "target": eid, "relationship": "MENTIONS"})

        for eid in sorted(active_eids):
            ent = self.entities.get(eid)
            if ent:
                nodes.append(
                    {
                        "id": ent["id"],
                        "label": ent["label"],
                        "type": ent["type"],
                        "description": ent.get("description") or "",
                    }
                )

        for rel in self.relations:
            if (
                rel["user_id"] == uid
                and rel["source"] in active_eids
                and rel["target"] in active_eids
            ):
                edges.append(
                    {
                        "source": rel["source"],
                        "target": rel["target"],
                        "relationship": rel["relationship"],
                        "description": rel.get("description") or "",
                    }
                )

        return {"nodes": nodes, "edges": edges}

    def list_user_graphs(
        self, user_id: str, skip: int = 0, limit: int = 20
    ) -> list[dict[str, Any]]:
        uid = str(user_id)
        full = self.get_graph_by_id(uid, "universal")
        concept_labels = [
            n["label"] for n in full["nodes"] if n.get("type") not in ("User", "Document")
        ]
        items: list[dict[str, Any]] = [
            {
                "id": "universal",
                "title": "Universal Knowledge Graph",
                "description": "All sources and concepts",
                "type": "universal",
                "source_id": None,
                "node_count": len(full["nodes"]),
                "edge_count": len(full["edges"]),
                "top_entities": concept_labels[:5],
            }
        ]
        for did, doc in self.documents.get(uid, {}).items():
            sub = self.get_graph_by_id(uid, did)
            items.append(
                {
                    "id": did,
                    "title": doc["title"],
                    "description": f"Subgraph for {doc['title']}",
                    "type": "document",
                    "source_id": did,
                    "node_count": len(sub["nodes"]),
                    "edge_count": len(sub["edges"]),
                    "top_entities": [
                        n["label"]
                        for n in sub["nodes"]
                        if n.get("type") not in ("User", "Document")
                    ][:5],
                }
            )
        return items[skip : skip + limit]

    def get_graph_evidence(self, query: str, user_id: str, limit: int = 8) -> dict[str, Any]:
        uid = str(user_id)
        mem_items = sorted(self.memories.get(uid, []), key=lambda m: m["ts"], reverse=True)[:8]
        formatted_memories = [
            f"User {m['action'].replace('_', ' ').lower()}: '{m['label']}' ({m['type']})"
            for m in mem_items
        ]
        keywords = extract_query_keywords(query)
        if not keywords:
            return {"entities": [], "memories": formatted_memories}

        user_docs = self.documents.get(uid, {})
        active_eids = self._active_entity_ids(uid)
        matched_entities: list[tuple[int, dict[str, Any]]] = []

        for eid in active_eids:
            ent = self.entities.get(eid)
            if not ent:
                continue
            label_lower = ent["label"].lower()
            if not any(kw in label_lower for kw in keywords):
                continue
            mentioning_docs = [
                {"id": did, "title": doc["title"]}
                for did, doc in user_docs.items()
                if eid in self.mentions.get(did, set())
            ]
            neighbors: list[dict[str, Any]] = []
            for rel in self.relations:
                if rel["user_id"] != uid:
                    continue
                if rel["source"] == eid and rel["target"] in active_eids:
                    other = self.entities.get(rel["target"])
                    if other:
                        neighbors.append(
                            {
                                "label": other["label"],
                                "type": other["type"],
                                "relationship": rel["relationship"],
                                "outgoing": True,
                                "description": rel.get("description") or "",
                            }
                        )
                elif rel["target"] == eid and rel["source"] in active_eids:
                    other = self.entities.get(rel["source"])
                    if other:
                        neighbors.append(
                            {
                                "label": other["label"],
                                "type": other["type"],
                                "relationship": rel["relationship"],
                                "outgoing": False,
                                "description": rel.get("description") or "",
                            }
                        )
            matched_entities.append(
                (
                    len(mentioning_docs),
                    {
                        "label": ent["label"],
                        "type": ent["type"],
                        "documents": mentioning_docs[:4],
                        "neighbors": neighbors[:6],
                    },
                )
            )

        matched_entities.sort(key=lambda pair: (-pair[0], pair[1]["label"]))
        entities = [item for _, item in matched_entities[:limit]]
        relations = relations_from_entities(entities, definitions=RESEARCH_RELATIONSHIPS)
        return {"entities": entities, "memories": formatted_memories, "relations": relations}

    def get_related_sources_from_graph(
        self, query: str, user_id: str, limit: int = 4
    ) -> list[dict[str, Any]]:
        uid = str(user_id)
        keywords = extract_query_keywords(query)
        if not keywords:
            return []
        user_docs = self.documents.get(uid, {})
        active_eids = self._active_entity_ids(uid)

        # Map entity -> neighbor labels
        nb_map: dict[str, set[str]] = {eid: set() for eid in active_eids}
        for rel in self.relations:
            if (
                rel["user_id"] == uid
                and rel["source"] in active_eids
                and rel["target"] in active_eids
            ):
                s_ent = self.entities.get(rel["source"])
                t_ent = self.entities.get(rel["target"])
                if s_ent and t_ent:
                    nb_map[rel["source"]].add(t_ent["label"].lower())
                    nb_map[rel["target"]].add(s_ent["label"].lower())

        scored_docs: list[tuple[int, dict[str, Any]]] = []
        for did, doc in user_docs.items():
            matched_labels: list[str] = []
            score = 2 if any(kw in doc["title"].lower() for kw in keywords) else 0
            for eid in self.mentions.get(did, set()):
                ent = self.entities.get(eid)
                if not ent:
                    continue
                direct = any(kw in ent["label"].lower() for kw in keywords)
                via_nb = any(
                    any(kw in nb_lbl for nb_lbl in nb_map.get(eid, set())) for kw in keywords
                )
                if direct:
                    score += 2
                    matched_labels.append(ent["label"])
                elif via_nb:
                    score += 1
                    matched_labels.append(ent["label"])
            if score > 0:
                scored_docs.append(
                    (
                        score,
                        {
                            "source_id": did,
                            "source_title": doc["title"],
                            "matched_entities": sorted(set(matched_labels))[:5],
                            "score": score,
                        },
                    )
                )
        scored_docs.sort(key=lambda item: (-item[0], item[1]["source_id"]))
        return [item for _, item in scored_docs[:limit]]

    def get_document_entities(
        self, source_ids: list[str], user_id: str, limit: int = 12
    ) -> list[dict[str, Any]]:
        uid = str(user_id)
        user_docs = self.documents.get(uid, {})
        target_sids = [str(s) for s in source_ids if str(s) in user_docs]
        rows: list[dict[str, Any]] = []
        for sid in target_sids:
            for eid in self.mentions.get(sid, set()):
                ent = self.entities.get(eid)
                if not ent:
                    continue
                reach = sum(1 for did in user_docs if eid in self.mentions.get(did, set()))
                rows.append(
                    {
                        "source_id": sid,
                        "source_title": user_docs[sid]["title"],
                        "label": ent["label"],
                        "type": ent["type"],
                        "reach": reach,
                    }
                )
        rows.sort(key=lambda r: (-r["reach"], r["label"]))
        return rows[:limit]

    def get_related_entities(self, user_id: str, limit: int = 5) -> list[dict[str, Any]]:
        uid = str(user_id)
        user_docs = self.documents.get(uid, {})
        counts: list[dict[str, Any]] = []
        for eid in self._active_entity_ids(uid):
            ent = self.entities.get(eid)
            if not ent:
                continue
            degree = sum(1 for did in user_docs if eid in self.mentions.get(did, set()))
            counts.append({"id": eid, "label": ent["label"], "type": ent["type"], "degree": degree})
        counts.sort(key=lambda r: (-r["degree"], r["label"]))
        return counts[:limit]

    def search_graph(
        self, query: str, user_id: str, limit: int = 6
    ) -> dict[str, list[dict[str, Any]]]:
        uid = str(user_id)
        q = " ".join((query or "").lower().split())
        if not q:
            return {"entities": [], "relations": []}
        user_docs = self.documents.get(uid, {})
        active_eids = self._active_entity_ids(uid)
        entities_out: list[dict[str, Any]] = []
        for eid in active_eids:
            ent = self.entities.get(eid)
            if not ent:
                continue
            if q in ent["label"].lower() or q in (ent.get("description") or "").lower():
                sids = [did for did in user_docs if eid in self.mentions.get(did, set())]
                entities_out.append(
                    {
                        "id": eid,
                        "label": ent["label"],
                        "type": ent["type"],
                        "description": ent.get("description") or "",
                        "source_ids": sids,
                    }
                )
        relations_out: list[dict[str, Any]] = []
        for rel in self.relations:
            if rel["user_id"] != uid:
                continue
            a = self.entities.get(rel["source"])
            b = self.entities.get(rel["target"])
            if not a or not b:
                continue
            rel_pretty = rel["relationship"].lower().replace("_", " ")
            if (
                q in a["label"].lower()
                or q in b["label"].lower()
                or q in rel_pretty
                or q in (rel.get("description") or "").lower()
            ):
                sids = [
                    did
                    for did in user_docs
                    if rel["source"] in self.mentions.get(did, set())
                    and rel["target"] in self.mentions.get(did, set())
                ]
                relations_out.append(
                    {
                        "from_id": a["id"],
                        "from_label": a["label"],
                        "from_type": a["type"],
                        "relationship": rel["relationship"],
                        "description": rel.get("description") or "",
                        "to_id": b["id"],
                        "to_label": b["label"],
                        "to_type": b["type"],
                        "source_ids": sids,
                    }
                )
        return {"entities": entities_out[:limit], "relations": relations_out[:limit]}


def install_stateful_knowledge_graph(
    monkeypatch,
    extractor_fn: Callable[[str], GraphExtractionResult | None] | None = None,
) -> StatefulKnowledgeGraph:
    """Wire `StatefulKnowledgeGraph` into `app.graph.engine`, `app.api.v1.knowledge`, and `UserMemoryStore`."""
    import app.api.v1.knowledge as knowledge_api
    import app.graph.engine as engine_module
    import app.memory.store as memory_store_module
    import app.services.retrieval_service as retrieval_service_module

    kg = StatefulKnowledgeGraph(extractor_fn=extractor_fn)
    monkeypatch.setattr(engine_module, "graph_engine", kg)
    monkeypatch.setattr(knowledge_api, "graph_engine", kg)
    monkeypatch.setattr(retrieval_service_module, "graph_engine", kg)
    monkeypatch.setattr(memory_store_module, "graph_engine", kg)

    def _record_interaction(
        self, action: str, target_node_id: str, target_label=None, target_type="Concept"
    ):
        kg.record_interaction(
            user_id=self.user_id,
            action=action,
            target_node_id=target_node_id,
            target_label=target_label,
            target_type=target_type,
        )

    def _record_chat_interaction(self, user_query: str):
        uid = str(self.user_id)
        q_key = _entity_key(user_query)
        for eid, ent in kg.entities.items():
            if ent["user_id"] == uid and _entity_key(ent["label"]) in q_key:
                kg.record_interaction(uid, "EXPLORED", eid, ent["label"], ent["type"])

    async def _suggest_prompts(self, force_refresh: bool = False) -> list[str]:
        entities = kg.get_related_entities(self.user_id, limit=3)
        return [f"How does {e['label']} connect across my sources?" for e in entities] or [
            "What are the primary findings across my sources?"
        ]

    async def _get_curiosity_map(self) -> list[dict[str, Any]]:
        return kg.get_related_entities(self.user_id, limit=5)

    async def _noop_delete_db_cached_prompts(user_id: str) -> None:
        return None

    monkeypatch.setattr(
        memory_store_module, "_delete_db_cached_prompts", _noop_delete_db_cached_prompts
    )
    monkeypatch.setattr(
        memory_store_module.UserMemoryStore, "record_interaction", _record_interaction
    )
    monkeypatch.setattr(
        memory_store_module.UserMemoryStore, "record_chat_interaction", _record_chat_interaction
    )
    monkeypatch.setattr(memory_store_module.UserMemoryStore, "suggest_prompts", _suggest_prompts)
    monkeypatch.setattr(
        memory_store_module.UserMemoryStore, "get_curiosity_map", _get_curiosity_map
    )
    return kg


async def drain_background_graph_tasks() -> None:
    """Wait for any fire-and-forget ingestion graph-extraction tasks to finish."""
    from app.services import source_service

    while source_service._background_tasks:
        pending = list(source_service._background_tasks)
        await asyncio.gather(*pending, return_exceptions=True)


# ---------------------------------------------------------------------------
# Fake Streaming & Non-Streaming LLMs for LangGraph (`generate` & `evaluate`)
# ---------------------------------------------------------------------------


class ScriptedChatLLM(BaseChatModel):
    """LangChain BaseChatModel emitting real token stream chunks for `astream_events(version='v2')`."""

    _responder: Callable[[list[BaseMessage]], str] = PrivateAttr()
    _calls: list[list[BaseMessage]] = PrivateAttr(default_factory=list)

    def __init__(self, responder: Callable[[list[BaseMessage]], str], **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self._responder = responder
        self._calls = []

    @property
    def calls(self) -> list[list[BaseMessage]]:
        return self._calls

    @property
    def _llm_type(self) -> str:
        return "scripted-chat-llm"

    def _generate(
        self,
        messages: list[BaseMessage],
        stop: list[str] | None = None,
        run_manager: CallbackManagerForLLMRun | None = None,
        **kwargs: Any,
    ) -> ChatResult:
        self._calls.append(list(messages))
        text_out = self._responder(messages)
        return ChatResult(generations=[ChatGeneration(message=AIMessage(content=text_out))])

    async def _agenerate(
        self,
        messages: list[BaseMessage],
        stop: list[str] | None = None,
        run_manager: AsyncCallbackManagerForLLMRun | None = None,
        **kwargs: Any,
    ) -> ChatResult:
        self._calls.append(list(messages))
        text_out = self._responder(messages)
        return ChatResult(generations=[ChatGeneration(message=AIMessage(content=text_out))])

    async def _astream(
        self,
        messages: list[BaseMessage],
        stop: list[str] | None = None,
        run_manager: AsyncCallbackManagerForLLMRun | None = None,
        **kwargs: Any,
    ) -> AsyncIterator[ChatGenerationChunk]:
        self._calls.append(list(messages))
        text_out = self._responder(messages)
        step = 18
        for i in range(0, len(text_out), step):
            piece = text_out[i : i + step]
            chunk = ChatGenerationChunk(message=AIMessageChunk(content=piece))
            if run_manager is not None:
                await run_manager.on_llm_new_token(piece, chunk=chunk)
            yield chunk


# ---------------------------------------------------------------------------
# Sample Document & External Transport Builders
# ---------------------------------------------------------------------------


def make_pdf_bytes(text_body: str) -> bytes:
    """Build a valid single-page PDF containing selectable `text_body`."""
    lines = [ln.strip() for ln in text_body.splitlines() if ln.strip()] or [text_body]
    cmds = ["BT", "/F1 12 Tf", "50 720 Td", "16 TL"]
    for ln in lines:
        safe = ln.encode("latin-1", "replace").decode("latin-1")
        safe = safe.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        cmds.append(f"({safe}) Tj T*")
    cmds.append("ET")
    stream_bytes = "\n".join(cmds).encode("latin-1")
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R "
        b"/Resources << /Font << /F1 5 0 R >> >> >>",
        b"<< /Length %d >>\nstream\n" % len(stream_bytes) + stream_bytes + b"\nendstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets: list[int] = []
    for idx, obj in enumerate(objects, start=1):
        offsets.append(len(out))
        out += b"%d 0 obj\n" % idx + obj + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1)
    out += b"".join(b"%010d 00000 n \n" % off for off in offsets)
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (
        len(objects) + 1,
        xref,
    )
    return bytes(out)


def make_docx_bytes(title: str, paragraphs: list[str]) -> bytes:
    """Build a valid `.docx` Word document in memory."""
    doc = Document()
    doc.core_properties.title = title
    doc.add_heading(title, level=1)
    for para in paragraphs:
        doc.add_paragraph(para)
    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


def install_mock_external_sources(
    monkeypatch,
    *,
    web_pages: dict[str, str] | None = None,
    github_files: dict[str, str] | None = None,
    youtube_videos: dict[str, tuple[str, str]] | None = None,
) -> list[httpx.Request]:
    """Mock external HTTP fetches (Web, GitHub REST API, YouTube) without touching ASGI test calls."""
    recorded_requests: list[httpx.Request] = []
    pages = web_pages or {}
    gh_files = github_files or {
        "README.md": (
            "# Hybrid Retrieval Toolkit\n"
            "Combines pgvector dense vector embeddings with lexical IDF keyword scoring "
            "and Neo4j knowledge graph traversal.\n"
        ),
        "setup.py": (
            "from setuptools import setup\nsetup(name='hybrid-rag-toolkit', version='1.0.0')\n"
        ),
    }
    yt_map = youtube_videos or {
        "aircAruvnKk": (
            "Neural Networks and Scaled Dot-Product Attention",
            "Neural networks transform representations across layers, and scaled dot-product "
            "attention outperforms recurrent architectures on long-range sequence modeling.",
        )
    }

    real_async_client = httpx.AsyncClient

    def handler(request: httpx.Request) -> httpx.Response:
        recorded_requests.append(request)
        host = request.url.host or ""
        path = request.url.path
        full_url = str(request.url)

        if host == "api.github.com":
            if path.endswith("/git/trees/main") or "/git/trees/" in path:
                tree = [
                    {
                        "path": fname,
                        "mode": "100644",
                        "type": "blob",
                        "size": len(content.encode("utf-8")),
                        "sha": hashlib.sha1(fname.encode(), usedforsecurity=False).hexdigest(),
                    }
                    for fname, content in gh_files.items()
                ]
                return httpx.Response(200, json={"sha": "main", "tree": tree, "truncated": False})
            if "/git/blobs/" in path or "/contents/" in path:
                if "/git/blobs/" in path:
                    sha = path.rsplit("/", 1)[-1]
                    content = next(
                        (
                            body
                            for fname, body in gh_files.items()
                            if hashlib.sha1(fname.encode(), usedforsecurity=False).hexdigest()
                            == sha
                        ),
                        None,
                    )
                    if content is None:
                        return httpx.Response(404, json={"message": "Not Found"})
                else:
                    rel_path = path.split("/contents/", 1)[1]
                    content = gh_files.get(rel_path, "")
                b64 = base64.b64encode(content.encode("utf-8")).decode("ascii")
                return httpx.Response(200, json={"encoding": "base64", "content": b64})
            # Repo metadata endpoint (`/repos/{owner}/{repo}`)
            return httpx.Response(
                200, json={"default_branch": "main", "full_name": path.strip("/")}
            )

        if full_url in pages:
            return httpx.Response(
                200,
                content=pages[full_url].encode("utf-8"),
                headers={"Content-Type": "text/html; charset=utf-8"},
            )

        return httpx.Response(
            200,
            content=(
                b"<html><head><title>Retrieval-Augmented Generation Overview</title></head>"
                b"<body><article><h1>Retrieval-Augmented Generation</h1>"
                b"<p>Hybrid retrieval combines pgvector dense vector embeddings with lexical IDF "
                b"keyword scoring and Corrective RAG evidence grading.</p></article></body></html>"
            ),
            headers={"Content-Type": "text/html; charset=utf-8"},
        )

    def client_factory(*args, **kwargs):
        # Preserve explicit ASGITransport used by FastAPI's test AsyncClient
        if "transport" in kwargs:
            return real_async_client(*args, **kwargs)
        return real_async_client(*args, transport=httpx.MockTransport(handler), **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", client_factory)

    async def fake_get_transcript(self, url: str, *, user_id: str | None = None) -> dict[str, Any]:
        from app.tools.youtube_transcript import extract_video_id

        vid = extract_video_id(url)
        if not vid or vid not in yt_map:
            return {
                "video_id": vid or "",
                "url": url,
                "title": "Unavailable Video",
                "text": "",
                "status": "unavailable",
                "error": "Could not extract transcript from this YouTube video.",
            }
        title, transcript = yt_map[vid]
        return {
            "video_id": vid,
            "url": url,
            "title": title,
            "text": transcript,
            "language": "en",
            "is_generated": False,
            "segments": 12,
            "status": "success",
        }

    monkeypatch.setattr(
        "app.tools.youtube_transcript.YouTubeTranscriptTool.get_transcript",
        fake_get_transcript,
    )
    return recorded_requests


# ---------------------------------------------------------------------------
# PostgreSQL + pgvector Isolated Database Session Manager
# ---------------------------------------------------------------------------

_SCHEMA_INITIALIZED = False


async def create_isolated_pg_engine() -> AsyncEngine:
    """Create a per-test SQLAlchemy AsyncEngine against PostgreSQL + pgvector and ensure schema."""
    global _SCHEMA_INITIALIZED
    import app.db.models  # noqa: F401

    eng = create_async_engine(
        settings.DATABASE_URL,
        echo=False,
        pool_size=2,
        max_overflow=2,
    )
    if not _SCHEMA_INITIALIZED:
        async with eng.begin() as conn:
            await conn.execute(text('CREATE EXTENSION IF NOT EXISTS "uuid-ossp";'))
            await conn.execute(text("CREATE EXTENSION IF NOT EXISTS vector;"))
            await conn.run_sync(Base.metadata.create_all)
        _SCHEMA_INITIALIZED = True
    return eng


async def cleanup_test_users(
    session_factory: async_sessionmaker[AsyncSession], emails: set[str], user_ids: set[uuid.UUID]
) -> None:
    """Delete test users (cascading all owned sessions, sources, chunks, citations, and memories)."""
    async with session_factory() as cleanup_db:
        if user_ids:
            await cleanup_db.execute(
                text("DELETE FROM users WHERE id = ANY(:ids)"),
                {"ids": list(user_ids)},
            )
        if emails:
            await cleanup_db.execute(
                text("DELETE FROM users WHERE email = ANY(:emails)"),
                {"emails": list(emails)},
            )
        await cleanup_db.commit()


def parse_sse_events(raw_body: str) -> list[dict[str, Any]]:
    """Parse `data: {...}\\n\\n` SSE frames emitted by `/api/v1/chat/sessions/{id}/chat`."""
    events: list[dict[str, Any]] = []
    for line in raw_body.splitlines():
        if line.startswith("data: "):
            events.append(json.loads(line[len("data: ") :]))
    return events
