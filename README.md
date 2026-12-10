# Dusk: AI Research Workspace

Dusk is a source-grounded research workspace that answers questions from your own library. Add web pages, PDFs, Word documents, GitHub repositories, YouTube videos, or text/Markdown files; Dusk indexes them into pgvector and builds a per-user knowledge graph of typed research relationships in Neo4j. The Research Copilot streams cited answers across your library, your graph, and—when needed—the live web.

## What it does

- **Library & file uploads.** Add web pages, PDFs, Word `.docx` files, GitHub repositories, or YouTube videos by URL, or upload files directly (PDF, `.docx`, `.txt`, `.md`). URLs are inspected by magic bytes rather than extension or `Content-Type`, so a PDF or `.docx` link is extracted as that document. URLs pasted inside a chat message are also ingested and attached to the session automatically.
- **Unified research workspace.** Each session brings together three synchronized panels: collapsible **History & Sources** on the left, an interactive **Knowledge Map** in the center, and the **Research Copilot** on the right (docked on wide screens, floating or sheet on narrower viewports, preserving state across breakpoints). Open sessions persist as top-bar tabs.
- **Knowledge map.** Interactive concept graph scoped to your active session, a single selected source, or a multi-source comparison (`Ctrl/⌘`-click sources to compare side-by-side or inspect shared concepts). Entities are deduplicated across documents per user and linked with 17 typed research relationships (`SUPPORTS`, `CONTRADICTS`, `DEPENDS_ON`, `OUTPERFORMS`, etc.). Supports drag-and-drop or pasted links directly onto the canvas and background relation rebuilding.
- **Copilot chat.** Answers stream over Server-Sent Events with numbered inline citations, hover/click passage cards showing the exact evidence quotes, related graph connections, and typed research threads (`Gap`, `Tension`, `Deeper`). A collapsible research timeline shows every search, evidence verdict, dropped off-topic source, and retry behind an answer.
- **Universal search (`Ctrl/⌘+K`).** Instant debounced search across all of your sessions, library sources, knowledge-graph concepts, entities, and typed relations; selecting a hit jumps straight to the session, source, or concept on the map.
- **Memory & curiosity.** User interactions (`LIKES`, `DISLIKES`, `EXPLORED`, `CURIOUS_ABOUT`) in Neo4j and vector-indexed session memories in PostgreSQL personalize retrieval and drive suggested starter prompts.
- **Evaluation & monitoring (RAGAS).** Built-in CLI for synthetic test set generation, offline evaluation runs with baseline comparison and CI alert floors, plus optional sampled online quality monitoring in production.
- **Accounts.** Email and password registration/login, or Google sign-in via Google Identity Services.

## Architecture

A modular monolith: one React single-page app, one FastAPI service, PostgreSQL 16 + pgvector for relational data and embeddings, and Neo4j 5 for the per-user knowledge graph and user memory.

```mermaid
flowchart LR
    UI[React SPA<br/>Vite] -- REST + SSE --> API[FastAPI<br/>/api/v1]
    API --> Chat[Research chat<br/>LangGraph]
    API --> Ingest[Source ingestion<br/>URLs + uploads]
    API --> Search[Universal search]
    Ingest -- chunks + embeddings --> PG[(PostgreSQL 16<br/>+ pgvector)]
    Ingest -- entities + typed relations --> NEO[(Neo4j 5)]
    Chat --> PG
    Chat --> NEO
    Chat --> LLM[Google Gemini<br/>chat + embeddings]
    Chat -. optional sample .-> Eval[RAGAS online eval]
    Eval --> PG
    Ingest --> LLM
    Search --> PG
    Search --> NEO
```

**Ingestion** runs inside the `POST /sources` or `POST /sources/upload` request (and their `/sessions/{id}/sources*` equivalents): extract text (YouTube transcript, GitHub repository, PDF, Word `.docx`, HTML web page, or uploaded `.txt`/`.md`), chunk it, embed it with Gemini into `source_chunks`, then extract entities and typed research relations into Neo4j. Uploaded files are validated and parsed before anything is saved. If embedding fails, the source ends in `failed` and can be retried; if graph extraction fails, the source remains indexed.

**Chat** is an agentic corrective RAG pipeline (below), streamed to the browser over Server-Sent Events. Answers, citations, evidence quotes, graph relations, research threads, and the research trace are saved on the chat message, followed by session title/summary generation, session/user memory updates, and optional sampled RAGAS scoring.

### How answers are grounded: agentic corrective RAG

Research chat uses **agentic corrective RAG** built with LangGraph in [`backend/app/agent/`](backend/app/agent/): hybrid library and graph retrieval, followed by an LLM evidence check that drops off-topic sources and writes up to 3 targeted library search queries within a bounded retry budget.

```mermaid
flowchart LR
    Q([Question]) --> R[Retrieve<br/>pgvector + Neo4j]
    R --> E{Evidence check<br/>grade + refine + plan}
    E -->|sufficient or budget spent| G[Generate<br/>streamed cited answer]
    E -->|action: library, 1-3 queries| R
```

1. **Hybrid retrieval.** Each turn searches the user's library (pgvector cosine similarity plus whole-word keyword matching weighted by library-wide IDF) and knowledge graph (matched entities, typed neighbors, linked documents, and user memories), plus top session memories. Sources attached to the active session or linked through the graph rank higher. Short follow-ups inherit the previous question for retrieval context.
2. **Evidence check & knowledge refinement.** Before answering, a temperature-0 Gemini grader judges the numbered evidence excerpts strictly against the question (skipping only conversational turns under 4 words, or first-pass hits if `CHAT_GRADE_FIRST_PASS` is off). It sets aside off-topic library sources (`rejected`) so later retries never reintroduce them.
3. **Agentic query planning & retries.** When evidence is insufficient, the grader writes 1 to `CHAT_MAX_SEARCH_QUERIES` (default 3) standalone library search queries, decomposing multi-part questions when needed. Code enforces guardrails: max `CHAT_MAX_RETRIEVAL_RETRIES` (default 2) retries and no duplicate queries.
4. **Grounded synthesis & extras.** Evidence from all attempts is merged and deduplicated. The answer streams with deterministic `[n]` citations, server-computed passage quotes (no extra LLM call), grounded graph relations (`R1..`), and follow-up research threads (`GAP`, `TENSION`, `DEEPER`). If no relevant library or graph evidence is found, the assistant states plainly that the topic isn't covered in the current library.

| Setting (`backend/app/core/config.py`) | Default | Effect |
| --- | --- | --- |
| `CHAT_EVIDENCE_GRADING` | `True` | Enables the evidence check, off-topic source filtering, and planned retries |
| `CHAT_GRADE_FIRST_PASS` | `True` | Grades first-pass library hits too (off answers first-pass hits ungraded) |
| `CHAT_MAX_RETRIEVAL_RETRIES` | `2` | Maximum extra searches the grader may order per message |
| `CHAT_MAX_SEARCH_QUERIES` | `3` | Maximum queries generated per planned search |
| `RAG_MIN_SIMILARITY` / `RAG_STRONG_SIMILARITY` | `0.57` / `0.66` | Band requiring IDF keyword coverage vs. standalone semantic relevance threshold |

Each evidence check is an internal LLM call counted against the per-user `PIPELINE_LLM_RPM` limit (its tokens are never streamed). If grading errors or hits the rate limit, the pipeline fails open to answer generation.

**Fixed boundaries:** the first pass always searches the user's library and knowledge graph first rather than letting an LLM skip the library upfront, and answer generation itself does not invoke open-ended tool calls—the LangGraph loop owns tool dispatch and retry budgets.

## Tech stack

| Area | Components |
| --- | --- |
| Frontend | React 18, TypeScript, Vite 6, Tailwind CSS 4, Radix UI, TanStack Query, React Router v7, React Hook Form + Zod v4, Axios, React Flow (`@xyflow/react`) + `d3-force` for graph views, `react-markdown` (`remark-gfm`, `rehype-raw`) |
| Backend | Python 3.12, FastAPI, Pydantic v2, SQLAlchemy 2.0 (async, asyncpg), Alembic, structlog |
| AI & Evaluation | LangGraph, LangChain Google GenAI, Google Gemini (`gemini-2.0-flash` chat, `gemini-embedding-001` embeddings, 768 dimensions), RAGAS (synthetic test sets, offline runs, online monitoring), `sentence-transformers` cross-encoder reranker (debug endpoint) |
| Data | PostgreSQL 16 + pgvector, Neo4j 5 |
| External services | GitHub API (repository ingestion), YouTube transcripts, Google Identity Services (sign-in) |
| Extraction | trafilatura, BeautifulSoup, `pypdf`, `python-docx`, `youtube-transcript-api`, `yt-dlp` |
| Auth & security | PyJWT bearer tokens, bcrypt, `google-auth`, per-user/per-IP sliding-window rate limits (endpoints + pipeline), SSRF checks on URLs and redirects, prompt-injection sanitization, magic-byte upload validation |
| Testing & CI | pytest, Ruff, Vitest + Testing Library, ESLint, GitHub Actions |

## Repository layout

```text
backend/
  app/
    api/v1/       REST endpoints: health, auth, users, sources, sessions, chat, knowledge, search, graph-test
    agent/        Agentic corrective RAG LangGraph pipeline (graph, state, nodes, evidence quotes)
    services/     Ingestion, source lifecycle, extractors (web, PDF, DOCX, GitHub), chunking,
                  embeddings, chat streaming, sessions, search, session memory, suggestions, auth
    graph/        Neo4j knowledge-graph engine (entity resolution, 17 typed relations, graph search)
    memory/       Per-user Neo4j memory store and curiosity-driven starter prompts
    retrieval/    IDF keyword scoring, graph-fact formatting, cross-encoder reranker
    evaluation/   RAGAS judge, offline/online metrics, background monitor, CLI
    tools/        Multi-strategy YouTube transcript extraction
    utils/        SSRF URL validation, untrusted-text sanitization, token estimation
    db/, schemas/ SQLAlchemy models (10 tables) and Pydantic v2 schemas
  alembic/        Database migrations
  tests/          Unit and API tests
frontend/
  src/
    api/          Typed API modules: auth, sessions, sources, chat, knowledge, search
    app/          Router, providers, root layout
    features/     landing, marketing, auth, theme, research, workspace
                  (session flow, graph canvas, copilot chat, universal search)
    components/   Shared UI primitives (Radix UI), markdown renderer, brand/layout components
    lib/          Citation claim alignment, rate-limit manager, debouncing, formatting, motion
docs/             Architecture, AI workflows, API reference, RAGAS evaluation, development guide
```

## Quickstart

You need Docker and a Google AI Studio key (`GEMINI_API_KEY`).

1. Create the backend environment file and fill in `SECRET_KEY` and `GEMINI_API_KEY`:
   ```bash
   cp backend/.env.example backend/.env
   ```
2. Start everything (PostgreSQL + pgvector, Neo4j, backend with migrations, frontend):
   ```bash
   docker compose up --build      # or: make up
   ```
3. Open the app at http://localhost:5173. The API is at http://localhost:8000/api/v1, with Swagger at http://localhost:8000/docs (when `DEBUG=true`).

To run the apps outside Docker, start only the databases with `docker compose up -d postgres neo4j`, then:

```bash
# Backend (Python 3.12+)
cd backend
python -m venv .venv && source .venv/bin/activate   # Windows: .venv\Scripts\Activate.ps1
pip install "torch>=2.13.0" --index-url https://download.pytorch.org/whl/cpu
pip install -r requirements.txt
alembic upgrade head
uvicorn app.main:app --reload --port 8000

# Frontend (Node 20+), in another terminal
cd frontend
npm install
npm run dev
```

Run all tests with `make test` and all linters with `make lint`.

## Documentation

- [docs/architecture.md](docs/architecture.md): system design, knowledge graph model, database schema, security guardrails, state machines, frontend architecture
- [docs/ai-workflows.md](docs/ai-workflows.md): agentic corrective RAG pipeline, streaming events, knowledge graph extraction, memory, and tuning settings
- [docs/api.md](docs/api.md): REST and SSE endpoint reference
- [docs/evaluation.md](docs/evaluation.md): RAGAS metrics, synthetic test sets, offline runs, and production quality monitoring
- [docs/development.md](docs/development.md): environment variables, Google sign-in setup, Docker/local dev, migrations, testing, and CI
