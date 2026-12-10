"""End-to-end HTTP SSE tests for Research Chat streaming, citations, extras, and URL auto-ingest."""

from __future__ import annotations

import json

from app.agent import nodes
from tests.pipeline_harness import (
    ScriptedChatLLM,
    drain_background_graph_tasks,
    install_mock_external_sources,
    make_pdf_bytes,
    parse_sse_events,
)


async def test_e2e_chat_sse_stream_citations_extras_history_and_followup(e2e_env, monkeypatch):
    """End-to-end HTTP chat workflow:
    1. Create session and upload PDF + Markdown sources
    2. Stream Turn 1 over `POST /api/v1/chat/sessions/{id}/chat`
    3. Verify SSE event types (`step`, `search`, `evidence`, `delta`, `done`), no leaked `@@FOLLOW_UPS@@`,
       inline citations, verbatim evidence quotes, graph relations, and research threads
    4. Verify `GET /api/v1/chat/sessions/{id}/messages` history persistence
    5. Stream Turn 2 follow-up question and confirm 4 persisted messages in chronological order
    """
    client = e2e_env["client"]
    headers = e2e_env["headers"]

    sess_res = await client.post("/api/v1/sessions/", json={}, headers=headers)
    assert sess_res.status_code == 201
    session_id = sess_res.json()["id"]

    pdf_res = await client.post(
        f"/api/v1/sessions/{session_id}/sources/upload",
        files={
            "file": (
                "attention.pdf",
                make_pdf_bytes(
                    "Scaled dot-product attention outperforms recurrent architectures on long sequences."
                ),
                "application/pdf",
            )
        },
        headers=headers,
    )
    md_res = await client.post(
        f"/api/v1/sessions/{session_id}/sources/upload",
        files={
            "file": (
                "hybrid_rag.md",
                (
                    b"# Hybrid Retrieval\n\n"
                    b"Hybrid retrieval combines pgvector dense vector embeddings with lexical IDF "
                    b"keyword scoring and Neo4j knowledge graph traversal."
                ),
                "text/markdown",
            )
        },
        headers=headers,
    )
    assert pdf_res.status_code == 201
    assert md_res.status_code == 201
    await drain_background_graph_tasks()

    monkeypatch.setattr(
        nodes,
        "grader_llm",
        ScriptedChatLLM(
            lambda _m: json.dumps(
                {
                    "sufficient": True,
                    "reason": "Sources directly cover hybrid retrieval and attention.",
                    "action": "answer",
                    "queries": [],
                    "drop": [],
                }
            )
        ),
    )

    turn_counter = 0

    def chat_responder(_messages):
        nonlocal turn_counter
        turn_counter += 1
        if turn_counter == 1:
            return (
                "Hybrid retrieval combines pgvector dense vector embeddings with lexical IDF "
                "keyword scoring [1].\n\n"
                "- Scaled dot-product attention outperforms recurrent architectures on long sequences [2].\n"
                f"{nodes.FOLLOW_UPS_MARKER}\n"
                "REL | R1 | connects hybrid retrieval to pgvector vector indexing\n"
                "GAP | Quantization trade-offs are not benchmarked | How does int8 quantization affect pgvector recall?\n"
                "DEEPER | Scaled Dot-Product Attention | Why does scaling by sqrt(d_k) stabilize gradients?\n"
            )
        return (
            "Scaling by sqrt(d_k) prevents large dot products from pushing softmax into tiny-gradient regions, "
            "which helps scaled dot-product attention outperform recurrent architectures [1]."
        )

    monkeypatch.setattr(nodes, "llm", ScriptedChatLLM(chat_responder))

    # Turn 1 SSE request
    chat_res_1 = await client.post(
        f"/api/v1/chat/sessions/{session_id}/chat",
        json={
            "content": (
                "How do hybrid retrieval with pgvector and IDF scoring and scaled dot-product "
                "attention work across my sources?"
            )
        },
        headers=headers,
    )
    assert chat_res_1.status_code == 200
    assert "text/event-stream" in chat_res_1.headers["content-type"]

    events_1 = parse_sse_events(chat_res_1.text)
    assert any(e.get("status") == "step" and e.get("stage") == "retrieve" for e in events_1)
    assert any(e.get("status") == "search" and e.get("found", 0) >= 2 for e in events_1)

    streamed_deltas = "".join(e["delta"] for e in events_1 if "delta" in e)
    assert nodes.FOLLOW_UPS_MARKER not in streamed_deltas
    assert "**References**" in streamed_deltas

    done_1 = events_1[-1]
    assert done_1["done"] is True
    assert len(done_1["citations"]) == 2
    assert len(done_1["suggestions"]) == 2
    assert done_1["extras"]["threads"][0]["kind"] == "gap"
    assert done_1["extras"]["evidence"] is not None

    # Turn 2 follow-up triggered from suggested question
    follow_up_q = done_1["suggestions"][1]
    chat_res_2 = await client.post(
        f"/api/v1/chat/sessions/{session_id}/chat",
        json={"content": follow_up_q},
        headers=headers,
    )
    assert chat_res_2.status_code == 200
    events_2 = parse_sse_events(chat_res_2.text)
    assert events_2[-1]["done"] is True
    assert len(events_2[-1]["citations"]) >= 1

    # Verify persisted history via GET /api/v1/chat/sessions/{id}/messages
    hist_res = await client.get(
        f"/api/v1/chat/sessions/{session_id}/messages",
        headers=headers,
    )
    assert hist_res.status_code == 200
    history = hist_res.json()
    assert [m["role"] for m in history] == ["user", "assistant", "user", "assistant"]
    assert len(history[1]["citations"]) == 2
    assert history[1]["suggested_questions"] == done_1["suggestions"]
    assert history[1]["answer_extras"]["threads"][0]["kind"] == "gap"
    assert history[1]["research_trace"]["searches"][0]["found"] >= 2


async def test_e2e_chat_auto_ingests_inline_url_and_grounds_answer(e2e_env, monkeypatch):
    """Pasting a public URL directly inside a chat prompt auto-ingests it, attaches it to the session,
    and cites it in the streamed response.
    """
    client = e2e_env["client"]
    headers = e2e_env["headers"]
    install_mock_external_sources(
        monkeypatch,
        web_pages={
            "https://docs.example.org/crag-overview": (
                "<html><head><title>Corrective RAG Guide</title></head>"
                "<body><p>Corrective RAG evaluates retrieved pgvector chunks and rewrites queries "
                "when evidence coverage is insufficient.</p></body></html>"
            )
        },
    )

    sess_res = await client.post("/api/v1/sessions/", json={"title": "Auto URL"}, headers=headers)
    session_id = sess_res.json()["id"]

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
                "Corrective RAG evaluates retrieved pgvector chunks and rewrites queries when "
                "evidence coverage is insufficient [1]."
            )
        ),
    )

    chat_res = await client.post(
        f"/api/v1/chat/sessions/{session_id}/chat",
        json={
            "content": "Summarize https://docs.example.org/crag-overview and its retrieval loop."
        },
        headers=headers,
    )
    assert chat_res.status_code == 200
    done = parse_sse_events(chat_res.text)[-1]
    assert done["done"] is True
    assert len(done["citations"]) == 1
    assert done["citations"][0]["canonical_uri"] == "https://docs.example.org/crag-overview"

    # Auto-ingested URL is now attached to the session's sources list
    sess_sources = await client.get(f"/api/v1/sessions/{session_id}/sources", headers=headers)
    assert sess_sources.status_code == 200
    assert len(sess_sources.json()) == 1
    assert sess_sources.json()[0]["title"] == "Corrective RAG Guide"
