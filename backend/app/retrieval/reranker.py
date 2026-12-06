import logging
import math
import threading
from typing import Any

from app.core.config import settings

logger = logging.getLogger(__name__)


def rerank_probability(logit: float) -> float:
    """Map a raw cross-encoder logit to (0.0, 1.0) with overflow protection."""
    clamped = max(-60.0, min(60.0, float(logit)))
    return 1.0 / (1.0 + math.exp(-clamped))


class SemanticReranker:
    def __init__(self, model_name: str | None = None):
        """
        CrossEncoder for semantic reranking, loaded lazily on first use.
        Defaults to settings.RAG_RERANK_MODEL (cross-encoder/ms-marco-MiniLM-L-6-v2).
        """
        self.model_name = model_name or settings.RAG_RERANK_MODEL
        self.model = None
        self._load_attempted = False
        self._lock = threading.Lock()

    def _ensure_loaded(self) -> None:
        if self._load_attempted:
            return
        with self._lock:
            if self._load_attempted:
                return
            self._load_attempted = True
            self._load_model()

    def _load_model(self) -> None:
        try:
            from sentence_transformers import CrossEncoder

            logger.info("Loading semantic reranker model: %s", self.model_name)
            self.model = CrossEncoder(self.model_name)
        except ImportError:
            logger.warning(
                "Reranking DISABLED: sentence-transformers is not installed "
                "(pip install -r requirements.txt). Results are returned in retrieval order."
            )
        except Exception:
            logger.exception(
                "Reranking DISABLED: failed to load reranker model %s. "
                "If HF_HUB_OFFLINE is on, the model may not be in the Hugging Face cache yet.",
                self.model_name,
            )

    def score_texts(self, query: str, texts: list[str]) -> list[float] | None:
        """Score (query, text) pairs with the cross-encoder; returns None when unavailable."""
        if not query or not texts:
            return None
        self._ensure_loaded()
        if not self.model:
            return None
        pairs = [(query, text) for text in texts]
        try:
            scores = self.model.predict(pairs)
            return [float(s) for s in scores]
        except Exception:
            logger.exception("Reranking failed")
            return None

    def rerank(
        self, query: str, documents: list[dict[str, Any]], top_k: int = 5
    ) -> list[dict[str, Any]]:
        """
        Reranks a list of documents based on semantic relevance to the query.
        Each document should be a dict containing a 'content' or 'text' key.
        """
        if not documents:
            return []

        texts = [doc.get("content", doc.get("text", str(doc))) for doc in documents]
        scores = self.score_texts(query, texts)
        if scores is None or len(scores) != len(documents):
            return documents[:top_k]

        for doc, score in zip(documents, scores, strict=False):
            doc["rerank_score"] = score

        ranked_docs = sorted(documents, key=lambda x: x["rerank_score"], reverse=True)
        return ranked_docs[:top_k]


# Singleton instance for the app (model weights load lazily on first rerank call)
reranker = SemanticReranker()
