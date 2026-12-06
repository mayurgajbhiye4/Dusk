"""Unit tests for cross-encoder reranking in the research chat retrieval pipeline."""

import pytest

from app.agent import nodes
from app.core.config import settings
from app.retrieval.reranker import SemanticReranker, rerank_probability


def _scored_chunk(
    cid: str, source_id: str, content: str, similarity: float, overlap: float = 0.0, **extra
):
    base = similarity + nodes.KEYWORD_WEIGHT * overlap
    boost = extra.pop("boost", 0.0)
    return {
        "id": cid,
        "source_id": source_id,
        "source_title": extra.pop("source_title", "Doc"),
        "content": content,
        "similarity": similarity,
        "keyword_overlap": overlap,
        "score": round(base + boost, 4),
        "chunk_index": 0,
        **extra,
    }


def test_rerank_probability_maps_logits_safely():
    assert rerank_probability(0.0) == pytest.approx(0.5)
    assert rerank_probability(6.0) > 0.99
    assert rerank_probability(-6.0) < 0.01
    # Extreme values never overflow math.exp
    assert 0.0 < rerank_probability(-10_000.0) < 1e-10
    assert 1.0 - 1e-10 < rerank_probability(10_000.0) <= 1.0


def test_apply_rerank_scores_promotes_high_cross_encoder_chunk_and_keeps_intro_boost():
    scored = [
        _scored_chunk("c_high_sim", "s1", "Tangential mention of attention", similarity=0.82),
        _scored_chunk(
            "c_exact_ans",
            "s2",
            "Scaled dot-product attention divides by sqrt(d_k)",
            similarity=0.68,
        ),
        _scored_chunk(
            "c_intro", "s3", "Opening summary paragraph", similarity=0.25, is_intro=True, boost=1.0
        ),
    ]
    reranked = nodes.apply_rerank_scores(scored, [-4.0, 6.0, -1.0])

    # Intro chunk keeps its +1.0 boost at the top; exact answer overtakes tangential high-sim chunk
    assert [c["id"] for c in reranked] == ["c_intro", "c_exact_ans", "c_high_sim"]
    by_id = {c["id"]: c for c in reranked}
    assert by_id["c_exact_ans"]["rerank_score"] > 0.99
    assert by_id["c_high_sim"]["rerank_score"] < 0.05


async def test_rerank_chunks_reorders_candidates_and_respects_candidate_cap(monkeypatch):
    monkeypatch.setattr(settings, "RAG_RERANK_ENABLED", True)
    monkeypatch.setattr(settings, "RAG_RERANK_CANDIDATES", 2)

    captured = {}

    def fake_score_texts(query: str, texts: list[str]) -> list[float]:
        captured["query"] = query
        captured["texts"] = texts
        return [-3.0, 5.0]

    monkeypatch.setattr(nodes.reranker, "score_texts", fake_score_texts)

    scored = [
        _scored_chunk("c1", "s1", "First stage-1 chunk", 0.80, source_title="Paper A"),
        _scored_chunk("c2", "s2", "Second stage-1 chunk", 0.72, source_title="Paper B"),
        _scored_chunk("c3", "s3", "Third chunk beyond cap", 0.65, source_title="Paper C"),
    ]
    result = await nodes._rerank_chunks("how does scaling work?", scored)

    assert captured["query"] == "how does scaling work?"
    assert captured["texts"] == ["Paper A\nFirst stage-1 chunk", "Paper B\nSecond stage-1 chunk"]
    assert [c["id"] for c in result] == ["c2", "c1"]


async def test_rerank_chunks_falls_back_gracefully_when_disabled_or_unavailable(monkeypatch):
    scored = [
        _scored_chunk("c1", "s1", "First", 0.80),
        _scored_chunk("c2", "s2", "Second", 0.70),
    ]

    # Disabled via setting
    monkeypatch.setattr(settings, "RAG_RERANK_ENABLED", False)
    assert await nodes._rerank_chunks("query", scored) == scored

    # Enabled, but model unavailable (returns None)
    monkeypatch.setattr(settings, "RAG_RERANK_ENABLED", True)
    monkeypatch.setattr(nodes.reranker, "score_texts", lambda q, t: None)
    assert await nodes._rerank_chunks("query", scored) == scored

    # Single chunk skips reranker
    called = []
    monkeypatch.setattr(nodes.reranker, "score_texts", lambda q, t: called.append(1) or [1.0])
    assert await nodes._rerank_chunks("query", [scored[0]]) == [scored[0]]
    assert called == []


def test_is_strong_first_pass_blocks_skip_when_reranker_flags_low_relevance():
    high_sim_low_rerank = [
        _scored_chunk("c1", "s1", "Tangential", similarity=0.80, overlap=0.75, rerank_score=0.12)
    ]
    high_sim_high_rerank = [
        _scored_chunk("c1", "s1", "Direct hit", similarity=0.80, overlap=0.75, rerank_score=0.91)
    ]
    high_sim_no_rerank = [
        _scored_chunk("c1", "s1", "No rerank score", similarity=0.80, overlap=0.75)
    ]
    assert nodes._is_strong_first_pass(high_sim_low_rerank) is False
    assert nodes._is_strong_first_pass(high_sim_high_rerank) is True
    assert nodes._is_strong_first_pass(high_sim_no_rerank) is True


def test_semantic_reranker_is_lazy_and_handles_missing_model():
    r = SemanticReranker(model_name="dummy/model")
    assert r._load_attempted is False
    assert r.model is None

    # Simulate failed load without touching Hugging Face
    r._load_attempted = True
    r.model = None
    assert r.score_texts("query", ["doc"]) is None
    docs = [{"content": "a"}, {"content": "b"}]
    assert r.rerank("query", docs, top_k=1) == [{"content": "a"}]
