"""
Application configuration via Pydantic Settings.

Reads from environment variables or a .env file. All secrets and tunables
are declared here so the rest of the codebase never reads os.environ directly.
"""

import os

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Central application settings — single source of truth for configuration."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    # ── Application ──────────────────────────────────────────────────────
    APP_ENV: str = "development"
    SECRET_KEY: str = "change-me-to-a-random-64-char-string"
    DEBUG: bool = True

    # ── Database ─────────────────────────────────────────────────────────
    DATABASE_URL: str = "postgresql+asyncpg://airw:airw_dev_password@localhost:5432/airw_dev"
    DATABASE_URL_SYNC: str = "postgresql://airw:airw_dev_password@localhost:5432/airw_dev"
    NEO4J_URI: str = "bolt://localhost:7687"
    NEO4J_USER: str = "neo4j"
    NEO4J_PASSWORD: str = "password"

    # ── AI / LLM ─────────────────────────────────────────────────────────
    GEMINI_API_KEY: str = ""
    LLM_MODEL: str = "gemini-3.5-flash"
    # Faster/cheaper model for auxiliary tasks (evidence grading, graph extraction, curiosity prompts); empty falls back to LLM_MODEL
    LLM_FAST_MODEL: str = "gemini-3.5-flash-lite"
    # Minimize/disable thinking tokens (billed at output rate) on auxiliary structured/JSON LLM calls.
    # Gemini 3+ models use thinking_level ("minimal"/"low"/"medium"/"high"); Gemini 2.5 uses thinking_budget (int).
    LLM_AUX_THINKING_LEVEL: str = "minimal"
    LLM_AUX_THINKING_BUDGET: int = 0
    EMBEDDING_MODEL: str = "gemini-embedding-001"
    EMBEDDING_DIMENSIONS: int = 768
    # Load the Hugging Face reranker model from the local cache only, never contacting the Hub.
    # Turn on once the model has been downloaded; with an empty cache the reranker is skipped.
    HF_HUB_OFFLINE: bool = False
    # Optional Hugging Face read token for higher Hub rate limits and suppressing unauthenticated warnings.
    HF_TOKEN: str = ""

    # ── External Tools ───────────────────────────────────────────────────
    GITHUB_TOKEN: str = ""
    # Monid API key for third-party YouTube transcript extraction (no direct YouTube hits).
    MONID_API_KEY: str = ""
    MONID_API_BASE_URL: str = "https://api.monid.ai"
    MONID_YOUTUBE_PROVIDER: str = "sft"
    MONID_YOUTUBE_ENDPOINT: str = "/free/youtube/transcript"

    # ── CORS ─────────────────────────────────────────────────────────────
    CORS_ORIGINS: str = "http://localhost:5173,http://localhost:3000"

    @property
    def cors_origins_list(self) -> list[str]:
        return [origin.strip() for origin in self.CORS_ORIGINS.split(",") if origin.strip()]

    # ── Limits & Guardrails ──────────────────────────────────────────────
    MAX_UPLOAD_SIZE_MB: int = 50
    MAX_RETRIEVED_CHUNKS: int = 20
    MAX_RESEARCH_DURATION_SECONDS: int = 300

    # ── Research chat retrieval ──────────────────────────────────────────
    # A library chunk counts as relevant when it is semantically close (RAG_STRONG_SIMILARITY), or
    # somewhat close (RAG_MIN_SIMILARITY) and covers RAG_MIN_BAND_COVERAGE of the question's keywords,
    # or covers RAG_MIN_KEYWORD_OVERLAP of them whatever the similarity. Coverage weights each keyword by
    # how rare it is in the user's library.
    # gemini-embedding-001 puts unrelated chunks at 0.55-0.64, so similarity alone can't decide that band:
    # a payments podcast that mentions "coding" scored 0.63 for "vibe coding AI trend" questions.
    RAG_MIN_SIMILARITY: float = 0.55
    RAG_STRONG_SIMILARITY: float = 0.64
    RAG_MIN_BAND_COVERAGE: float = 0.4
    RAG_MIN_KEYWORD_OVERLAP: float = 0.7
    RAG_MAX_CHUNKS: int = 12
    RAG_MAX_CHUNKS_PER_SOURCE: int = 4
    # Local cross-encoder reranker (sentence-transformers) applied to relevant library candidates before capping.
    # Degrades gracefully to Stage-1 hybrid ordering if disabled or if the model cannot load.
    RAG_RERANK_ENABLED: bool = True
    RAG_RERANK_MODEL: str = "cross-encoder/ms-marco-MiniLM-L-6-v2"
    RAG_RERANK_CANDIDATES: int = 20
    RAG_RERANK_WEIGHT: float = 0.65
    # Before answering, an LLM grades the evidence (agentic corrective RAG): it sets aside off-topic sources and,
    # when the rest doesn't answer the question, rewrites library search queries and retries.
    CHAT_EVIDENCE_GRADING: bool = True
    # Grade a first-pass library hit too (one grader call per research turn); off answers library hits ungraded
    CHAT_GRADE_FIRST_PASS: bool = True
    # Skip first-pass grading when top retrieved evidence already exceeds strong similarity + keyword coverage
    CHAT_SKIP_STRONG_FIRST_PASS: bool = True
    # Searches the grader may order per message after the first one
    CHAT_MAX_RETRIEVAL_RETRIES: int = 2
    # Queries per search, so a multi-part question can be searched part by part
    CHAT_MAX_SEARCH_QUERIES: int = 3

    # ── Research chat answers ────────────────────────────────────────────
    # Hard cap on answer length (lines), enforced while streaming; the reference list is extra.
    CHAT_MAX_ANSWER_LINES: int = 300
    # Upper bound on generated tokens so a runaway answer can't burn quota
    CHAT_MAX_OUTPUT_TOKENS: int = 4096
    # Follow-up questions suggested after each answer (built from graph + retrieval, no LLM call)
    CHAT_SUGGESTION_COUNT: int = 3

    # ── Evaluation (RAGAS) ───────────────────────────────────────────────
    # Online monitoring: after a chat answer is saved, score a sample of turns in the background with
    # reference-free RAGAS metrics and store the scores in answer_evaluations. Each scored turn costs
    # several judge-LLM calls plus embeddings, so keep the sample rate low in production.
    EVAL_ONLINE_ENABLED: bool = False
    EVAL_ONLINE_SAMPLE_RATE: float = 0.1
    # Judge model for every RAGAS metric (online and offline); empty uses LLM_MODEL
    EVAL_JUDGE_MODEL: str = ""
    # Thinking models spend output tokens on reasoning; at ragas' default 1024 the judge's JSON gets cut off
    # (IncompleteOutputException). Empty reasoning effort omits the parameter, for models that reject it.
    EVAL_JUDGE_MAX_TOKENS: int = 8192
    EVAL_JUDGE_REASONING_EFFORT: str = "low"
    # Upper bound on one online evaluation, so a slow judge can't pile up background work
    EVAL_ONLINE_TIMEOUT_SECONDS: int = 120
    # Quality floors: the monitoring report flags any metric whose mean falls below its floor
    EVAL_ALERT_FAITHFULNESS: float = 0.7
    EVAL_ALERT_ANSWER_RELEVANCY: float = 0.7
    EVAL_ALERT_CONTEXT_PRECISION: float = 0.5

    # ── Rate Limiting ────────────────────────────────────────────────────
    RATE_LIMIT_ENABLED: bool = True

    # Auth endpoints (per minute)
    RATE_LIMIT_AUTH_LOGIN: int = 5
    RATE_LIMIT_AUTH_REGISTER: int = 3
    RATE_LIMIT_AUTH_ME: int = 60
    RATE_LIMIT_AUTH_LOGOUT: int = 20
    RATE_LIMIT_AUTH_GOOGLE: int = 10

    # User profile (per minute)
    RATE_LIMIT_USERS_UPDATE: int = 15

    # Sources & Ingestion (per minute)
    RATE_LIMIT_SOURCES_INGEST: int = 10
    RATE_LIMIT_SOURCES_READ: int = 60
    RATE_LIMIT_SOURCES_DELETE: int = 20

    # Chat & Sessions (per minute)
    RATE_LIMIT_CHAT_STREAM: int = 15
    RATE_LIMIT_CHAT_HISTORY: int = 60
    RATE_LIMIT_SESSIONS_CREATE: int = 20
    RATE_LIMIT_SESSIONS_READ: int = 60
    RATE_LIMIT_SESSIONS_UPDATE: int = 30
    RATE_LIMIT_SESSIONS_DELETE: int = 20

    # Knowledge Graph & Memory (per minute)
    RATE_LIMIT_KNOWLEDGE_INTERACT: int = 30
    RATE_LIMIT_KNOWLEDGE_CURIOSITY: int = 10
    RATE_LIMIT_KNOWLEDGE_GRAPHS: int = 30
    RATE_LIMIT_KNOWLEDGE_REEXTRACT: int = 2  # per hour: re-runs LLM extraction over every source

    # Universal search (per minute). The search box debounces typing, so this is a pause-to-pause budget.
    RATE_LIMIT_SEARCH: int = 90

    # Test Graph & Lab (per minute)
    RATE_LIMIT_TEST_EXTRACT: int = 10
    RATE_LIMIT_TEST_RETRIEVE: int = 20
    RATE_LIMIT_TEST_MEMORY: int = 30
    RATE_LIMIT_TEST_CURIOSITY: int = 10

    # Health Probes (per minute)
    RATE_LIMIT_HEALTH: int = 120
    RATE_LIMIT_HEALTH_READY: int = 60

    # Pipeline-level safety caps (calls per minute)
    PIPELINE_LLM_RPM: int = 30
    PIPELINE_EMBEDDING_RPM: int = 60
    PIPELINE_GRAPH_RPM: int = 60
    PIPELINE_RAG_RPM: int = 30

    # YouTube transcript extraction via Monid (free tier: 50/hour, 200/day per workspace)
    PIPELINE_YOUTUBE_USER_RPM: int = 3
    PIPELINE_YOUTUBE_HOURLY_LIMIT: int = 45
    PIPELINE_YOUTUBE_DAILY_LIMIT: int = 180

    # ── JWT ──────────────────────────────────────────────────────────────
    JWT_ALGORITHM: str = "HS256"
    JWT_ACCESS_TOKEN_EXPIRE_MINUTES: int = 1440  # 24 hours

    # ── Google OAuth ─────────────────────────────────────────────────────
    # OAuth 2.0 Web Client ID from Google Cloud Console. Empty disables Google sign-in.
    GOOGLE_CLIENT_ID: str = ""

    @property
    def aux_llm_model(self) -> str:
        return self.LLM_FAST_MODEL or self.LLM_MODEL

    @property
    def aux_llm_kwargs(self) -> dict:
        """Model-compatible kwargs for auxiliary structured/JSON LLM calls (grader, graph extraction).

        Gemini 3+ models use `thinking_level` (and fixed sampling defaults on 3.5+); passing
        `thinking_budget=0` raises 400 INVALID_ARGUMENT. Gemini 2.5 models use `thinking_budget`.
        """
        model = self.aux_llm_model
        normalized = model.removeprefix("models/").lower()
        kwargs: dict = {
            "model": model,
            "google_api_key": self.GEMINI_API_KEY,
        }
        if normalized.startswith("gemini-3"):
            if self.LLM_AUX_THINKING_LEVEL:
                kwargs["thinking_level"] = self.LLM_AUX_THINKING_LEVEL
        elif normalized.startswith("gemini-2.5"):
            kwargs["temperature"] = 0
            kwargs["thinking_budget"] = self.LLM_AUX_THINKING_BUDGET
        else:
            kwargs["temperature"] = 0
        return kwargs

    @property
    def max_upload_bytes(self) -> int:
        return self.MAX_UPLOAD_SIZE_MB * 1024 * 1024


settings = Settings()

# huggingface_hub reads these from os.environ once, at import, and pydantic doesn't export .env values,
# so export them here: config is imported before anything that pulls in huggingface_hub.
if settings.HF_HUB_OFFLINE:
    os.environ.setdefault("HF_HUB_OFFLINE", "1")
if settings.HF_TOKEN:
    os.environ.setdefault("HF_TOKEN", settings.HF_TOKEN)
