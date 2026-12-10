"""Full end-to-end AI pipeline integration tests:
ingestion -> chunking -> embedding (& cache) -> hybrid retrieval (pgvector + lexical ILIKE + regex IDF
+ session/graph boosts + cross-encoder reranking + diversification) -> corrective RAG evidence grading
& query-rewrite retry loop -> answer generation -> deterministic citations & verbatim evidence quotes -> MindMap.
"""

from __future__ import annotations

import json

from langchain_core.messages import HumanMessage

from app.agent import nodes
from app.agent.graph import build_graph
from app.core.config import settings
from app.graph.mindmap import build_mindmaps_from_graph
from app.schemas.sessions import SessionCreate
from app.services import embedding_service
from app.services.chat_service import (
    build_answer_extras,
    build_references_markdown,
    format_citations,
)
from app.services.session_service import create_session
from app.services.source_service import create_uploaded_source
from tests.pipeline_harness import (
    ScriptedChatLLM,
    drain_background_graph_tasks,
    make_pdf_bytes,
)


async def test_full_ai_pipeline_end_to_end_with_hybrid_retrieval_reranking_and_citations(
    pg_db,
    embed_client,
    knowledge_graph,
    monkeypatch,
):
    """Exercises every AI pipeline stage integrated together against real PostgreSQL + pgvector."""
    db, user = pg_db
    monkeypatch.setattr(settings, "RAG_RERANK_ENABLED", True)
    monkeypatch.setattr(settings, "RAG_MAX_CHUNKS_PER_SOURCE", 2)
    monkeypatch.setattr(settings, "CHAT_SKIP_STRONG_FIRST_PASS", False)

    # 1. Multi-chunk primary source (> 2,500 chars so chunk_text produces multiple overlapping chunks)
    long_hybrid_doc = (
        "# Multi-Stage Hybrid Retrieval Systems\n\n"
        + (
            "Hybrid retrieval combines pgvector dense vector embeddings with lexical IDF keyword scoring "
            "to capture semantic meaning alongside exact technical identifiers. " * 12
        )
        + "\n\n"
        + (
            "Scaled dot-product attention enables high-throughput sequence representations that outperform "
            "recurrent architectures across long document contexts. " * 12
        )
    )
    primary_src = await create_uploaded_source(
        db,
        data=long_hybrid_doc.encode("utf-8"),
        filename="hybrid_systems.md",
        content_type="text/markdown",
        user_id=user.id,
        title="Multi-Stage Hybrid Retrieval Systems",
    )
    assert primary_src.metadata_["chunk_count"] >= 2

    # 2. Exact rare-keyword library source (not attached to session; discovered via library hybrid search + graph)
    rare_kw_src = await create_uploaded_source(
        db,
        data=make_pdf_bytes(
            "Neo4j knowledge graph traversal links entities across documents for Hierarchical MindMaps.\n"
            "The calibration constant CRAG_TAU_77 governs lexical IDF keyword scoring thresholds."
        ),
        filename="graph_calibration.pdf",
        content_type="application/pdf",
        user_id=user.id,
        title="Graph Calibration and CRAG_TAU_77",
    )

    # 3. Off-topic distractor source in the same user's library (must be filtered out)
    distractor_src = await create_uploaded_source(
        db,
        data=(
            b"Artisan sourdough bread baking relies on wild yeast fermentation, hydration ratios, "
            b"stone oven steam injection, and crust caramelization."
        ),
        filename="sourdough_baking.txt",
        content_type="text/plain",
        user_id=user.id,
        title="Artisan Sourdough Baking",
    )

    await drain_background_graph_tasks()

    # Attach ONLY primary_src to the session so rare_kw_src is retrieved via graph/library boost
    session = await create_session(
        db,
        SessionCreate(title="Pipeline Integration", source_ids=[primary_src.id]),
        user.id,
    )
    assert session is not None

    # Wire deterministic cross-encoder reranker logits favoring CRAG_TAU_77 and pgvector passages
    rerank_calls: list[tuple[str, int]] = []

    def deterministic_rerank(query: str, texts: list[str]) -> list[float]:
        rerank_calls.append((query, len(texts)))
        scores: list[float] = []
        for t in texts:
            tl = t.lower()
            if "crag_tau_77" in tl:
                scores.append(5.5)
            elif "pgvector" in tl or "attention" in tl:
                scores.append(3.5)
            else:
                scores.append(-4.0)
        return scores

    monkeypatch.setattr(nodes.reranker, "score_texts", deterministic_rerank)

    grader = ScriptedChatLLM(
        lambda _msgs: json.dumps(
            {
                "sufficient": True,
                "reason": "Both hybrid retrieval and CRAG_TAU_77 graph calibration are present.",
                "action": "answer",
                "queries": [],
                "drop": [],
            }
        )
    )

    def synthesize_answer(messages):
        sys_prompt = str(messages[0].content)
        # Inspect numbered sources in the generated prompt to cite library + graph deterministically
        assert "=== RETRIEVED SOURCES ===" in sys_prompt
        assert "Artisan Sourdough Baking" not in sys_prompt
        return (
            "Hybrid retrieval combines pgvector dense vector embeddings with lexical IDF keyword scoring, "
            "using calibration constant CRAG_TAU_77 for threshold control [1][2].\n\n"
            "- Scaled dot-product attention enables sequence representations that outperform recurrent architectures [1][2].\n"
            "- Neo4j knowledge graph traversal links entities across documents for Hierarchical MindMaps [3].\n"
            f"{nodes.FOLLOW_UPS_MARKER}\n"
            "REL | R1 | connects hybrid retrieval to pgvector embeddings\n"
            "DEEPER | Lexical IDF Scoring | How does CRAG_TAU_77 interact with rare keyword weights?\n"
        )

    monkeypatch.setattr(nodes, "grader_llm", grader)
    monkeypatch.setattr(nodes, "llm", ScriptedChatLLM(synthesize_answer))

    # Execute compiled LangGraph workflow end-to-end
    query = (
        "How does hybrid retrieval with pgvector and CRAG_TAU_77 lexical IDF scoring "
        "connect with Neo4j knowledge graph MindMaps?"
    )
    embed_calls_before = embed_client.models.embed_content.call_count

    workflow = build_graph()
    final_state = await workflow.ainvoke(
        {
            "session_id": str(session.id),
            "user_id": str(user.id),
            "messages": [HumanMessage(content=query)],
            "question": query,
            "source_ids": [str(primary_src.id)],
            "needs_session_title": False,
        },
        config={"configurable": {"db": db}},
    )

    embed_calls_after_first = embed_client.models.embed_content.call_count
    assert embed_calls_after_first == embed_calls_before + 1  # Query embedded once

    # Verify query embedding LRU cache hit on immediate re-embed of the same query
    await embedding_service.generate_embeddings([query], user_id=str(user.id))
    assert embed_client.models.embed_content.call_count == embed_calls_after_first

    # Verify hybrid retrieval + reranking + per-source cap + off-topic exclusion
    retrieved_chunks = final_state["retrieved_chunks"]
    assert len(retrieved_chunks) >= 2
    retrieved_sids = {c["source_id"] for c in retrieved_chunks}
    assert str(primary_src.id) in retrieved_sids
    assert str(rare_kw_src.id) in retrieved_sids
    assert str(distractor_src.id) not in retrieved_sids
    assert len(rerank_calls) == 1
    assert all("rerank_score" in c for c in retrieved_chunks)

    # Per-source diversification cap (RAG_MAX_CHUNKS_PER_SOURCE = 2) enforced
    primary_chunks = [c for c in retrieved_chunks if c["source_id"] == str(primary_src.id)]
    assert len(primary_chunks) <= 2
    assert all(c["retrieved_via"] == "session" for c in primary_chunks)

    rare_chunks = [c for c in retrieved_chunks if c["source_id"] == str(rare_kw_src.id)]
    assert rare_chunks[0]["retrieved_via"] in ("graph", "library")

    # Verify knowledge graph evidence & numbered relations
    graph_ev = final_state["graph_evidence"]
    assert len(graph_ev["entities"]) >= 2
    assert len(graph_ev["relations"]) >= 1

    # Verify answer generation, citations, evidence quotes, relations, and references markdown
    answer_text = final_state["messages"][-1].content
    assert nodes.FOLLOW_UPS_MARKER not in answer_text
    citations = format_citations(final_state["citations"])
    assert len(citations) == 3
    cited_types = {c["source_type"] for c in citations}
    assert "graph" in cited_types  # [3] cites KNOWLEDGE GRAPH source

    # Verbatim zero-LLM evidence quotes extracted from library chunks
    evidence = final_state["evidence"]
    assert len(evidence["claims"]) >= 2
    assert any("CRAG_TAU_77" in c["quote"] or "pgvector" in c["quote"] for c in evidence["claims"])

    extras = build_answer_extras(
        evidence, final_state["relations"], final_state["threads"], citations
    )
    assert extras is not None
    assert extras["evidence"] is not None
    assert len(extras["relations"]) == 1
    assert extras["relations"][0]["id"] == "R1"
    assert extras["threads"][0]["concept"] == "Lexical IDF Scoring"

    refs_md = build_references_markdown(citations)
    assert "Multi-Stage Hybrid Retrieval Systems" in refs_md
    assert "Graph Calibration and CRAG_TAU_77" in refs_md

    # Verify MindMap generation across all user sources
    full_graph = knowledge_graph.get_graph_by_id(str(user.id), "universal")
    mindmaps = build_mindmaps_from_graph(full_graph["nodes"], full_graph["edges"])
    assert len(mindmaps) >= 3
    all_mm_sources = {sid for mm in mindmaps for sid in mm["source_ids"]}
    assert str(primary_src.id) in all_mm_sources
    assert str(rare_kw_src.id) in all_mm_sources


async def test_corrective_rag_drops_off_topic_source_rewrites_query_and_merges_retry_evidence(
    pg_db,
    embed_client,
    knowledge_graph,
    monkeypatch,
):
    """Tests Corrective RAG's multi-hop retry loop integrated with PostgreSQL pgvector:
    Pass 1 -> grader drops off-topic source & rewrites query -> Pass 2 retrieves target source -> generate.
    """
    db, user = pg_db
    monkeypatch.setattr(settings, "CHAT_SKIP_STRONG_FIRST_PASS", False)
    monkeypatch.setattr(settings, "CHAT_GRADE_FIRST_PASS", True)
    monkeypatch.setattr(settings, "CHAT_MAX_RETRIEVAL_RETRIES", 2)

    # Source A: attached to session, discusses Python packaging only (tangential to attention math)
    tangential_src = await create_uploaded_source(
        db,
        data=(
            b"Python setup.py packaging metadata defines module entry points and setuptools wheels "
            b"for repository distribution."
        ),
        filename="packaging_notes.txt",
        content_type="text/plain",
        user_id=user.id,
        title="Python Packaging Notes",
    )
    # Source B: in library, discusses scaled dot-product attention & pgvector embeddings
    target_src = await create_uploaded_source(
        db,
        data=(
            b"Scaled dot-product attention divides query-key products by sqrt(d_k) and outperforms "
            b"recurrent architectures while powering pgvector dense vector embeddings."
        ),
        filename="attention_mechanism.md",
        content_type="text/markdown",
        user_id=user.id,
        title="Scaled Dot-Product Attention Mechanism",
    )
    await drain_background_graph_tasks()

    session = await create_session(
        db,
        SessionCreate(title="CRAG Retry Test", source_ids=[tangential_src.id]),
        user.id,
    )
    assert session is not None

    grader_attempt = 0

    def scripted_grader(_messages):
        nonlocal grader_attempt
        grader_attempt += 1
        if grader_attempt == 1:
            # Drop [1] (Python Packaging Notes) and rewrite query to find attention mechanism
            return json.dumps(
                {
                    "sufficient": False,
                    "reason": "Packaging notes are off-topic for attention scaling.",
                    "action": "library",
                    "queries": ["scaled dot-product attention recurrent architectures pgvector"],
                    "drop": [1],
                }
            )
        return json.dumps(
            {
                "sufficient": True,
                "reason": "Found direct evidence on scaled dot-product attention.",
                "action": "answer",
                "queries": [],
                "drop": [],
            }
        )

    captured_prompts: list[str] = []

    def scripted_generator(messages):
        captured_prompts.append(str(messages[0].content))
        return "Scaled dot-product attention divides query-key products by sqrt(d_k) and outperforms recurrent architectures [1]."

    monkeypatch.setattr(nodes, "grader_llm", ScriptedChatLLM(scripted_grader))
    monkeypatch.setattr(nodes, "llm", ScriptedChatLLM(scripted_generator))

    # Start with a query focused on packaging so Pass 1 finds tangential_src, then grader pivots to target_src
    initial_q = "How does our setup.py package implement attention scaling?"
    workflow = build_graph()
    final_state = await workflow.ainvoke(
        {
            "session_id": str(session.id),
            "user_id": str(user.id),
            "messages": [HumanMessage(content=initial_q)],
            "question": initial_q,
            "source_ids": [str(tangential_src.id)],
        },
        config={"configurable": {"db": db}},
    )

    assert grader_attempt == 2
    assert final_state["retrieval_attempts"] == 1
    assert str(tangential_src.id) in final_state["rejected"]
    assert len(final_state["searched"]) == 2
    assert final_state["searched"][1]["query"] == (
        "scaled dot-product attention recurrent architectures pgvector"
    )

    # Rejected source stays dropped; rewritten search brought in target_src
    final_sids = {c["source_id"] for c in final_state["retrieved_chunks"]}
    assert str(tangential_src.id) not in final_sids
    assert str(target_src.id) in final_sids
    assert final_state["citations"][0]["source_id"] == str(target_src.id)
    assert "searched again. Searches run:" in captured_prompts[0]


async def test_retrieval_service_hybrid_search_rerank_and_token_packing(
    pg_db,
    embed_client,
    knowledge_graph,
    monkeypatch,
):
    """Integration test for `RetrievalService.search` over pgvector chunks + Neo4j graph nodes + reranker."""
    from app.services.retrieval_service import RetrievalService

    db, user = pg_db
    await create_uploaded_source(
        db,
        data=(
            b"Hybrid retrieval combines pgvector dense vector embeddings with lexical IDF keyword scoring "
            b"and Neo4j knowledge graph traversal."
        ),
        filename="retrieval_service_doc.md",
        content_type="text/markdown",
        user_id=user.id,
        title="Retrieval Service Spec",
    )
    await drain_background_graph_tasks()

    monkeypatch.setattr(
        "app.services.retrieval_service.reranker.rerank",
        lambda _q, docs, top_k=5: [
            {**d, "rerank_score": 0.95 - idx * 0.05} for idx, d in enumerate(docs[:top_k])
        ],
    )

    service = RetrievalService(db)
    result = await service.search(
        workspace_id=user.id,
        query="pgvector hybrid retrieval and knowledge graph",
        top_k=4,
        max_tokens=4000,
    )
    assert len(result.chunks) >= 2
    assert any(c.source_type == "markdown" for c in result.chunks)
    assert any(c.source_type == "graph" for c in result.chunks)
    assert "--- Source [1]:" in result.packed_context
    assert result.total_tokens > 0


async def test_stream_line_limiter_prunes_citations_and_extras_dropped_past_line_cap(
    pg_db,
    embed_client,
    knowledge_graph,
    monkeypatch,
):
    """When `AnswerLineLimiter` trims a runaway answer, citations & evidence quotes only cited in
    trimmed lines are pruned before persisting `ChatMessage` and `MessageCitation`.
    """
    from app.schemas.chat import ChatMessageCreate
    from app.services.chat_service import stream_chat_response

    db, user = pg_db
    monkeypatch.setattr(settings, "CHAT_MAX_ANSWER_LINES", 2)

    src1 = await create_uploaded_source(
        db,
        data=b"Hybrid retrieval combines pgvector dense vector embeddings with lexical IDF scoring.",
        filename="src1.txt",
        content_type="text/plain",
        user_id=user.id,
        title="Source One",
    )
    src2 = await create_uploaded_source(
        db,
        data=b"Scaled dot-product attention outperforms recurrent architectures on long contexts.",
        filename="src2.txt",
        content_type="text/plain",
        user_id=user.id,
        title="Source Two",
    )
    await drain_background_graph_tasks()

    session = await create_session(
        db,
        SessionCreate(title="Limiter Test", source_ids=[src1.id, src2.id]),
        user.id,
    )
    assert session is not None

    monkeypatch.setattr(
        nodes,
        "grader_llm",
        ScriptedChatLLM(
            lambda _m: json.dumps({"sufficient": True, "reason": "ok", "action": "answer"})
        ),
    )
    # Line 1 cites [1], Line 2 is blank, Line 3 cites [2] (which gets cut off by CHAT_MAX_ANSWER_LINES=2)
    monkeypatch.setattr(
        nodes,
        "llm",
        ScriptedChatLLM(
            lambda _m: (
                "Hybrid retrieval combines pgvector dense vector embeddings with IDF scoring [1].\n"
                "Second kept line without new citation.\n"
                "- Trimmed third line citing attention [2].\n"
            )
        ),
    )

    events = [
        json.loads(frame[len("data: ") :])
        async for frame in stream_chat_response(
            db,
            session.id,
            ChatMessageCreate(content="Compare hybrid retrieval pgvector and scaled attention"),
            user.id,
        )
    ]
    done = events[-1]
    assert done["done"] is True
    assert "*Answer trimmed to the 2-line limit.*" in done["content"]
    # Only citation [1] survives in the kept 2 lines; [2] was on line 3 and is pruned!
    assert [c["citation_index"] for c in done["citations"]] == [1]
