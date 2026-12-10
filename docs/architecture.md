# System Architecture — AI Research Workspace

## 1. High-Level Architecture Overview

The AI Research Workspace (Dusk) is a modular monolith for source-grounded research. A React single-page app talks to one FastAPI service, which stores relational data and 768-dim vectors in PostgreSQL (pgvector) and the per-user knowledge graph and memory in Neo4j. The Copilot streams cited answers from an agentic corrective RAG pipeline, while universal search queries PostgreSQL and Neo4j in parallel and an optional RAGAS layer scores answer quality offline and in production.

```text
React SPA (Vite) -- HTTPS / SSE --> FastAPI /api/v1
                                       |
                                       +--> Research chat graph (app/agent/)
                                       |      retrieve: library (pgvector + IDF keywords) + knowledge graph (Neo4j) + session memories
                                       |      evaluate: grade evidence, drop off-topic sources, plan 1–3 library queries (bounded retries)
                                       |      generate: streamed cited answer + evidence quotes + graph relations + research threads
                                       |        \-> post-stream: session title/summary, session_memories, Neo4j memory, optional RAGAS eval
                                       |
                                       +--> Source ingestion (URLs + file uploads)
                                       |      extract (YouTube / GitHub / PDF / DOCX / HTML / TXT / MD) -> chunk -> embed (Gemini) -> pgvector
                                       |                                                                   \-> typed entity/relation extraction -> Neo4j
                                       |
                                       +--> Universal search (GET /search)
                                       |      PostgreSQL (sessions + sources) + Neo4j (entities + typed relations) concurrently
                                       |
                                       +--> Evaluation layer (app/evaluation/)
                                              offline CLI (synthetic test sets, runs, baseline diff) + sampled online monitoring -> answer_evaluations
```

| Service | Role | Configured by |
| --- | --- | --- |
| PostgreSQL 16 + pgvector | Accounts, sources, chunks with 768-dim embeddings, sessions, messages, citations, session memories, RAGAS evaluations | `DATABASE_URL`, `DATABASE_URL_SYNC` (Alembic) |
| Neo4j 5 | Per-user knowledge graph: documents, deduplicated entities, 17 typed research relations, and user memory | `NEO4J_URI`, `NEO4J_USER`, `NEO4J_PASSWORD` |
| Google Gemini | Chat and grader model (`LLM_MODEL`), 768-dim embeddings (`EMBEDDING_MODEL`), and RAGAS judge (`EVAL_JUDGE_MODEL`) | `GEMINI_API_KEY` |
| GitHub API | Repository tree and blob ingestion (optional token raises rate limit from 60 to 5,000 req/hr) | `GITHUB_TOKEN` |
| Google Identity Services | Optional OAuth ID-token sign-in (hidden when unset) | `GOOGLE_CLIENT_ID` |

See [ai-workflows.md](ai-workflows.md) for the chat, extraction, and memory pipelines, [api.md](api.md) for the REST/SSE endpoints, and [evaluation.md](evaluation.md) for RAGAS evaluation and monitoring.

---

## 2. Backend Architecture

### Core Modules (`backend/app/`)
- **`main.py`**: App factory, lifespan (enables `uuid-ossp` and `vector` extensions and calls `Base.metadata.create_all`), CORS, request logging middleware, and exception handlers returning the `{"error": {code, message, details}}` envelope. All routes mount under `/api/v1`; `/docs` and `/redoc` are enabled only when `DEBUG=true`.
- **`api/`**: REST endpoints (`/health`, `/auth`, `/users`, `/sources`, `/sessions`, `/chat`, `/knowledge`, `/search`, `/graph-test`), `deps.py` (JWT user and async DB session dependencies), and `uploads.py` (streamed multipart upload reader enforcing `MAX_UPLOAD_SIZE_MB`).
- **`core/`**: Settings (`config.py`, single source of truth read from `backend/.env`), PyJWT and bcrypt helpers (`security.py`), structlog logging (`logging.py`), typed exception hierarchy (`exceptions.py`), and sliding-window rate limiting (`rate_limit.py`: per-user or per-IP endpoint limits plus per-user `PIPELINE_*_RPM` limits on LLM, embedding, graph, and RAG calls).
- **`db/`**: Async SQLAlchemy 2.0 engine/session factory (`session.py`) and declarative ORM models (Section 3).
- **`schemas/`**: Pydantic v2 request/response models plus shared offset pagination bounds (`pagination.py`: `skip >= 0`, `1 <= limit <= 100`).
- **`services/`**: Domain logic.
  - `source_service.py` runs ingestion, library filtering/counting (`GET /sources/`, `GET /sources/counts`), URL deduplication, upload deduplication, and abandoned-ingest cleanup. `source_lifecycle.py` owns `Source.status` transitions (Section 5).
  - `extractors/` turns links and uploaded files into clean text: `document.py` (`extract_url`, `extract_upload` with magic-byte detection and encoding fallback), `fetch.py` (redirect-by-redirect SSRF-checked downloader capped at `MAX_UPLOAD_SIZE_MB`), `pdf.py` (`pypdf`), `word.py` (`python-docx`), `web.py` (`trafilatura` + BeautifulSoup), and `github_repo.py` (GitHub Git Trees + Blobs API, up to 300 text files <= 300 KB each). YouTube transcripts come from `tools/youtube_transcript.py`.
  - `chunking.py` (character chunking with paragraph/line/space boundary preference) and `embedding_service.py` (Gemini embeddings in batches of 64, no local fallback).
  - `session_service.py` (CRUD, source ownership validation, SQL `source_count`, LLM title/summary generation with deterministic fallback), `chat_service.py` (URL auto-ingestion from messages, SSE streaming, `FollowUpStreamFilter`, `AnswerLineLimiter`, citation/extras persistence, post-stream memory & eval hooks), `search_service.py` (universal search across Postgres and Neo4j concurrently), `memory_service.py` (pgvector session memories), `suggestion_service.py` (title-free fallback research threads), `retrieval_service.py` (hybrid search + cross-encoder reranking for `/graph-test/retrieve`), and `auth_service.py` (email/password and Google ID-token sign-in).
- **`agent/`**: Agentic corrective RAG LangGraph workflow (`graph.py`), state (`state.py`), nodes (`nodes.py`), and zero-LLM evidence-quote selection (`evidence.py`).
- **`graph/engine.py`**: Neo4j knowledge graph engine—LLM extraction into a fixed 17-relation research vocabulary, per-user fuzzy entity resolution, document/universal/memory graph queries, `search_graph` for universal search, background re-extraction with orphan cleanup, and automatic lazy reconnection every 30 seconds (`NEO4J_RETRY_SECONDS`).
- **`memory/store.py`**: Per-user memory in Neo4j (`LIKES`, `DISLIKES`, `EXPLORED`, `CURIOUS_ABOUT`), automatic chat-concept matching, and the curiosity prompt engine (parallel graph queries -> Gemini synthesis with heuristic fallback and 3-minute hash-validated cache).
- **`retrieval/`**: Whole-word IDF keyword extraction and scoring (`keywords.py`), numbered graph-fact formatting (`graph_facts.py`), and a cross-encoder reranker (`reranker.py`, `cross-encoder/ms-marco-MiniLM-L-6-v2`, used only by `/graph-test/retrieve`).
- **`evaluation/`**: RAGAS evaluation layer (`judge.py`, `metrics.py`, `online.py`, `cli.py`) for synthetic test set generation, offline evaluation runs, and non-blocking sampled online monitoring.
- **`tools/`**: Runtime external adapters: multi-strategy YouTube transcript extraction (`youtube_transcript.py`: `youtube-transcript-api` -> watch-page `captionTracks` timedtext scrape -> `yt-dlp`).
- **`utils/text_security.py`**: SSRF URL validation (`ensure_public_url`), untrusted-text sanitization (`sanitize_untrusted_text`), and token estimation.

### Source Ingestion
`POST /sources/` (or `POST /sessions/{id}/sources`) creates a link source and ingests it inside the request. `POST /sources/upload` (or `POST /sessions/{id}/sources/upload`) ingests a file upload: `extract_upload` validates and reads text before any DB row is created (returning 413, 415, or 422 on invalid files), deduplicates identical uploads by SHA-256 `content_hash`, and runs steps 2–3. URLs pasted inside chat messages are also auto-ingested and linked to the session before retrieval.

1. **Extract (links)**: YouTube URLs use `YouTubeTranscriptTool` and GitHub URLs use `GitHubRepoExtractor`. Everything else—or a failed special case—falls through to `extract_url` (`services/extractors/document.py`), which downloads the payload once (SSRF check on every redirect hop, max 5 redirects, capped at `MAX_UPLOAD_SIZE_MB`) and inspects its first bytes: `PdfExtractor` (`pypdf`), `DocxExtractor` (`python-docx`), or `WebExtractor` (HTML). `source_type` is corrected to match the detected format (`pdf`, `docx`, or `website`). Unreadable files raise `ExtractionError`, whose message is stored in `metadata.error`.
2. **Chunk and embed**: Text is split (`max_chunk_size=1200`, `overlap=150` characters), embedded into 768-dim vectors with Gemini (`gemini-embedding-001`), and stored in `source_chunks`. If Gemini embeddings are unavailable or rate-limited, nothing is saved and the source ends in `failed`.
3. **Graph**: The first 2,500 characters are sent to `Neo4jGraphEngine.extract_graph_from_text` to extract entities (with descriptions) and typed research relationships into Neo4j, then the user's curiosity prompt cache is invalidated. Graph failures are non-fatal and leave the source `indexed`.

### Knowledge Graph Data Model (Neo4j)
Every user's knowledge graph is isolated inside Neo4j:
- **Nodes**: `(:User {id})`, `(:Document {id: source_id, title})`, and extracted entity nodes (`Concept`, `Person`, `Technology`, `Organization`, etc., sanitized via `_sanitize_label`). New entity IDs are scoped to the owner as `{user_id}:{entity_key}` so two users never share a node.
- **Entity resolution**: Before writing extracted nodes, `_resolve_nodes` matches normalized keys (lowercased, punctuation collapsed, leading articles stripped) against the user's existing entities—matching exact names, plurals, and close typos (`SequenceMatcher >= 0.85` for 5+ letter words starting with the same letter and containing no digits), preferring the existing entity mentioned by the most other documents.
- **Structural & memory edges**: `(Document)-[:EXTRACTED_FROM]->(User)`, `(Document)-[:MENTIONS]->(Entity)`, and `(User)-[:LIKES | :DISLIKES | :EXPLORED | :CURIOUS_ABOUT]->(Entity)`.
- **Typed research relationships (17)**: Only edges from `RESEARCH_RELATIONSHIPS` are stored and queried between entities (`SUPPORTS`, `CONTRADICTS`, `EXTENDS`, `CAUSES`, `CORRELATES_WITH`, `ENABLES`, `DEPENDS_ON`, `USES`, `EVALUATED_ON`, `MEASURED_BY`, `OUTPERFORMS`, `CONTRASTS_WITH`, `APPLIED_TO`, `LIMITED_BY`, `IS_A`, `PART_OF`, `PROPOSED_BY`), with common model synonyms folded via `RELATION_ALIASES` and everything else dropped.

---

## 3. Database Schema

PostgreSQL 16+ with the `uuid-ossp` and `pgvector` extensions. Incremental migrations live in `backend/alembic/versions/`; the current head is `c1d7e4a9f2b6`.

| Table | Contents |
| --- | --- |
| `users` | Email (unique), name, `password_hash` (null for Google-only accounts), `avatar_url`, `is_active` |
| `oauth_accounts` | Linked sign-in providers (`provider`, `provider_account_id` unique), optional encrypted tokens, expiry |
| `sources` | Per-user library: `source_type`, `title`, `canonical_uri`, `external_id`, `mime_type`, extracted `content_text`, SHA-256 `content_hash`, `metadata` JSON (chunk count, filename, size, page count, author, errors), `status`, `last_indexed_at`. Unique on `(user_id, canonical_uri)` |
| `source_chunks` | Chunk text, `chunk_index`, `token_count`, `metadata` JSON, and a 768-dim `embedding` vector |
| `research_sessions` | Conversations: `title`, `status`, `source_policy`, `mode` (legacy enum, unified to `research`), `session_summary`, `memory_summary`, `last_activity_at` |
| `session_sources` | Join table attaching sources to sessions: composite PK `(session_id, source_id)`, `added_at`, `is_primary` |
| `chat_messages` | `role`, `content`, `status`, `suggested_questions`, `research_trace`, and `answer_extras` (evidence quotes, graph relations, research threads) |
| `message_citations` | `citation_index`, nullable `source_id` (null for web and graph citations), and `locator` JSON (snippet, title, URI, chunk index, `source_type`, `retrieved_via`, `matched_entities`) |
| `session_memories` | Per-session extracted insights (`type`, `content`, `source_message_id`, `importance`, 768-dim `embedding`) |
| `answer_evaluations` | Online RAGAS scores per sampled assistant reply: `message_id`, `session_id`, `created_at`, `judge_model`, `faithfulness`, `answer_relevancy`, `context_precision`, `context_count`, and `errors` JSON |

Deleting a user, session, source, or message cascades to dependent rows (`session_memories.source_message_id` sets null).

Answer evidence, graph relations, research threads, and research traces live as JSON columns on `chat_messages` rather than separate tables (migration `b9e5d3a7c1f8` dropped legacy unused tables).

---

## 4. Security & Quality Guardrails

1. **Authentication**: Stateless `HS256` JWT bearer tokens via PyJWT (`JWT_ACCESS_TOKEN_EXPIRE_MINUTES`, default 24 h) and bcrypt password hashes via `passlib`. Google sign-in verifies the Google ID token signature, audience, expiry, and issuer server-side and links to an existing account with the same verified email.
2. **Tenant isolation & ownership**: Every PostgreSQL query scopes by `user_id`. Creating a session with `source_ids` or attaching an existing source (`PUT /sessions/{id}/sources/{source_id}`) verifies the caller owns both the session and every source, returning 404 for unknown or foreign IDs so IDs cannot be probed. Neo4j entity IDs are user-prefixed and every graph read traverses `(:User {id: $user_id})`.
3. **Rate limiting**: Thread-safe in-memory sliding-window limiter (`core/rate_limit.py`) enforces per-user (authenticated) or per-IP (unauthenticated, honoring `X-Forwarded-For` / `X-Real-IP`) limits on every endpoint, plus per-user `PIPELINE_*_RPM` caps on LLM, embedding, Neo4j, and RAG calls. Responses include `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset`; 429s include `Retry-After`. `GET /api/v1/health/limits` catalogs every limit.
4. **SSRF protection**: `ensure_public_url()` (`utils/text_security.py`) rejects non-http(s) URLs, blocked hostnames (`localhost`, loopback, `metadata.google.internal`), and any hostname resolving to non-global or multicast IPs. `create_source` runs it before saving (422 on unsafe URLs), and `fetch_url` re-runs it on every manual redirect hop (up to 5). GitHub and YouTube ingestion call fixed public hosts. (DNS rebinding between check and connect is not pinned.)
5. **Upload validation**: Multipart uploads stream with a hard `MAX_UPLOAD_SIZE_MB` (default 50 MB) cap (`uploads.py`). Office formats are verified by magic bytes (`looks_like_pdf`, `looks_like_docx`); plain text and Markdown require allow-listed extensions (`.txt`, `.md`, `.markdown`). Legacy `.doc` and binary files are rejected with 415; empty, encrypted, or corrupt files return 422 before any row is created.
6. **Prompt injection & Cypher injection defense**: External text is treated strictly as untrusted data (with `sanitize_untrusted_text()` stripping control characters and filtering common override headers). Dynamic Cypher labels and relationship types are restricted through strict allow-lists (`RESEARCH_RELATIONSHIPS`, `MEMORY_RELATIONSHIPS`) and `_sanitize_label()`.
7. **Deterministic citations & bounded loops**: Citations index strictly into server-built numbered sources, and only sources cited in the final text are returned. Evidence-check retries are capped at `CHAT_MAX_RETRIEVAL_RETRIES`, and streamed output is bounded by `CHAT_MAX_ANSWER_LINES` and `CHAT_MAX_OUTPUT_TOKENS`.
8. **Error envelope & docs gating**: Application exceptions return `{"error": {"code", "message", "details"}}`; unhandled exceptions return 500 `INTERNAL_ERROR` without internals. Interactive OpenAPI docs (`/docs`, `/redoc`) are disabled when `DEBUG=false`.

---

## 5. State Machines

Lifecycles with failure paths or races are defined in one place each. Change the machine, not its callers.

| Lifecycle | Where it's defined | States |
| --- | --- | --- |
| Chat turn | `frontend/src/features/workspace/copilot/chatTurn.ts` (pure reducer) | `idle → thinking ⇄ streaming → idle` |
| Source added in the UI | `frontend/src/features/workspace/pendingIngest.ts` (pure reducer) | `ingesting (reading → indexing) → ready \| failed`, `failed → ingesting` |
| Library source added to a session | `frontend/src/features/workspace/libraryAdd.ts` (pure reducer) | `idle → adding → idle \| error`, `error → adding` |
| Source ingestion | `backend/app/services/source_lifecycle.py` (`TRANSITIONS`) | `pending → processing → indexed \| failed`, `indexed → stale`, `failed \| stale \| indexed \| processing (expired lease) → processing` |
| Session status | `backend/app/services/session_lifecycle.py` (`TRANSITIONS`) | `draft → active \| archived`, `active ⇄ archived` |
| Evidence retrieval loop | `backend/app/agent/graph.py` (LangGraph) | `retrieve → evaluate (grade + refine + plan) → retrieve \| generate` |

Rules these rely on:

- `Source.status` is only written through `transition_source()`.
- `ResearchSession.status` is only written through `transition_session()`. A session starts as `draft`; repeating its current status changes nothing.
- A pending-source event applies only while that row is still ingesting on the attempt the event names. A library-add result applies only to the request that is still `adding`.
- Only Gemini embeddings are ever stored; there is no local fallback. When Gemini is down, rate-limited, or has no `GEMINI_API_KEY`, `generate_embeddings` raises `EmbeddingUnavailable`, nothing is saved, the source ends in `failed`, and adding it again retries. At query time, library search is skipped cleanly.
- An in-flight source is only trusted for `INGEST_LEASE` (15 minutes). Ingestion runs inside the request, so a crash leaves nothing to finish it; after the lease, the next library listing (`skip=0`) marks it `failed`, and adding the URL again takes it over.
- The server does not save failed or stopped chat replies. The reducer keeps them in `unsaved` and overlays them on history syncs.
- One chat turn runs at a time, and switching to another session cancels the active stream.

Short-lived UI state (dialogs, hover, drag, delete popovers backed by React Query mutations) stays as plain `useState`.

---

## 6. Frontend Architecture

React 18 + TypeScript, built with Vite 6. Styling uses Tailwind CSS v4 with Radix UI primitives (`components/ui/`). Server state uses TanStack Query (`useQuery` and `useInfiniteQuery`), and HTTP uses Axios (`api/client.ts`, which attaches the Bearer token from `localStorage`, triggers `notifySessionExpired()` on 401 when a token was present, and forwards 429 responses to `rateLimitManager`). The knowledge map uses React Flow (`@xyflow/react`) with `d3-force` layout.

### Workspace Layout & Interactions (`features/workspace/`)
- **Three-panel session flow (`UnifiedWorkspace.tsx`, `SessionFlow.tsx`, `workspaceLayout.ts`)**:
  - **Left column (`FlowSources.tsx`, `SessionsRail.tsx`, `SourcesDock.tsx`)**: Collapsible (`Ctrl/⌘+B`) to a 56 px icon rail; displays inline session history and the open session's paged sources, plus a "Your library" overlay (`SourcesDock`) with server-side search, kind filter chips (`GET /sources/counts`), and one-click attach (`PUT /sessions/{id}/sources/{source_id}`).
  - **Center board (`GraphCanvas.tsx`, `ConceptMap.tsx`, `EntityNavigator.tsx`, `RelationshipChips.tsx`)**: Knowledge map scoped to the active session, a single selected source, or a multi-source comparison (`Ctrl/⌘`-click 2+ sources for side-by-side comparison and Shared-concept view). Supports typed relation filter chips, concept inspector overlay, drag-and-drop files/URLs, pasting links onto the workspace, and background relation rebuilds.
  - **Right column / Floating Copilot (`CopilotChat.tsx`, `useMovableNode.ts`)**: Responsive across four breakpoints: docked as the third column from `1280px` (`400px` normal, `560px` expanded, or collapsed to a `56px` rail), floating inside the map's bottom-right corner at `1024–1279px`, floating over the stacked flow (or minimized to a corner pill) at `768–1023px`, and opening as a sheet below `768px`. `useMovableNode` portals one persistent DOM node between slots so resizing across breakpoints preserves unsent input, focus/caret, and scroll position.
- **Split floating top bar (`FloatingBar.tsx`, `UniversalSearch.tsx`, `SessionTabs.tsx`)**: Left pill holds the brand mark and inline **Universal Search** (`Ctrl/⌘+K`, 250 ms debounce, keyboard navigation, grouped into Sessions, Sources, Concepts, Entities, and Relations); right pill holds persisted open session tabs (`localStorage`), New Research (`Ctrl/⌘+N` or `Ctrl/⌘+T`), Ask (`Ctrl/⌘+J`), theme toggle, and user menu.
- **Cross-highlighting & paging (`useWorkspaceData.ts`, `useSessionsList.ts`)**: Hovering/selecting a source, opening a citation `[n]` in chat, or picking a concept highlights matching rows, nodes, and citations across all panels. Lists load incrementally in pages of 20; `useSourceLookup` resolves any uncached source IDs (e.g., from citations or search hits) on demand via `GET /sources/?ids=...`.
- **Dynamic backdrop (`WorkspaceBackdrop.tsx`, `workspaceScenes.ts`)**: Rotates landscape scenes as sources begin ingesting or answers stream.

### Directory Layout (`frontend/src/`)

| Path (`frontend/src/`) | Contents |
| --- | --- |
| `app/` | Router (`router.tsx`), providers (`providers.tsx`), root layout (`RootLayout.tsx`), `HomeRoute.tsx`. Both `/` and `/sessions/:sessionId` mount `HomeRoute` so the workspace stays mounted when the first message creates a session |
| `api/` | One client module per backend area: `client`, `auth`, `sessions`, `sources`, `chat`, `knowledge`, `search` |
| `features/landing/`, `features/marketing/` | Route entry (`LandingPage.tsx`), signed-out marketing page, interactive architecture diagrams, 404 page |
| `features/auth/` | Auth dialog (opened over any route via `authEvents.ts`), Google Identity Services button, logout confirmation, `useAuth` |
| `features/workspace/` | Signed-in workspace (`UnifiedWorkspace.tsx`), `SessionFlow`, `FloatingBar`, `SessionTabs`, `openTabs`, `floatingWindows`, `workspaceLayout`, `useMovableNode`, `useWorkspaceData`, `useSessionsList`, `WorkspaceBackdrop`, `PipelineStrip` |
| `features/workspace/canvas/` | Knowledge map views: `GraphCanvas`, `ConceptMap`, `conceptMapLayout`, `MapSketch`, `graphView`, `EntityNavigator`, `RelationshipChips`, `SourcesDock`, `AddSource` |
| `features/workspace/copilot/` | Streaming chat: `CopilotChat`, `useResearchChat`, `chatTurn` reducer, `ResearchActivity`, `researchProgress`, `IngestStatus`, `useStarterQuestions`, and answer subcomponents (`CitationCard`, `citationPassage`, `RelationMap`, `ResearchThreads`) |
| `features/workspace/flow/` | Session flow container (`SessionFlow`), session source/history column (`FlowSources`), source detach popover |
| `features/workspace/search/` | Universal search combobox (`UniversalSearch.tsx`) and result grouping/highlighting (`searchRows.ts`) |
| `features/research/`, `features/theme/` | Session deletion popover; light/dark theme provider and hook |
| `components/` | Radix UI primitives (`components/ui/`), `RateLimitPopup`, `MarkdownRenderer`, `Wordmark`, `TopBar`, `AppShell`, icons |
| `lib/` | Citation parsing (`claimKey` mirrors backend `claim_key`), `rateLimitManager`, `apiError`, `useDebouncedValue`, formatters, motion helpers |

The Vite dev server proxies `/api` to `http://localhost:8000` (overridable via `VITE_PROXY_TARGET` in `vite.config.ts`).
