import asyncio
import time
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from app.core.config import settings
from app.core.logging import get_logger
from app.core.rate_limit import enforce_pipeline_rate_limit

logger = get_logger(__name__)

# Gemini embed_content accepts up to 100 inputs per batch request
EMBEDDING_BATCH_SIZE = 100
# Concurrent batch requests for large sources (e.g. GitHub repos with thousands of chunks)
EMBEDDING_MAX_CONCURRENCY = 4

# In-memory LRU + TTL cache for short query embeddings (avoids re-embedding repeated queries / retries)
_QUERY_CACHE_MAX_SIZE = 256
_QUERY_CACHE_TTL_SECONDS = 900.0  # 15 minutes
_QUERY_CACHE_MAX_TEXT_CHARS = 500
_QUERY_CACHE_MAX_BATCH_LEN = 8
_query_embedding_cache: OrderedDict[tuple[str, int, str], tuple[float, list[float]]] = OrderedDict()

# Cached (api_key, genai.Client class, client instance) so HTTP connections are reused across calls
_client_cache: tuple[str, Any, Any] | None = None


def clear_embedding_cache() -> None:
    """Clear the in-memory query embedding cache (useful in tests)."""
    _query_embedding_cache.clear()


def _normalize_cache_text(text: str) -> str:
    return " ".join(text.strip().lower().split())


def _cache_get(model_name: str, dims: int, text: str) -> list[float] | None:
    key = (model_name, dims, _normalize_cache_text(text))
    entry = _query_embedding_cache.get(key)
    if entry is None:
        return None
    expires_at, vector = entry
    if time.monotonic() >= expires_at:
        _query_embedding_cache.pop(key, None)
        return None
    _query_embedding_cache.move_to_end(key)
    return list(vector)


def _cache_put(model_name: str, dims: int, text: str, vector: list[float]) -> None:
    if len(text) > _QUERY_CACHE_MAX_TEXT_CHARS:
        return
    key = (model_name, dims, _normalize_cache_text(text))
    _query_embedding_cache[key] = (time.monotonic() + _QUERY_CACHE_TTL_SECONDS, list(vector))
    _query_embedding_cache.move_to_end(key)
    while len(_query_embedding_cache) > _QUERY_CACHE_MAX_SIZE:
        _query_embedding_cache.popitem(last=False)


class EmbeddingUnavailable(RuntimeError):
    """Gemini couldn't produce embeddings: no API key, a failed call, or an unusable response.

    There is deliberately no local fallback. Vectors from any other method live in a different space than
    the stored Gemini vectors, so saving them makes a source look indexed while no question can find it,
    and querying with them returns arbitrary chunks.
    """


def _api_key() -> str:
    key = (getattr(settings, "GEMINI_API_KEY", "") or "").strip()
    return "" if key == "your-gemini-api-key-here" else key


def _get_genai_client(api_key: str) -> Any:
    """Return a cached google.genai.Client for `api_key`, recreating if key or Client class changed."""
    global _client_cache
    from google import genai

    client_cls = genai.Client
    if _client_cache is not None and _client_cache[0] == api_key and _client_cache[1] is client_cls:
        return _client_cache[2]
    client = client_cls(api_key=api_key)
    _client_cache = (api_key, client_cls, client)
    return client


def _embed_batches_sync(api_key: str, model_name: str, texts: list[str]) -> list[list[float]]:
    client = _get_genai_client(api_key)
    batches = [
        texts[i : i + EMBEDDING_BATCH_SIZE] for i in range(0, len(texts), EMBEDDING_BATCH_SIZE)
    ]

    def _embed_one(batch: list[str]) -> list[list[float]]:
        response = client.models.embed_content(
            model=model_name,
            contents=batch,
            config={"output_dimensionality": settings.EMBEDDING_DIMENSIONS},
        )
        return [list(emb.values or []) for emb in (response.embeddings or [])]

    vectors: list[list[float]] = []
    if len(batches) <= 2:
        for batch in batches:
            vectors.extend(_embed_one(batch))
    else:
        max_workers = min(EMBEDDING_MAX_CONCURRENCY, len(batches))
        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            for batch_vectors in pool.map(_embed_one, batches):
                vectors.extend(batch_vectors)
    return vectors


async def generate_embeddings(texts: list[str], user_id: str | None = None) -> list[list[float]]:
    """Gemini embeddings for `texts`, one vector each, in order.

    Raises EmbeddingUnavailable when Gemini can't provide them. Ingestion turns that into a failed source;
    query-time callers skip semantic search for that request.
    Enforces pipeline-level embedding rate limits.
    """
    if not texts:
        return []

    model_name = settings.EMBEDDING_MODEL
    if not model_name.startswith("models/"):
        model_name = f"models/{model_name}"
    dims = settings.EMBEDDING_DIMENSIONS

    # Short query batches check the in-memory LRU/TTL cache first; only cache misses hit Gemini.
    use_cache = len(texts) <= _QUERY_CACHE_MAX_BATCH_LEN and all(
        len(t) <= _QUERY_CACHE_MAX_TEXT_CHARS for t in texts
    )
    results: list[list[float] | None] = [None] * len(texts)
    miss_indices: list[int] = []
    miss_texts: list[str] = []

    if use_cache:
        for idx, text in enumerate(texts):
            cached = _cache_get(model_name, dims, text)
            if cached is not None:
                results[idx] = cached
            else:
                miss_indices.append(idx)
                miss_texts.append(text)
        if not miss_texts:
            return [v for v in results if v is not None]
    else:
        miss_indices = list(range(len(texts)))
        miss_texts = list(texts)

    enforce_pipeline_rate_limit(
        scope="pipeline:embedding",
        limit=settings.PIPELINE_EMBEDDING_RPM,
        window=60,
        identifier=user_id,
        description="Vector embedding generation",
    )

    api_key = _api_key()
    if not api_key:
        raise EmbeddingUnavailable("GEMINI_API_KEY is not configured")

    try:
        vectors = await asyncio.to_thread(_embed_batches_sync, api_key, model_name, miss_texts)
    except Exception as e:
        logger.warning(
            "Gemini embedding call failed",
            error=str(e),
            texts=len(miss_texts),
            model=settings.EMBEDDING_MODEL,
        )
        raise EmbeddingUnavailable(f"Gemini embedding call failed: {e}") from e

    if len(vectors) != len(miss_texts) or any(len(v) != dims for v in vectors):
        logger.warning(
            "Gemini returned unusable embeddings", expected=len(miss_texts), received=len(vectors)
        )
        raise EmbeddingUnavailable("Gemini returned an incomplete embedding response")

    for idx, text, vec in zip(miss_indices, miss_texts, vectors, strict=True):
        results[idx] = vec
        if use_cache:
            _cache_put(model_name, dims, text, vec)

    return [v for v in results if v is not None]
