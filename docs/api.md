# API Reference — AI Research Workspace

Base URL: `http://localhost:8000/api/v1`. Interactive docs (Swagger at `/docs`, ReDoc at `/redoc`) are served when `DEBUG=true`.

## Conventions

- **Auth**: every endpoint except `/health*`, `/auth/register`, `/auth/login`, `/auth/google`, and `/auth/google/config` requires `Authorization: Bearer <access_token>`.
- **Response shape**: `/auth`, `/users`, and `/health` wrap results as `{"data": ..., "meta": {}}`. `/sources`, `/sessions`, `/chat`, `/knowledge`, and `/search` return the resource directly.
- **Pagination**: offset-paged list endpoints accept `skip` (`>= 0`, default `0`) and `limit` (`1..100`, default `20`).
- **Errors**: application errors return `{"error": {"code": "NOT_FOUND", "message": "...", "details": {}}}`. FastAPI request validation errors (422) and plain `HTTPException`s (e.g. 404 on missing session/source) use FastAPI's `{"detail": ...}` shape.
- **Rate limits**: every endpoint enforces a per-user sliding-window limit (per IP when unauthenticated), configured by `RATE_LIMIT_*` settings. Responses include `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset`; 429 responses also include `Retry-After`. `GET /health/limits` lists every endpoint and pipeline limit.
- IDs are UUIDs; timestamps are ISO 8601 with time zone.

---

## 1. Health (`/health`)

| Method & path | Auth | Returns |
| --- | --- | --- |
| `GET /health` | – | `{"data": {"status": "healthy"}, "meta": {}}` (liveness) |
| `GET /health/ready` | – | `{"data": {"status": "ready" \| "not_ready", "database": "connected" \| "disconnected"}, "meta": {}}` |
| `GET /health/limits` | – | Every registered endpoint and pipeline rate limit, with `meta.total` |

---

## 2. Authentication (`/auth`)

### Register — `POST /auth/register` → 201
```json
{ "email": "user@example.com", "password": "at-least-8-chars", "name": "Ada" }
```
Returns `{"data": User, "meta": {}}`. A duplicate email returns 409 `CONFLICT`.

### Login — `POST /auth/login`
```json
{ "email": "user@example.com", "password": "..." }
```
Returns `{"data": {"access_token": "eyJ...", "token_type": "bearer"}, "meta": {}}`. Google-only accounts (no password hash) cannot use password login.

### Google sign-in
- `GET /auth/google/config` → `{"data": {"enabled": true, "client_id": "..."}, "meta": {}}`. `enabled` is `false` when `GOOGLE_CLIENT_ID` is unset.
- `POST /auth/google` with `{"credential": "<Google ID token>"}` → same token response as login. Verifies the token server-side and links to an existing account with the same verified email (or creates a passwordless user). Returns 503 `GOOGLE_AUTH_DISABLED` if unconfigured.

### Current user — `GET /auth/me`
Returns `{"data": User, "meta": {}}`.

### Logout — `POST /auth/logout`
Stateless; the client discards its token. Returns `{"data": {"message": "Logged out"}, "meta": {}}`.

**User**: `{ "id", "email", "name", "is_active", "created_at" }`

---

## 3. Users (`/users`)

`PATCH /users/me` with `{"name": "New name"}` (1–255 chars when provided) → `{"data": User, "meta": {}}`.

---

## 4. Sources (`/sources`)

A source is an item in the user's library. Creating or uploading one ingests it inside the request (extract, chunk, embed, then graph extraction), so the response already shows `indexed` or `failed`.

| Method & path | Body / query | Returns |
| --- | --- | --- |
| `GET /sources/` | `skip`, `limit` (1–100, default 20), `q` (title/URL match, max 200), `kind` (`pdf \| youtube \| github \| web \| notes`), `ids` (repeatable UUIDs, max 200) | `Source[]`, most recently indexed first (at `skip=0`, also fails expired in-flight ingests) |
| `GET /sources/counts` | – | `{"total": n, "by_kind": {"pdf": n, "youtube": n, "github": n, "web": n, "notes": n}}` |
| `GET /sources/{source_id}` | – | `Source` (404 if not found or not owned) |
| `POST /sources/` | `SourceCreate` | `Source` (201) |
| `POST /sources/upload` | multipart: `file`, `title`? | `Source` (201); see **File upload** |
| `DELETE /sources/{source_id}` | – | 204; also removes its chunks, session links, and citations |

**SourceCreate**: a source added by link; `url` is required (1–1024 chars). There is no raw-text source—files go through **File upload**, and unknown fields (such as the removed `content`) fail with 422 (`extra="forbid"`).
```json
{ "url": "https://github.com/owner/repo", "title": "optional", "source_type": "github" }
```
`source_type` is optional and inferred from the URL when absent. It accepts `website`, `pdf`, `youtube`, `github`, `notion`, `txt`, `markdown`, `docx`, `web_search_result`, and the aliases `web`, `url`, `link`, `docs`, `doc`, `video`, `git`, `repo`, `md`, `text`. Adding a URL the user already has returns the existing source: as-is when indexed with chunks, joined when its ingestion is still running within `INGEST_LEASE` (15 minutes), and re-ingested otherwise. A URL that isn't http(s), or whose host is or resolves to a private/internal address, returns 422 `VALIDATION_ERROR` without saving anything. For non-YouTube, non-GitHub URLs, the file is downloaded once (max `MAX_UPLOAD_SIZE_MB`, SSRF-checked on every redirect) and detected from its first bytes (`pypdf`, `python-docx`, or HTML); `source_type` is corrected to `pdf`, `docx`, or `website`. Scanned/encrypted PDFs, legacy `.doc` files, and unsupported binaries end in `failed` with the reason in `metadata.error`.

**File upload**: `POST /sources/upload` (or `POST /sessions/{id}/sources/upload`) accepts `multipart/form-data` with `file` and optional `title`. Supported formats: PDF, Word `.docx`, plain text (`.txt`), and Markdown (`.md`, `.markdown`). PDF and Word are recognized from magic bytes; text/Markdown are recognized by extension so other `text/*` formats (`.csv`, `.json`, `.html`, …) are rejected. Extraction runs before saving, so unreadable files leave no row behind:

| Problem | Response |
| --- | --- |
| Larger than `MAX_UPLOAD_SIZE_MB` (default 50) | 413 `FILE_TOO_LARGE` |
| Unsupported format (image, legacy `.doc`, `.csv`, …) | 415 `UNSUPPORTED_FILE_TYPE`, listing supported formats in `message` |
| Supported format but unreadable (scanned PDF with no text, password-protected, damaged, empty) | 422 `VALIDATION_ERROR`, with the reason in `message` |

Uploaded sources have `canonical_uri: null`, `mime_type` from the upload, `source_type` from the detected format, and `metadata.filename`, `metadata.size_bytes`, plus `metadata.page_count` and `metadata.author` when present. Title resolves in order: `title` field → document metadata title → filename without extension. Re-uploading a file whose extracted text matches an existing upload's SHA-256 `content_hash` reuses that source. Only extracted text is persisted, not the raw binary file.

**Source**:
```json
{
  "id": "…", "user_id": "…", "source_type": "website", "title": "…",
  "canonical_uri": "https://…", "external_id": null, "mime_type": null,
  "status": "pending | processing | indexed | failed | stale",
  "chunk_count": 12, "metadata": { "chunk_count": 12, "error": "…" },
  "created_at": "…", "updated_at": "…", "last_indexed_at": "…"
}
```

---

## 5. Sessions (`/sessions`)

A session is one research conversation with its attached sources.

| Method & path | Body / query | Returns |
| --- | --- | --- |
| `GET /sessions/` | `skip`, `limit` (1–100, default 20), `status` (`all \| active \| archived`), `sort` (`last_activity \| newest \| most_sources \| title`), `pinned` (`bool`) | `Session[]`, filtered and sorted on the server |
| `POST /sessions/` | `{"title"?, "source_policy"?, "source_ids"?}` | `Session` (201); 404 if any `source_id` doesn't exist or isn't owned by the caller |
| `GET /sessions/{session_id}` | – | `Session` (404 if not found or not owned) |
| `PATCH /sessions/{session_id}` | `{"title"?, "status"?, "source_policy"?, "session_summary"?, "is_pinned"?}` | `Session` |
| `DELETE /sessions/{session_id}` | – | 204; deletes its messages, memories, evaluations, and source links (not the library sources) |
| `GET /sessions/{session_id}/sources` | `skip`, `limit` (1–100, default 20) | `Source[]`, most recently added first; 404 for unknown session |
| `GET /sessions/{session_id}/source-ids` | – | `UUID[]` (all source IDs in the session, lightweight for map scoping and counts); 404 for unknown session |
| `POST /sessions/{session_id}/sources` | `SourceCreate` | `Source` (201): creates or reuses the source, then attaches it |
| `POST /sessions/{session_id}/sources/upload` | multipart: `file`, `title`? | `Source` (201): validates session ownership first (404 if unknown), then uploads and attaches |
| `PUT /sessions/{session_id}/sources/{source_id}` | – | 204; idempotently attaches an existing library source to the session (404 unless caller owns both) |
| `DELETE /sessions/{session_id}/sources/{source_id}` | – | 204; detaches only (does not delete the source from the library) |

**Session**:
```json
{
  "id": "…", "user_id": "…", "title": "…",
  "status": "draft | active | archived",
  "source_policy": "source_only | source_first",
  "session_summary": "… | null",
  "is_pinned": false,
  "source_count": 3,
  "last_activity_at": "…", "created_at": "…", "updated_at": "…"
}
```
`source_policy` defaults to `source_first`. Attached sources are fetched via `GET /sessions/{session_id}/sources` rather than embedded on the session object.

---

## 6. Chat (`/chat`)

### History — `GET /chat/sessions/{session_id}/messages`
Returns `ChatMessage[]` oldest first, or `[]` for a session that isn't the caller's:
```json
{
  "id": "…", "session_id": "…", "role": "user | assistant | system", "content": "markdown",
  "status": "pending | streaming | completed | failed", "created_at": "…",
  "citations": [{
    "id": "…", "citation_index": 1, "source_id": "… | null",
    "locator": {
      "snippet": "…", "source_title": "…", "canonical_uri": "…",
      "chunk_index": 3, "source_type": "…",
      "retrieved_via": "library | session | graph",
      "matched_entities": ["…"]
    }
  }],
  "suggested_questions": ["…"], "research_trace": { … }, "answer_extras": { … }
}
```

### Send a message — `POST /chat/sessions/{session_id}/chat`
```json
{ "content": "How does corrective RAG refine library retrieval?" }
```
A session that doesn't exist or isn't the caller's returns 404 `NOT_FOUND` before streaming starts. Any URLs detected in `content` are automatically ingested and attached to the session before retrieval runs. Otherwise the response streams `text/event-stream`, where each event is one `data: <json>` line:

| Event | Example |
| --- | --- |
| Step started | `{"status": "step", "stage": "retrieve", "step": "Searching your library and knowledge graph", "source": "library"}` (`query` included on retries) |
| Search finished | `{"status": "search", "source": "library", "query": "…", "found": 5}` |
| Evidence check | `{"status": "evidence", "sufficient": false, "reason": "…", "dropped": 1, "queries": ["…"], "retry": {"source": "library", "query": "…", "attempt": 1, "max_attempts": 2}, "step": "…"}` |
| Answer text | `{"delta": "…"}` |
| Generation failed | `{"error_code": "rate_limited \| provider_credits \| provider_quota \| generation_failed", "error": "user-facing message"}` |
| Done | `{"done": true, "message_id": "…", "content": "…", "citations": [...], "suggestions": [...], "research_trace": {...}, "extras": {...}, "session_title"?: "…", "session_summary"?: "…"}` |

The user message is saved when the request starts; the assistant message (plus citations, `research_trace`, and `answer_extras`) is saved only when non-empty answer text completes. After the `done` event, the backend schedules optional RAGAS online evaluation (if `EVAL_ONLINE_ENABLED=true`), persists a `session_memories` embedding, and records matched entities in Neo4j user memory. Field meanings for `research_trace` and `extras` are in [ai-workflows.md](ai-workflows.md#6-streaming-events-serviceschat_servicepy).

---

## 7. Knowledge Graph (`/knowledge`)

The graph lives in Neo4j and is scoped to the current user.

| Method & path | Params / body | Returns |
| --- | --- | --- |
| `GET /knowledge/graphs` | `skip` (default 0), `limit` (default 20) | `[{id, title, description, type: "universal" \| "document" \| "memory", source_id, node_count, edge_count, top_entities, created_at}]` |
| `GET /knowledge/graph` | `graph_id`: `universal` (default), `memory`, or one of the caller's source IDs | `{"nodes": [{id, label, type, description?}], "edges": [{source, target, relationship, description?}]}`; empty for a source ID that isn't the caller's |
| `GET /knowledge/graphs/{graph_id}` | – | same as above, by path |
| `POST /knowledge/graph/reextract` | – | `{"queued": n, "already_running": false}`; rebuilds typed relations for every indexed source in the background (default limit 2/hour) |
| `POST /knowledge/memory/interact` | `{"action": "LIKES \| DISLIKES \| EXPLORED \| CURIOUS_ABOUT", "target_node_id", "target_label"?, "target_type"?: "Concept"}` | `{"status": "success"}`; any other `action` is a 422, and `target_type` is sanitized to letters/digits |
| `GET /knowledge/memory/curiosity` | `refresh` (bool, default `false`) | `{"suggested_prompts": [...], "curiosity_map": [...]}`; prompts are cached per user for 3 minutes (invalidated when the graph changes); `suggested_prompts` is empty when the user has no graph yet |

---

## 8. Universal Search (`/search`)

Single-query search across all of the authenticated user's research data, running PostgreSQL (sessions + sources) and Neo4j (entities + typed research relations) concurrently. Rate-limited by `RATE_LIMIT_SEARCH` (default 90/min).

### Search everything — `GET /search`

| Query param | Type / bounds | Default | Notes |
| --- | --- | --- | --- |
| `q` | string (1–200 chars, required) | – | Whitespace-normalized search term |
| `limit` | int (`1..20`) | `5` | Maximum hits returned per group |

**Response (`SearchResults`)**:
```json
{
  "query": "pgvector",
  "sessions": [ /* Session[] — matched on title or session_summary */ ],
  "sources": [ /* Source[] — matched on title or canonical_uri */ ],
  "entities": [
    { "id": "…", "label": "pgvector", "type": "Technology", "description": "…", "source_ids": ["…"] }
  ],
  "relations": [
    {
      "relationship": "USES",
      "description": "…",
      "source": { "id": "…", "label": "Dusk", "type": "Technology" },
      "target": { "id": "…", "label": "pgvector", "type": "Technology" },
      "source_ids": ["…"]
    }
  ],
  "graph_available": true
}
```
Matches are ranked exact name → prefix → substring/description, breaking ties by recency (sessions and sources) or number of mentioning documents (entities and relations). Relations match on either endpoint's label, the human-readable relationship name (underscores as spaces), or the relation description. When Neo4j is unreachable, `graph_available` is `false` so clients can distinguish an unavailable graph from zero matches.

---

## 9. Debug Endpoints (`/graph-test`)

Authenticated helpers for exercising pipeline pieces directly. The frontend does not call them.

| Method & path | Body | Does |
| --- | --- | --- |
| `POST /graph-test/extract` | `{"text", "source_id", "source_title"}` | Runs LLM graph extraction on the text and writes to Neo4j |
| `POST /graph-test/retrieve` | `{"query", "top_k": 5}` | Runs `RetrievalService` hybrid search with cross-encoder reranking |
| `POST /graph-test/memory` | same as `/knowledge/memory/interact` | Records a memory interaction in Neo4j |
| `GET /graph-test/curiosity` | – | Returns `{"suggested_prompts", "curiosity_map"}` |
