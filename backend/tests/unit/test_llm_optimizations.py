"""Unit tests for LLM cost optimizations: strong-hit grading skip, thinking_budget=0, and model tiering."""

import pytest
from langchain_core.messages import HumanMessage

from app.agent import nodes
from app.core.config import Settings, settings
from app.core.rate_limit import limiter_backend
from app.graph.engine import graph_engine


@pytest.mark.asyncio
async def test_strong_first_pass_hit_skips_grader_llm(monkeypatch):
    limiter_backend.reset()
    called = []

    class FailIfCalledGrader:
        async def ainvoke(self, *args, **kwargs):
            called.append(True)
            raise AssertionError("grader_llm should be skipped on strong first-pass hit")

    monkeypatch.setattr(nodes, "grader_llm", FailIfCalledGrader())
    monkeypatch.setattr(settings, "CHAT_GRADE_FIRST_PASS", True)
    monkeypatch.setattr(settings, "CHAT_SKIP_STRONG_FIRST_PASS", True)

    state = {
        "user_id": "u1",
        "question": "How does hybrid retrieval combine vectors and keywords?",
        "messages": [
            HumanMessage(content="How does hybrid retrieval combine vectors and keywords?")
        ],
        "retrieved_chunks": [
            {
                "id": "c1",
                "source_id": "s1",
                "source_title": "Hybrid RAG",
                "chunk_index": 0,
                "content": "Hybrid retrieval combines dense vectors and keyword overlap.",
                "similarity": settings.RAG_STRONG_SIMILARITY + 0.05,
                "keyword_overlap": settings.RAG_MIN_BAND_COVERAGE + 0.2,
            }
        ],
        "retrieval_attempts": 0,
    }
    result = await nodes.evaluate_evidence_node(state)
    assert called == []
    assert nodes.route_after_evaluation({**state, **result}) == "generate"


def test_aux_llms_minimize_thinking_and_use_fast_model():
    assert settings.LLM_AUX_THINKING_LEVEL == "minimal"
    assert settings.LLM_AUX_THINKING_BUDGET == 0
    assert nodes.grader_llm.model == settings.aux_llm_model
    assert graph_engine.llm.model == settings.aux_llm_model
    assert nodes.llm.model == settings.LLM_MODEL

    normalized = settings.aux_llm_model.removeprefix("models/").lower()
    if normalized.startswith("gemini-3"):
        assert nodes.grader_llm.thinking_level == "minimal"
        assert graph_engine.llm.thinking_level == "minimal"
        assert nodes.grader_llm.thinking_budget is None
        assert graph_engine.llm.thinking_budget is None
    elif normalized.startswith("gemini-2.5"):
        assert nodes.grader_llm.thinking_budget == 0
        assert graph_engine.llm.thinking_budget == 0


def test_aux_llm_kwargs_matches_model_generation():
    s3 = Settings(LLM_MODEL="gemini-3.5-flash", LLM_FAST_MODEL="gemini-3.5-flash-lite")
    assert s3.aux_llm_kwargs["thinking_level"] == "minimal"
    assert "thinking_budget" not in s3.aux_llm_kwargs
    assert "temperature" not in s3.aux_llm_kwargs

    s25 = Settings(LLM_MODEL="gemini-2.5-flash", LLM_FAST_MODEL="gemini-2.5-flash-lite")
    assert s25.aux_llm_kwargs["thinking_budget"] == 0
    assert s25.aux_llm_kwargs["temperature"] == 0
    assert "thinking_level" not in s25.aux_llm_kwargs

    s20 = Settings(LLM_MODEL="gemini-2.0-flash", LLM_FAST_MODEL="")
    assert s20.aux_llm_kwargs["temperature"] == 0
    assert "thinking_budget" not in s20.aux_llm_kwargs
    assert "thinking_level" not in s20.aux_llm_kwargs


def test_aux_llm_model_property_prefers_fast_model_else_falls_back():
    s_tiered = Settings(LLM_MODEL="gemini-3.5-flash", LLM_FAST_MODEL="gemini-3.5-flash-lite")
    assert s_tiered.aux_llm_model == "gemini-3.5-flash-lite"

    s_fallback = Settings(LLM_MODEL="gemini-3.5-flash", LLM_FAST_MODEL="")
    assert s_fallback.aux_llm_model == "gemini-3.5-flash"
