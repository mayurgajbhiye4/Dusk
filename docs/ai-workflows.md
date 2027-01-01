# AI Research Workflows & Agent Architecture

## Research Chat Pipeline (Agentic Corrective RAG)

Research chat answers one message at a time and streams the answer as it is written. It uses **agentic corrective RAG**. Hybrid retrieval runs first. Then an LLM evidence check grades what was found, sets aside off-topic sources, and decides whether to answer or search the library again using up to three queries it writes itself. Code enforces the guardrails: a retry budget and no repeated searches. The graph is built in `app/agent/graph.py`, and its nodes are in `app/agent/nodes.py`.

Before the graph starts, `services/chat_service.py` saves the user message, loads up to 10 prior conversation turns (`HISTORY_MESSAGES`, capped at 4,000 chars each, merging consecutive same-role turns), and auto-detects any URLs in the message—ingesting and attaching them to the session so retrieval sees them immediately.

```text
                    ┌──────────────┐
                    │    START     │
                    └──────┬───────┘
                           ↓
                    ┌──────────────┐
          ┌────────→│   retrieve   │  library (pgvector + IDF keywords) + knowledge graph (Neo4j) + session memories
          │         └──────┬───────┘
          │                ↓
          │       ┌────────────────────┐
          │       │      evaluate      │  grade, drop off-topic sources, pick next action
          │       └─────────┬──────────┘
          │                 │ route_after_evaluation
          │  action library │  answer, skipped,
          └─────────────────┤  or no retries left
                            ↓
                    ┌──────────────┐
                    │   generate   │  cited answer (streamed) + evidence quotes + relations + threads
                    └──────┬───────┘
                           ↓
                          END
```

Every research turn is graded, including a first-pass library hit (`CHAT_GRADE_FIRST_PASS`). The grader picks what runs next: `retrieve` with new queries, or `generate`. This repeats up to `CHAT_MAX_RETRIEVAL_RETRIES` times. The answer combines everything that wasn't set aside.

### 1. Retrieve (`retrieve_node`)
- **Queries**: on a retry, the `search_queries` the grader planned, each searched in turn (one DB session) with one shared Gemini embedding call. Otherwise this turn's message, prefixed with the previous user message when it is a short follow-up (under 12 words) and that message isn't small talk (under 4 words), so "what about its limitations?" still finds the right sources.
- **Knowledge graph**: `graph_engine.get_graph_evidence` returns the user's entities that match the query, with their typed research neighbors, numbered relations (`R1..`), linked documents, and user memories. `get_related_sources_from_graph` returns up to 6 documents linked to those entities (directly, one relation hop away, or by title).
- **Session memories**: `retrieve_session_memories` fetches up to 3 relevant `session_memories` rows from PostgreSQL using pgvector distance on the first query embedding.
- **Library**: pgvector semantic candidates (top 24) plus keyword (`ILIKE`) candidates (top 12, most query terms matched first) across the user's library. For summary questions (`SUMMARY_HINTS`), chunks 0 and 1 of the session's attached sources are added as intro chunks. If Gemini embeddings are unavailable (`EmbeddingUnavailable`), library search is skipped cleanly.
- **Relevance filter & reranking** (`_score_relevant_chunks` → `_rerank_chunks` → `_diversify`): a chunk is kept when it is an intro chunk, or its similarity reaches `RAG_STRONG_SIMILARITY`, or it reaches `RAG_MIN_SIMILARITY` while covering `RAG_MIN_BAND_COVERAGE` of the question's keywords, or it covers `RAG_MIN_KEYWORD_OVERLAP` of them at any similarity. Keywords match as whole words (plurals allowed), and coverage weights each term by its inverse document frequency (IDF) across the user's library chunks, so sharing only generic words ("coding", "AI") does not pass. Sources attached to the session get a slightly lower similarity bar (`-0.05`) and a score boost (`+0.08`); graph-linked sources get a score boost (`+0.06`). When `RAG_RERANK_ENABLED=true` and more than one chunk survives, the top `RAG_RERANK_CANDIDATES` (20) are scored off the event loop by the local cross-encoder (`RAG_RERANK_MODEL`), sigmoid-normalized, and blended (`RAG_RERANK_WEIGHT`, default `0.65`) with the Stage-1 score while preserving session/graph/intro boosts (falling back cleanly if the model is unavailable). Results are then capped per source (`RAG_MAX_CHUNKS_PER_SOURCE`) and in total (`RAG_MAX_CHUNKS`).
- **On a retry**: new chunks are merged with earlier ones (`merge_chunks` dedupes by ID, keeps the highest score, re-ranks, and re-caps). Sources in `rejected` are skipped. Earlier graph evidence is kept if the new queries find none.
- **Output**: `retrieved_chunks`, `graph_evidence`, `session_memories`, and one entry per query appended to `searched`.

### 2. Evidence Check (`evaluate_evidence_node`)
- **Goes straight to `generate`** when the message is conversational (under 4 words), `CHAT_EVIDENCE_GRADING` is off, the first library search found chunks and `CHAT_GRADE_FIRST_PASS` is off, or the retry budget is spent.
- **Grader**: one call to `grader_llm` (temperature 0, `max_output_tokens=1024`, tagged `evidence_grader` so its tokens are never streamed to the user). The prompt holds:
  - the last 4 turns;
  - the searches already run, with their result counts;
  - up to 10 numbered evidence excerpts (up to 4,000 chars each);
  - the available search tool (`library`).

  The grader is instructed to judge only the evidence provided, not its own knowledge.
- **Verdict** (JSON, read by `parse_verdict`):
  ```json
  {"sufficient": false, "reason": "Only tangential", "action": "library",
   "queries": ["RAG evaluation benchmarks"], "drop": [3]}
  ```
  - `action` is `answer` or `library`. A `sufficient: true` verdict always forces `action = "answer"`.
  - `queries` holds 1–3 standalone queries (`CHAT_MAX_SEARCH_QUERIES`, pronouns resolved, key terms/synonyms), using multiple queries only when the question has distinct parts.
  - `drop` lists the source numbers that are off-topic.
  - Replies in the older `{"sufficient", "reason", "query"}` format still parse as a `library` retry.
- **Knowledge refinement** (`refine_evidence`): dropped library sources are removed from state and added to `rejected`, so later searches cannot reintroduce them. The knowledge-graph source is never dropped. A contradictory verdict (`sufficient: true` while dropping every source) leaves the evidence intact.
- **Next search** (`next_search`, `plan_queries`): runs any planned `library` queries not already run; if nothing new remains, the turn answers.
- **Output on a search**: `next_source`, `search_queries` (`search_query` is the first), and `retrieval_attempts + 1`. Otherwise `next_source = None`.
- **Fail-open**: if grading errors, hits `pipeline:llm`, or returns unreadable JSON, the planned search is skipped and generation proceeds.

### 3. Generate (`generate_node`)
- **Context & numbered sources**: Non-citable `USER CONTEXT` (Neo4j user memories + retrieved `session_memories`), followed by `RETRIEVED SOURCES` numbered from 1: library sources first (grouped by document, up to `RAG_MAX_CHUNKS_PER_SOURCE` chunks each), then one `KNOWLEDGE GRAPH` source. The formatted source blocks are also returned as `contexts` for RAGAS evaluation.
- **Answer format**: one synthesized paragraph (3–5 plain sentences, at most 120 words, direct answer first, covering every part of the question), then 3–6 one-line bullets (at most 24 words each) whenever there are sources to draw on (skipped only for small talk or when the paragraph says it all). Bullets carry `[n]` citations just like sentences. No headings, tables, bold/italics, emoji, or model-written bibliographies. `chat_service` enforces hard bounds (`CHAT_MAX_OUTPUT_TOKENS` on the model and `AnswerLineLimiter` at `CHAT_MAX_ANSWER_LINES` lines while streaming, auto-closing any open code fence) and appends the canonical reference list (`REFERENCES_MARKER`, name + link only).
- **Prompt notes**: when no library or graph evidence is found, the prompt instructs the model to reply briefly for small talk or state plainly that the topic isn't covered in the current library; after retries, it lists every search that ran and instructs the model to name what is still missing in one bullet rather than filling gaps with uncited claims.
- **After the answer**: in the same LLM call, the model writes `FOLLOW_UPS_MARKER` (`@@FOLLOW_UPS@@`), then `" | "`-separated lines parsed by `split_answer_extras`. `chat_service.FollowUpStreamFilter` strips the marker and everything after it from the SSE stream, even across split token deltas:
  - `REL | R2 | why it matters`: up to 3 knowledge-graph relations the answer relied on. Only IDs present under `Relations:` in the `KNOWLEDGE GRAPH` block (`graph_facts.relations_from_entities`) are kept, guaranteeing every rendered relation is a real edge in the user's graph.
  - `GAP | statement | question?`, `TENSION | statement | question?`, `DEEPER | concept | question?`: up to `CHAT_SUGGESTION_COUNT` title-free research threads. Bare question lines still parse as `deeper` threads. When the model writes none, `suggestion_service.suggest_threads` builds fallback title-free `deeper` questions from graph neighbors, central document entities, and library coverage (no LLM call).
- **Evidence quotes** (`agent/evidence.py`): each cited sentence (`split_claims`, keyed by `claim_key`) gets one quote for every library source it cites: the 1–2-sentence window (<= 300 chars) sharing the most content words with the claim, requiring at least 2 shared content words and >= 35% of the claim's content words. Each cited source also gets one answer-level fallback quote (`sources`, keyed by citation number: best overlap with the answer, else opening passage). Knowledge-graph sources are not quoted. No extra model call. The frontend mirrors `claim_key` (`claimKey` in `frontend/src/lib/citations.ts`).
- **Citations**: only sources actually cited by `[n]` (or named, for library sources) are kept; if `AnswerLineLimiter` truncates the answer, citations are filtered to the kept text.
- **Post-stream side effects (`chat_service.py`)**: after persisting the assistant message and citations and auto-updating the session title/summary (`update_session_summary_and_title`), the server emits the `done` event, then runs three non-blocking/non-fatal steps:
  1. `maybe_schedule_online_eval` (RAGAS background scoring when `EVAL_ONLINE_ENABLED=true` and sampled);
  2. `persist_session_memory` (extracts a <= 25-word insight, embeds with Gemini, stores in `session_memories`);
  3. `UserMemoryStore.record_chat_interaction` (links matched user graph entities via `EXPLORED` and invalidates the curiosity cache).

### 4. State (`app/agent/state.py`)
| Field | Meaning |
| --- | --- |
| `session_id`, `user_id`, `messages`, `question`, `source_ids` | Session context, recent conversation history, current turn's raw message, and attached session source IDs |
| `retrieved_chunks`, `graph_evidence`, `session_memories` | Evidence accumulated across attempts (minus off-topic sources set aside by the grader) plus session memories |
| `searched` | Every search run so far: `{"source": "library", "query", "found"}` |
| `evidence_verdict` | The grader's latest verdict (`sufficient`, `reason`, `action`, `queries`, `drop`) |
| `search_queries`, `search_query`, `next_source` | Planned queries (and the first one) plus the tool selected for the next attempt |
| `rejected` | Library source IDs marked off-topic; later searches never bring them back |
| `retrieval_attempts` | Number of planned retries executed so far |
| `citations`, `follow_ups`, `contexts` | Kept citations, research-thread questions, and formatted numbered source blocks (for RAGAS). `generate_node` also emits `relations`, `threads`, and `evidence` in its node output |

### 6. Streaming Events (`services/chat_service.py`)
The chat endpoint streams Server-Sent Events. Only the `generate` node's tokens are emitted as `delta`; grader output stays internal (`_is_answer_token`).

| Event | Sent when | Fields |
| --- | --- | --- |
| `status: "step"` | A node starts | `stage` (node name), `step` (label); `source` for searches, plus `query` on a retry |
| `status: "search"` | A search finishes | `source`, `query` (multiple queries joined with ` · `), `found` (summed) |
| `status: "evidence"` | The evidence check finishes | `sufficient` (`null` when skipped), `reason`; `dropped` (count of sources set aside in this round, when > 0); `queries`, `retry: {source, query, attempt, max_attempts}` and a `step` label when searching again |
| `delta` | Answer tokens (and appended references) | text |
| `error_code` / `error` | Generation failed with no answer text | `error_code` (`rate_limited \| provider_credits \| provider_quota \| generation_failed`), `error` (user-facing message); reply is not saved |
| `done` | Answer saved | `message_id`, `content`, `citations`, `suggestions`, `research_trace`, `extras`, optional `session_title` and `session_summary` |

`research_trace` (`{"searches": [...], "retries": n, "verdict": {...}, "dropped"?: n}`) is saved on `chat_messages.research_trace`. The frontend builds its live research timeline from SSE events (`features/workspace/copilot/researchProgress.ts`) and folds completed traces into a collapsible summary line above the answer ("Searched your library once · 4 results").

`extras` (`{"evidence": {"claims": [{key, citation_index, quote, chunk_index}], "sources"?: {"<n>": {quote, chunk_index}}} | null, "relations": [...], "threads": [{kind, text, question, concept?}]}`, or `null` when empty) is saved as `chat_messages.answer_extras`, keeping only evidence for sources the answer still cites. Under the answer the UI renders:
- **Citation passage cards** (`copilot/answer/CitationCard.tsx`, `citationPassage.ts`): each `[n]` renders as an interactive circle button. Hovering or focusing opens a passage card positioned beneath that line without shifting layout; clicking pins it open (Esc or click elsewhere closes it), washes the sentence in accent tint, and lights the source on the map. The card shows the source, chunk location, open-source / show-on-map actions, and the quote (exact sentence claim match, else source-level fallback labelled "Nearest passage in this source", else citation snippet; fuzzy sentence alignment requires >= 60% word overlap and the same citation number).
- **Graph relations** (`RelationMap.tsx`): folded into one expandable line ("2 connections on your map") displaying `source → relationship → target` with the model's note or edge description.
- **Sources**: up to 3 visible by default with a toggle for the rest, plus a copy-answer button.
- **Open threads** (`ResearchThreads.tsx`): shown on the latest answer only as clickable follow-up questions; `Gap` and `Tension` items carry a one-word badge with their full statement as tooltip and accessible description. Older messages without `answer_extras` fall back to `suggested_questions`.

### 7. Settings & Cost
| Setting (`backend/app/core/config.py`) | Default | Effect |
| --- | --- | --- |
| `CHAT_EVIDENCE_GRADING` | `True` | Turns the evidence check, refinement, and planned searches on or off |
| `CHAT_GRADE_FIRST_PASS` | `True` | Grades a first-pass library hit too (one grader call per research turn); off answers it ungraded |
| `CHAT_MAX_RETRIEVAL_RETRIES` | `2` | Searches the grader may order per message after the first |
| `CHAT_MAX_SEARCH_QUERIES` | `3` | Queries per planned search |
| `RAG_MIN_SIMILARITY` / `RAG_STRONG_SIMILARITY` | `0.55` / `0.64` | Similarity band requiring keyword coverage vs. standalone semantic bar (tuned for `gemini-embedding-001`) |
| `RAG_MIN_BAND_COVERAGE` / `RAG_MIN_KEYWORD_OVERLAP` | `0.4` / `0.7` | IDF-weighted keyword coverage needed inside the band vs. enough to keep a chunk at any similarity |
| `RAG_RERANK_ENABLED` / `RAG_RERANK_WEIGHT` | `True` / `0.65` | Enables local cross-encoder reranking (`RAG_RERANK_MODEL`) over the top `RAG_RERANK_CANDIDATES` (20) chunks and sets its blend weight |
| `RAG_MAX_CHUNKS` / `RAG_MAX_CHUNKS_PER_SOURCE` | `12` / `4` | Library chunk caps |
| `CHAT_MAX_ANSWER_LINES` / `CHAT_MAX_OUTPUT_TOKENS` | `300` / `4096` | Streaming line cap (`AnswerLineLimiter`) and LLM max output tokens |
| `CHAT_SUGGESTION_COUNT` | `3` | Maximum follow-up research threads per answer |

A message makes at most `CHAT_MAX_RETRIEVAL_RETRIES` grading calls (2 by default) in addition to the answer, because grading is skipped once the limit is reached. Grading, answer generation, extraction, and curiosity synthesis share the per-user `PIPELINE_LLM_RPM` limit (default 30/min).

### 8. Boundaries
- The first route always starts with library + knowledge graph retrieval, rather than letting an LLM decide whether to skip the library before searching.
- Tool routing, query deduplication, and retry caps are enforced by the LangGraph control loop rather than open-ended tool calling inside answer generation.

Unit tests for the chat pipeline live in `backend/tests/unit/test_research_chat.py`, `test_answer_extras.py`, `test_answer_limits_suggestions.py`, `test_chunking_citations.py`, and `test_generation_errors.py`.

---

## Knowledge Graph Extraction, Memory & Curiosity

- **Entity & typed relation extraction (`app/graph/engine.py`)**: During source ingestion (and background rebuilds via `POST /knowledge/graph/reextract`), Gemini extracts structured `nodes` (`id`, `label`, `type`, one-sentence `description`) and `edges` (`source`, `target`, `relationship`, short `description`) from the first 2,500 characters of source text. Relationships are strictly constrained to 17 research types (`RESEARCH_RELATIONSHIPS`) with alias normalization (`RELATION_ALIASES`). Entities are resolved per user (`_resolve_nodes`) against existing nodes using normalized keys, plurals, and fuzzy typo matching (`>= 0.85` ratio) so concepts unify across documents. Re-extraction replaces only that document's mentions and relations and deletes orphaned entities.
- **Curiosity Engine (`app/memory/store.py`)**: `GET /knowledge/memory/curiosity` queries the user's 10 newest ingested sources, 8 latest interactions (`CURIOUS_ABOUT`, `LIKES`, `EXPLORED`), and 12 cross-entity research relationships in parallel, then asks Gemini (10-second timeout) to generate 3–4 concise research starter prompts, falling back to deterministic heuristics if the model times out or is unavailable. Results are cached in memory per user for 3 minutes (`_CACHE_TTL_SECONDS = 180`), keyed by a graph signature hash and invalidated on ingestion, re-extraction, or memory interactions.
- **Session Memory (`app/services/memory_service.py`)**: After every completed answer, Gemini distills a concise (< 25 words) factual insight (with a truncated fallback), embeds it via Gemini, and stores it in PostgreSQL `session_memories` (`vector(768)`). Future turns retrieve the top 3 nearest memories as non-citable `USER CONTEXT`.
