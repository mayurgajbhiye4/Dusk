"""Integration tests for the [ingestion -> chat -> mindMap] workflow and feedback loop."""

from __future__ import annotations

import json

from langchain_core.messages import HumanMessage
from sqlalchemy import select

from app.agent import nodes
from app.db.models.chat_message import MessageRole
from app.db.models.message_citation import MessageCitation
from app.db.models.session_memory import SessionMemory
from app.db.models.source import SourceStatus, SourceType
from app.db.models.source_chunk import SourceChunk
from app.graph.mindmap import build_mindmap_prompt, build_mindmaps_from_graph
from app.memory.store import UserMemoryStore
from app.schemas.chat import ChatMessageCreate
from app.schemas.sessions import SessionCreate
from app.schemas.sources import SourceCreate
from app.services.chat_service import get_session_messages, stream_chat_response
from app.services.search_service import search_everything
from app.services.session_service import add_source_to_session, create_session, get_session_sources
from app.services.source_service import create_source, create_uploaded_source
from tests.pipeline_harness import (
    ScriptedChatLLM,
    drain_background_graph_tasks,
    install_mock_external_sources,
    make_docx_bytes,
    make_pdf_bytes,
)


async def test_integrated_ingestion_to_chat_to_mindmap_and_exploration_feedback_loop(
    pg_db,
    embed_client,
    knowledge_graph,
    monkeypatch,
):
    """End-to-end service integration:
    1. Ingest multiple source types (PDF, Markdown, DOCX, Web URL) into a research session
    2. Verify pgvector chunks + cross-document Neo4j entity deduplication
    3. Stream grounded Chat synthesis with citations, evidence quotes, relations, threads, and session memory
    4. Generate session-scoped MindMaps from the extracted graph
    5. Explore a MindMap entity and run a follow-up Chat turn that incorporates both graph & session memory
    """
    db, user = pg_db
    install_mock_external_sources(
        monkeypatch,
        web_pages={
            "https://research.example.org/hybrid-rag": (
                "<html><head><title>Hybrid Retrieval Systems</title></head>"
                "<body><p>Hybrid retrieval combines pgvector dense vector embeddings with "
                "lexical IDF keyword scoring and Corrective RAG evidence grading.</p></body></html>"
            )
        },
    )

    # 1. Create research session
    session = await create_session(db, SessionCreate(title="New Session"), user.id)
    assert session is not None

    # 2. Ingest PDF, Markdown, DOCX, and Web sources and attach to session
    pdf_source = await create_uploaded_source(
        db,
        data=make_pdf_bytes(
            "Scaled dot-product attention outperforms recurrent architectures on long sequences.\n"
            "Scaled dot-product attention enables contextual vector embeddings in pgvector."
        ),
        filename="attention_vectors.pdf",
        content_type="application/pdf",
        user_id=user.id,
        title="Attention and Vector Indexing",
    )
    md_source = await create_uploaded_source(
        db,
        data=(
            b"# Knowledge Graph MindMap Architecture\n\n"
            b"Hybrid retrieval combines pgvector vector embeddings with Neo4j knowledge graph traversal.\n"
            b"Neo4j knowledge graph relationships build hierarchical MindMaps for multi-hop discovery.\n"
        ),
        filename="kg_mindmaps.md",
        content_type="text/markdown",
        user_id=user.id,
    )
    docx_source = await create_uploaded_source(
        db,
        data=make_docx_bytes(
            "Corrective RAG Evaluation",
            [
                "Corrective RAG applies evidence grading to hybrid retrieval passages.",
                "Faithfulness metric verifies every inline citation against retrieved chunks.",
            ],
        ),
        filename="crag_eval.docx",
        content_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        user_id=user.id,
    )
    web_source = await create_source(
        db,
        SourceCreate(url="https://research.example.org/hybrid-rag"),
        user.id,
    )

    for src in (pdf_source, md_source, docx_source, web_source):
        assert src.status == SourceStatus.indexed
        assert src.metadata_.get("chunk_count", 0) >= 1
        added = await add_source_to_session(db, session.id, src.id, user.id)
        assert added is True

    assert pdf_source.source_type == SourceType.pdf
    assert md_source.source_type == SourceType.markdown
    assert docx_source.source_type == SourceType.docx
    assert web_source.source_type == SourceType.website

    await drain_background_graph_tasks()

    # Verify chunks + 768-dim vectors persisted in PostgreSQL
    chunk_rows = (
        (
            await db.execute(
                select(SourceChunk).where(
                    SourceChunk.source_id.in_(
                        [pdf_source.id, md_source.id, docx_source.id, web_source.id]
                    )
                )
            )
        )
        .scalars()
        .all()
    )
    assert len(chunk_rows) >= 4
    assert all(c.embedding is not None and len(c.embedding) == 768 for c in chunk_rows)

    session_sources = await get_session_sources(db, session.id, user.id)
    assert session_sources is not None
    assert len(session_sources) == 4

    # 3. Configure deterministic grader + answer generator that inspects retrieved context
    grader = ScriptedChatLLM(
        lambda _msgs: json.dumps(
            {
                "sufficient": True,
                "reason": "Retrieved sources cover hybrid retrieval, attention, and MindMaps.",
                "action": "answer",
                "queries": [],
                "drop": [],
            }
        )
    )
    captured_system_prompts: list[str] = []

    def answer_responder(messages):
        sys_text = str(messages[0].content)
        captured_system_prompts.append(sys_text)
        return (
            "Hybrid retrieval combines pgvector vector embeddings with lexical IDF keyword scoring "
            "and Neo4j knowledge graph traversal [1][2].\n\n"
            "- Scaled dot-product attention outperforms recurrent architectures on long sequences [2].\n"
            "- Corrective RAG applies evidence grading before synthesis [3].\n"
            f"{nodes.FOLLOW_UPS_MARKER}\n"
            "TITLE | Hybrid RAG and MindMap Synthesis\n"
            "REL | R1 | connects vector embeddings to hybrid retrieval\n"
            "GAP | Latency benchmarks across graph depths are omitted | How does graph hop depth impact query latency?\n"
            "DEEPER | Hybrid Retrieval | How are IDF weights combined with pgvector similarity?\n"
        )

    answer_llm = ScriptedChatLLM(answer_responder)
    monkeypatch.setattr(nodes, "grader_llm", grader)
    monkeypatch.setattr(nodes, "llm", answer_llm)

    # Execute Turn 1 via SSE chat service
    question_1 = (
        "How do hybrid retrieval with pgvector and IDF scoring, scaled dot-product attention, "
        "and Neo4j knowledge graph MindMaps work together?"
    )
    sse_events_1 = [
        json.loads(frame[len("data: ") :])
        async for frame in stream_chat_response(
            db,
            session.id,
            ChatMessageCreate(content=question_1),
            user.id,
        )
    ]

    # Verify SSE event progression
    stages = [e.get("stage") for e in sse_events_1 if e.get("status") == "step"]
    assert "retrieve" in stages
    assert "generate" in stages
    search_events = [e for e in sse_events_1 if e.get("status") == "search"]
    assert len(search_events) >= 1
    assert search_events[0]["found"] >= 3

    done_1 = sse_events_1[-1]
    assert done_1["done"] is True
    assert len(done_1["citations"]) >= 2
    assert len(done_1["suggestions"]) == 2
    assert done_1["extras"] is not None
    assert done_1["extras"]["threads"][0]["kind"] == "gap"

    # Verify DB persistence of messages, citations, and session memory
    stored_msgs = await get_session_messages(db, session.id, user.id)
    assert [m.role for m in stored_msgs] == [MessageRole.user, MessageRole.assistant]
    assistant_msg_1 = stored_msgs[1]
    assert "**References**" in assistant_msg_1.content
    stored_citations = (
        (
            await db.execute(
                select(MessageCitation).where(MessageCitation.message_id == assistant_msg_1.id)
            )
        )
        .scalars()
        .all()
    )
    assert len(stored_citations) == len(done_1["citations"])

    stored_memories = (
        (await db.execute(select(SessionMemory).where(SessionMemory.session_id == session.id)))
        .scalars()
        .all()
    )
    assert len(stored_memories) == 1
    assert stored_memories[0].content.startswith("Q: How do hybrid retrieval")

    # 4. Generate MindMaps from the user's knowledge graph scoped to the session's sources
    raw_graph = knowledge_graph.get_graph_by_id(str(user.id), "universal")
    session_sids = {str(s.id) for s in (pdf_source, md_source, docx_source, web_source)}
    mindmaps = build_mindmaps_from_graph(
        raw_graph["nodes"],
        raw_graph["edges"],
        source_ids=session_sids,
    )
    assert len(mindmaps) >= 4

    # Cross-document entity resolution merged `pgvector` across PDF, Markdown, and Web sources!
    pgvector_maps = [
        m for m in mindmaps if "pgvector" in (m["source_label"].lower(), m["target_label"].lower())
    ]
    assert pgvector_maps, "Expected MindMaps involving shared concept 'pgvector'"
    top_map = pgvector_maps[0]
    assert len(top_map["source_ids"]) >= 2
    assert top_map["concept_count"] >= 2
    assert top_map["root"]["kind"] == "root"
    assert len(top_map["root"]["children"]) == 2

    # 5. Explore a MindMap concept and feed its contextual prompt back into Chat Turn 2
    explored_branch = top_map["root"]["children"][0]
    store = UserMemoryStore(str(user.id))
    store.record_interaction(
        action="EXPLORED",
        target_node_id=explored_branch["entity_id"],
        target_label=explored_branch["label"],
        target_type=explored_branch["entity_type"],
    )
    followup_prompt = build_mindmap_prompt(explored_branch["label"], top_map["root"]["label"])
    assert "Discuss what these sources say about" in followup_prompt

    sse_events_2 = [
        json.loads(frame[len("data: ") :])
        async for frame in stream_chat_response(
            db,
            session.id,
            ChatMessageCreate(content=followup_prompt),
            user.id,
        )
    ]
    assert sse_events_2[-1]["done"] is True

    # Turn 2 system prompt must include BOTH the explored MindMap entity memory AND Turn 1 session memory!
    turn_2_sys_prompt = captured_system_prompts[-1]
    assert "=== USER CONTEXT" in turn_2_sys_prompt
    assert f"User explored: '{explored_branch['label']}'" in turn_2_sys_prompt
    assert "Q: How do hybrid retrieval" in turn_2_sys_prompt
    # Prior conversation history was also passed to the LLM
    assert any(
        isinstance(m, HumanMessage) and m.content == question_1 for m in answer_llm.calls[-1]
    )


async def test_universal_search_integrates_postgres_sessions_sources_and_graph_entities(
    pg_db,
    embed_client,
    knowledge_graph,
):
    """Verify universal search concurrently aggregates Postgres sessions/sources and Graph entities/relations."""
    db, user = pg_db

    source = await create_uploaded_source(
        db,
        data=(
            b"# Hybrid Retrieval Design\n\n"
            b"Hybrid retrieval combines pgvector embeddings with lexical IDF keyword scoring.\n"
        ),
        filename="hybrid_design.md",
        content_type="text/markdown",
        user_id=user.id,
        title="Hybrid Retrieval Architecture",
    )
    await drain_background_graph_tasks()

    session = await create_session(
        db,
        SessionCreate(title="Hybrid Retrieval Deep Dive", source_ids=[source.id]),
        user.id,
    )
    assert session is not None

    results = await search_everything(db, user.id, "Hybrid", limit=10)
    assert results.query == "Hybrid"
    assert results.graph_available is True
    assert any(s.id == session.id for s in results.sessions)
    assert any(src.id == source.id for src in results.sources)
    assert any("hybrid" in e.label.lower() for e in results.entities)
    assert any(
        "hybrid" in r.source.label.lower() or "hybrid" in r.target.label.lower()
        for r in results.relations
    )
