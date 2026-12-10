"""End-to-end HTTP tests for Knowledge Graph & MindMap creation, scoping, exploration, and chat integration."""

from __future__ import annotations

import json

from app.agent import nodes
from tests.pipeline_harness import (
    ScriptedChatLLM,
    drain_background_graph_tasks,
    make_pdf_bytes,
    parse_sse_events,
)


async def test_e2e_mindmap_creation_scoping_entity_exploration_and_chat_handoff(
    e2e_env,
    monkeypatch,
):
    """End-to-end HTTP MindMap workflow:
    1. Ingest multiple documents into a session and run background entity/relation extraction
    2. Verify `GET /api/v1/knowledge/graphs` and `GET /api/v1/knowledge/graph`
    3. Verify `GET /api/v1/knowledge/mindmaps` returns scored hierarchical MindMaps with root,
       concept branches, source leaves, relation tones, and sample prompts
    4. Verify `GET /api/v1/knowledge/mindmaps?source_ids=...` scopes MindMaps to selected sources
    5. Verify `POST /api/v1/knowledge/mindmaps/explore` records `EXPLORED` memory and builds the
       NotebookLM-style discussion prompt, then hand that prompt directly to Research Chat SSE
    6. Verify `POST /api/v1/knowledge/graph/reextract` rebuilds typed relations across indexed sources
    """
    client = e2e_env["client"]
    headers = e2e_env["headers"]

    sess_res = await client.post(
        "/api/v1/sessions/", json={"title": "MindMap E2E"}, headers=headers
    )
    assert sess_res.status_code == 201
    session_id = sess_res.json()["id"]

    src1_res = await client.post(
        f"/api/v1/sessions/{session_id}/sources/upload",
        files={
            "file": (
                "hybrid_kg.md",
                (
                    b"# Hybrid Retrieval & Knowledge Graphs\n\n"
                    b"Hybrid retrieval combines pgvector dense vector embeddings with lexical IDF "
                    b"keyword scoring and Neo4j knowledge graph MindMaps."
                ),
                "text/markdown",
            )
        },
        headers=headers,
    )
    src2_res = await client.post(
        f"/api/v1/sessions/{session_id}/sources/upload",
        files={
            "file": (
                "attention_paper.pdf",
                make_pdf_bytes(
                    "Scaled dot-product attention outperforms recurrent architectures and enables "
                    "pgvector vector embeddings."
                ),
                "application/pdf",
            )
        },
        headers=headers,
    )
    assert src1_res.status_code == 201
    assert src2_res.status_code == 201
    src1_id = src1_res.json()["id"]
    src2_id = src2_res.json()["id"]

    await drain_background_graph_tasks()

    # 1. Verify graph summary list and universal graph endpoint
    graphs_list = await client.get("/api/v1/knowledge/graphs", headers=headers)
    assert graphs_list.status_code == 200
    graph_ids = {g["id"] for g in graphs_list.json()}
    assert {"universal", src1_id, src2_id}.issubset(graph_ids)

    uni_graph = await client.get("/api/v1/knowledge/graph?graph_id=universal", headers=headers)
    assert uni_graph.status_code == 200
    assert len(uni_graph.json()["nodes"]) >= 5
    assert len(uni_graph.json()["edges"]) >= 5

    # 2. Verify MindMaps endpoint returns hierarchical trees with tones, counts, and sample prompts
    mm_res = await client.get("/api/v1/knowledge/mindmaps", headers=headers)
    assert mm_res.status_code == 200
    mm_body = mm_res.json()
    assert mm_body["total"] >= 3
    assert len(mm_body["mindmaps"]) == mm_body["total"]

    top_map = mm_body["mindmaps"][0]
    assert "→" in top_map["title"]
    assert top_map["tone"] in ("agree", "oppose", "neutral")
    assert top_map["concept_count"] >= 2
    assert len(top_map["source_ids"]) >= 1
    assert top_map["root"]["kind"] == "root"
    assert len(top_map["root"]["children"]) == 2

    # Check source leaf node exists under concept branch
    def _collect_kinds(node: dict) -> set[str]:
        kinds = {node["kind"]}
        for child in node.get("children", []):
            kinds |= _collect_kinds(child)
        return kinds

    assert {"root", "concept", "source"}.issubset(_collect_kinds(top_map["root"]))

    # 3. Verify scoping MindMaps to src2_id excludes src1-only concepts (like Lexical IDF Scoring)
    scoped_res = await client.get(
        f"/api/v1/knowledge/mindmaps?source_ids={src2_id}",
        headers=headers,
    )
    assert scoped_res.status_code == 200
    scoped_maps = scoped_res.json()["mindmaps"]
    assert len(scoped_maps) >= 1
    for sm in scoped_maps:
        assert sm["source_ids"] == [src2_id]
        assert "IDF" not in sm["title"]

    # 4. Explore a MindMap concept pill via POST /api/v1/knowledge/mindmaps/explore
    concept_node = top_map["root"]["children"][0]
    explore_res = await client.post(
        "/api/v1/knowledge/mindmaps/explore",
        json={
            "entity_id": concept_node["entity_id"],
            "entity_label": concept_node["label"],
            "root_label": top_map["root"]["label"],
            "entity_type": concept_node["entity_type"] or "Concept",
            "mindmap_id": top_map["id"],
        },
        headers=headers,
    )
    assert explore_res.status_code == 200
    explore_data = explore_res.json()
    assert explore_data["recorded"] is True
    assert explore_data["prompt"].startswith(
        f"Discuss what these sources say about {concept_node['label']}"
    )

    # Verify memory graph recorded the EXPLORED interaction
    mem_graph = await client.get("/api/v1/knowledge/graph?graph_id=memory", headers=headers)
    assert mem_graph.status_code == 200
    assert any(e["relationship"] == "EXPLORED" for e in mem_graph.json()["edges"])

    # 5. Send the MindMap exploration prompt directly to Research Chat SSE
    monkeypatch.setattr(
        nodes,
        "grader_llm",
        ScriptedChatLLM(
            lambda _m: json.dumps({"sufficient": True, "reason": "ok", "action": "answer"})
        ),
    )
    monkeypatch.setattr(
        nodes,
        "llm",
        ScriptedChatLLM(
            lambda _m: (
                "Hybrid retrieval combines pgvector dense vector embeddings with Neo4j knowledge "
                "graph MindMaps across the sources [1][2]."
            )
        ),
    )
    chat_res = await client.post(
        f"/api/v1/chat/sessions/{session_id}/chat",
        json={"content": explore_data["prompt"]},
        headers=headers,
    )
    assert chat_res.status_code == 200
    done = parse_sse_events(chat_res.text)[-1]
    assert done["done"] is True
    assert len(done["citations"]) >= 1

    # 6. Trigger background relation re-extraction over all indexed sources
    reextract_res = await client.post("/api/v1/knowledge/graph/reextract", headers=headers)
    assert reextract_res.status_code == 200
    assert reextract_res.json()["queued"] == 2
