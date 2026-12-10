FROM python:3.12-slim

WORKDIR /app

# System dependencies for PyMuPDF and other native libs, plus CPU-only torch for the reranker
# (without the CPU index, sentence-transformers pulls the multi-GB CUDA build)
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    libpq-dev \
    && rm -rf /var/lib/apt/lists/* \
    && pip install --no-cache-dir "torch>=2.13.0" --index-url https://download.pytorch.org/whl/cpu \
    && groupadd --system appuser \
    && useradd --system --gid appuser --create-home appuser \
    && mkdir -p /hf-cache \
    && chown -R appuser:appuser /app /hf-cache

COPY --chown=appuser:appuser requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY --chown=appuser:appuser alembic.ini ./
COPY --chown=appuser:appuser alembic ./alembic
COPY --chown=appuser:appuser app ./app

USER appuser

# Pre-bake the reranker model into the image so stateless Cloud Run cold starts never hit Hugging Face Hub
ENV HF_HOME=/hf-cache
RUN python -c "from sentence_transformers import CrossEncoder; CrossEncoder('cross-encoder/ms-marco-MiniLM-L-6-v2')"

EXPOSE 8000

CMD ["sh", "-c", "uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8000}"]
