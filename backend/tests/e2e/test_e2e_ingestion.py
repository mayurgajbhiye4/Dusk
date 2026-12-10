"""End-to-end HTTP tests for source ingestion across all 7 supported source formats."""

from __future__ import annotations

from tests.pipeline_harness import (
    drain_background_graph_tasks,
    install_mock_external_sources,
    make_docx_bytes,
    make_pdf_bytes,
)


async def test_e2e_ingest_all_seven_source_types_into_session(e2e_env, monkeypatch):
    """Ingests one of every supported source type over HTTP into a session:
    1. Web page (`website`)
    2. GitHub repository (`github`)
    3. YouTube video (`youtube`)
    4. PDF upload (`pdf`)
    5. Word DOCX upload (`docx`)
    6. Plain text upload (`txt`)
    7. Markdown upload (`markdown`)
    Verifies indexing status, chunk_count serialization, library counts by kind, session attachment,
    session title auto-derivation, and deduplication on repeat upload/link.
    """
    client = e2e_env["client"]
    headers = e2e_env["headers"]

    recorded_http = install_mock_external_sources(
        monkeypatch,
        web_pages={
            "https://en.wikipedia.org/wiki/Retrieval-augmented_generation": (
                "<html><head><title>Retrieval-augmented generation - Wikipedia</title></head>"
                "<body><main><p>Retrieval-augmented generation combines pgvector dense vector "
                "embeddings with lexical IDF keyword scoring for grounded synthesis.</p></main></body></html>"
            )
        },
    )

    # Create a fresh research session
    sess_res = await client.post("/api/v1/sessions/", json={}, headers=headers)
    assert sess_res.status_code == 201, sess_res.text
    session_id = sess_res.json()["id"]

    # 1. Web page
    web_res = await client.post(
        f"/api/v1/sessions/{session_id}/sources",
        json={"url": "https://en.wikipedia.org/wiki/Retrieval-augmented_generation"},
        headers=headers,
    )
    assert web_res.status_code == 201, web_res.text
    web_src = web_res.json()
    assert web_src["status"] == "indexed"
    assert web_src["source_type"] == "website"
    assert web_src["chunk_count"] >= 1
    assert web_src["chunk_count"] == web_src["metadata"]["chunk_count"]
    # Verify compliant User-Agent header was sent on the outbound web fetch
    wiki_reqs = [r for r in recorded_http if "wikipedia.org" in str(r.url)]
    assert wiki_reqs and "DuskResearchWorkspace" in wiki_reqs[0].headers.get("user-agent", "")

    # 2. GitHub repository
    gh_res = await client.post(
        f"/api/v1/sessions/{session_id}/sources",
        json={"url": "https://github.com/kennethreitz/setup.py"},
        headers=headers,
    )
    assert gh_res.status_code == 201, gh_res.text
    gh_src = gh_res.json()
    assert gh_src["status"] == "indexed"
    assert gh_src["source_type"] == "github"
    assert gh_src["chunk_count"] >= 1

    # 3. YouTube video
    yt_res = await client.post(
        f"/api/v1/sessions/{session_id}/sources",
        json={"url": "https://www.youtube.com/watch?v=aircAruvnKk"},
        headers=headers,
    )
    assert yt_res.status_code == 201, yt_res.text
    yt_src = yt_res.json()
    assert yt_src["status"] == "indexed"
    assert yt_src["source_type"] == "youtube"
    assert yt_src["title"] == "Neural Networks and Scaled Dot-Product Attention"
    assert yt_src["chunk_count"] >= 1

    # 4. PDF upload
    pdf_bytes = make_pdf_bytes(
        "Scaled dot-product attention outperforms recurrent architectures on long contexts."
    )
    pdf_res = await client.post(
        f"/api/v1/sessions/{session_id}/sources/upload",
        files={"file": ("e2e_paper.pdf", pdf_bytes, "application/pdf")},
        headers=headers,
    )
    assert pdf_res.status_code == 201, pdf_res.text
    pdf_src = pdf_res.json()
    assert pdf_src["status"] == "indexed"
    assert pdf_src["source_type"] == "pdf"
    assert pdf_src["chunk_count"] >= 1

    # 5. DOCX upload
    docx_bytes = make_docx_bytes(
        "Evaluation Protocol",
        ["Corrective RAG applies faithfulness citation verification across retrieved chunks."],
    )
    docx_res = await client.post(
        f"/api/v1/sessions/{session_id}/sources/upload",
        files={
            "file": (
                "e2e_protocol.docx",
                docx_bytes,
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            )
        },
        headers=headers,
    )
    assert docx_res.status_code == 201, docx_res.text
    docx_src = docx_res.json()
    assert docx_src["status"] == "indexed"
    assert docx_src["source_type"] == "docx"
    assert docx_src["chunk_count"] >= 1

    # 6. TXT upload
    txt_res = await client.post(
        f"/api/v1/sessions/{session_id}/sources/upload",
        files={
            "file": (
                "e2e_notes.txt",
                b"Lexical IDF keyword scoring complements pgvector semantic similarity.",
                "text/plain",
            )
        },
        headers=headers,
    )
    assert txt_res.status_code == 201, txt_res.text
    txt_src = txt_res.json()
    assert txt_src["status"] == "indexed"
    assert txt_src["source_type"] == "txt"
    assert txt_src["chunk_count"] >= 1

    # 7. Markdown upload
    md_res = await client.post(
        f"/api/v1/sessions/{session_id}/sources/upload",
        files={
            "file": (
                "e2e_guide.md",
                b"# MindMap Synthesis\n\nNeo4j knowledge graph entities build hierarchical MindMaps.",
                "text/markdown",
            )
        },
        headers=headers,
    )
    assert md_res.status_code == 201, md_res.text
    md_src = md_res.json()
    assert md_src["status"] == "indexed"
    assert md_src["source_type"] == "markdown"
    assert md_src["chunk_count"] >= 1

    await drain_background_graph_tasks()

    # Verify library counts across all 5 UI source kinds (pdf, youtube, github, web, notes=docx+txt+md)
    counts_res = await client.get("/api/v1/sources/counts", headers=headers)
    assert counts_res.status_code == 200
    assert counts_res.json() == {
        "total": 7,
        "by_kind": {
            "pdf": 1,
            "youtube": 1,
            "github": 1,
            "web": 1,
            "notes": 3,
        },
    }

    # Verify kind filter queries
    for kind, expected_len in (("pdf", 1), ("youtube", 1), ("github", 1), ("web", 1), ("notes", 3)):
        filtered = await client.get(f"/api/v1/sources/?kind={kind}", headers=headers)
        assert filtered.status_code == 200
        assert len(filtered.json()) == expected_len

    # Verify all 7 sources are attached to the session and session title was derived from source #1
    sess_sources_res = await client.get(f"/api/v1/sessions/{session_id}/sources", headers=headers)
    assert sess_sources_res.status_code == 200
    assert len(sess_sources_res.json()) == 7

    sess_ids_res = await client.get(f"/api/v1/sessions/{session_id}/source-ids", headers=headers)
    assert sess_ids_res.status_code == 200
    assert len(sess_ids_res.json()) == 7

    sess_detail = await client.get(f"/api/v1/sessions/{session_id}", headers=headers)
    assert sess_detail.status_code == 200
    assert sess_detail.json()["source_count"] == 7
    assert sess_detail.json()["title"] != "New Session"

    # Re-uploading identical PDF bytes deduplicates by SHA-256 content_hash instead of duplicating
    dup_pdf_res = await client.post(
        "/api/v1/sources/upload",
        files={"file": ("duplicate_copy.pdf", pdf_bytes, "application/pdf")},
        headers=headers,
    )
    assert dup_pdf_res.status_code == 201
    assert dup_pdf_res.json()["id"] == pdf_src["id"]


async def test_e2e_failed_source_exclusion_and_multi_tenant_isolation(e2e_env, monkeypatch):
    """Verifies failed YouTube transcripts are excluded from library/session listings and
    foreign users receive 404 when probing another user's sources or sessions.
    """
    client = e2e_env["client"]
    headers_a = e2e_env["headers"]
    install_mock_external_sources(monkeypatch, youtube_videos={})

    sess_res = await client.post("/api/v1/sessions/", json={"title": "Tenant A"}, headers=headers_a)
    session_id = sess_res.json()["id"]

    # Unavailable YouTube transcript ends in status='failed' and is not linked to the session
    yt_fail = await client.post(
        f"/api/v1/sessions/{session_id}/sources",
        json={"url": "https://www.youtube.com/watch?v=NoCaptions1"},
        headers=headers_a,
    )
    assert yt_fail.status_code == 201
    assert yt_fail.json()["status"] == "failed"
    assert "Could not extract transcript" in yt_fail.json()["metadata"]["error"]

    # Valid upload for Tenant A
    ok_src = await client.post(
        f"/api/v1/sessions/{session_id}/sources/upload",
        files={"file": ("valid.txt", b"Hybrid retrieval uses pgvector embeddings.", "text/plain")},
        headers=headers_a,
    )
    assert ok_src.status_code == 201
    source_id = ok_src.json()["id"]

    # Library and session source lists only include the 1 valid source (failed source excluded)
    lib_res = await client.get("/api/v1/sources/", headers=headers_a)
    assert [s["id"] for s in lib_res.json()] == [source_id]
    sess_srcs = await client.get(f"/api/v1/sessions/{session_id}/sources", headers=headers_a)
    assert [s["id"] for s in sess_srcs.json()] == [source_id]

    # Register Tenant B and verify strict 404 isolation across sources and sessions
    headers_b, _ = await e2e_env["register_and_login"]("tenant-b")
    assert (await client.get(f"/api/v1/sources/{source_id}", headers=headers_b)).status_code == 404
    assert (
        await client.get(f"/api/v1/sessions/{session_id}", headers=headers_b)
    ).status_code == 404
    assert (
        await client.delete(f"/api/v1/sources/{source_id}", headers=headers_b)
    ).status_code == 404
