# Local Development Guide

## Prerequisites
- **Python** 3.12+ and **Node.js** 20+ (the Docker images use the same versions)
- **Docker** with Compose, for PostgreSQL 16 + pgvector and Neo4j 5 (or your own instances)
- A **Google AI Studio** key (`GEMINI_API_KEY`) for the chat model, embeddings, graph extraction, and RAGAS evaluation. Without it, sources cannot be indexed.
- Optional: a **GitHub** token for repository ingestion, and a **Google OAuth** Web Client ID for Google sign-in.

---

## 1. Environment Setup

The backend reads `backend/.env`. Start from the template:
```bash
cp backend/.env.example backend/.env
```

| Variable | Needed for |
| --- | --- |
| `SECRET_KEY` | JWT signing (`HS256`); any random 32+ character string |
| `APP_ENV`, `DEBUG` | Environment name (`development`) and Swagger/ReDoc docs toggle (`/docs`, `/redoc` enabled when `DEBUG=true`) |
| `DATABASE_URL`, `DATABASE_URL_SYNC` | App (`asyncpg`) and Alembic (sync) connections to PostgreSQL |
| `NEO4J_URI`, `NEO4J_USER`, `NEO4J_PASSWORD` | Knowledge graph and user memory. If Neo4j is down the app still starts, graph/search graph features degrade gracefully, and it reconnects automatically (trying at most every 30 seconds) |
| `GEMINI_API_KEY` | Chat/grader model (`LLM_MODEL`) and 768-dim embeddings (`EMBEDDING_MODEL`) |
| `GITHUB_TOKEN` | Optional; raises the GitHub API limit from 60 to 5,000 req/hr for repository sources |
| `GOOGLE_CLIENT_ID` | Optional; "Sign in with Google" (hidden in the UI when empty) |
| `CORS_ORIGINS` | Comma-separated allowed browser origins (default `http://localhost:5173,http://localhost:3000`) |
| `HF_HUB_OFFLINE` | Load the local Hugging Face reranker cache only (`false` on first run, `true` afterward) |
| `HF_TOKEN` | Optional; free Hugging Face read token for higher Hub rate limits and removing unauthenticated warnings |

Every other setting—including RAG and chat tuning in [ai-workflows.md](ai-workflows.md#7-settings--cost), `RATE_LIMIT_*` / `PIPELINE_*_RPM` values (including `RATE_LIMIT_SEARCH`), and `MAX_UPLOAD_SIZE_MB`—has a default in `backend/app/core/config.py` and can be overridden in `backend/.env`. Set `RATE_LIMIT_ENABLED=false` to disable rate limiting locally. The `EVAL_*` settings (RAGAS judge model, online quality monitoring, alert floors) are documented in [evaluation.md](evaluation.md).

### Google Sign-In

1. In [Google Cloud Console](https://console.cloud.google.com/), create or select a project.
2. **Google Auth Platform → Branding** (OAuth consent screen): set app name, support email, and developer contact. Audience: **External**; while in *Testing*, add your Google accounts under **Test users**.
3. **Google Auth Platform → Clients → Create client**: type **Web application**.
   - Authorized JavaScript origins: `http://localhost:5173` and `http://localhost` (plus your production origin later).
   - No redirect URI is needed (popup ID-token flow).
4. Copy the Client ID into `backend/.env` as `GOOGLE_CLIENT_ID=...`, then restart the backend.

Flow: the frontend fetches the Client ID from `GET /api/v1/auth/google/config`, Google Identity Services returns a signed ID token, and `POST /api/v1/auth/google` verifies it server-side and issues the app's own JWT. Existing email/password accounts with the same verified email are linked automatically.

---

## 2. Running Everything with Docker Compose

```bash
docker compose up --build      # or: make up (detached)
```
This starts PostgreSQL 16 + pgvector (`airw-postgres`), Neo4j 5 (`airw-neo4j`), the FastAPI backend (`airw-backend`, running `alembic upgrade head` first), and the Vite dev server (`airw-frontend`), with both apps volume-mounted for hot reload.

- Frontend: `http://localhost:5173`
- Backend API: `http://localhost:8000/api/v1`, Swagger at `http://localhost:8000/docs`
- Neo4j Browser: `http://localhost:7474` (user `neo4j`, password `airw_dev_password`)

The backend Dockerfile installs CPU-only PyTorch before `requirements.txt` for the cross-encoder reranker, so the first build takes a few minutes. The reranker model is cached on the `hfcache` volume (`HF_HOME=/hf-cache`) so it survives rebuilds. If `HF_HUB_OFFLINE=true` is set in `backend/.env`, populate the cache once before starting the stack:
```bash
docker compose run --rm --no-deps -e HF_HUB_OFFLINE=0 backend \
  python -c "from sentence_transformers import CrossEncoder; CrossEncoder('cross-encoder/ms-marco-MiniLM-L-6-v2')"
```

Stop containers with `make down` and tail logs with `make logs`.

---

## 3. Running the Apps Locally

Start only the databases in Docker:
```bash
docker compose up -d postgres neo4j
```

### Backend
```bash
cd backend
python -m venv .venv
source .venv/bin/activate        # Windows: .venv\Scripts\Activate.ps1
pip install "torch>=2.13.0" --index-url https://download.pytorch.org/whl/cpu
pip install -r requirements.txt
alembic upgrade head
uvicorn app.main:app --reload --port 8000    # or from repo root: make backend-dev
```
The first research query (or `/graph-test/retrieve` call) lazily downloads the cross-encoder reranker model (`cross-encoder/ms-marco-MiniLM-L-6-v2`, ~90 MB) from Hugging Face. Afterward, set `HF_HUB_OFFLINE=true` in `backend/.env` so it loads strictly from the local cache. Turn it back off if you clear the cache or change `RAG_RERANK_MODEL`. If the model cannot load or `sentence-transformers` is missing, the backend logs `Reranking DISABLED` and falls back to Stage-1 hybrid ordering.

### Frontend
```bash
cd frontend
npm install
npm run dev                      # or from repo root: make frontend-dev
```
Vite proxies `/api` to `http://localhost:8000`. Set `VITE_PROXY_TARGET` to point it elsewhere (Docker Compose sets `http://backend:8000`).

### Database Migrations
The current Alembic head is `c1d7e4a9f2b6`. Note that `app.main` also calls `Base.metadata.create_all` during startup, while Alembic manages incremental schema changes:
```bash
cd backend
alembic upgrade head                               # apply (or: make migrate)
alembic revision --autogenerate -m "describe it"   # create (or: make migrate-create msg="...")
alembic check                                      # fails if ORM models and DB differ
```
Review autogenerated migrations before applying them. PostgreSQL enum types are not dropped automatically when a table is removed.

---

## 4. Testing, Linting & CI

These are the same checks run by GitHub Actions (`.github/workflows/backend-ci.yml` and `.github/workflows/frontend-ci.yml`).

### Backend
```bash
cd backend
python -m pytest tests/ -v --tb=short      # or from repo root: make backend-test
ruff check .                               # or: make backend-lint
ruff format --check .                      # format with: make backend-format
```
Tests live in `backend/tests/unit/` and `backend/tests/api/`. Model, web, graph, and database calls are stubbed, so the test suite passes without Postgres, Neo4j, or live API keys (`/health/ready` accepts either status). Ruff and pytest configuration live in the root `pyproject.toml`.

### Frontend
```bash
cd frontend
npm run lint        # ESLint with --max-warnings 0 (or: make frontend-lint)
npm run typecheck   # tsc --noEmit
npm test            # Vitest + Testing Library in jsdom (or: make frontend-test)
npm run build       # tsc -b && vite build (or: make frontend-build)
```
Tests sit beside the code in `__tests__/` directories (plus `frontend/tests/`).

Run both sides from the repo root with `make test` and `make lint` (install both with `make install`).
