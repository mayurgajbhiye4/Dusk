# Evaluation (RAGAS)

How to measure, test, and monitor the quality of research chat answers with [RAGAS](https://docs.ragas.io).

The evaluation layer lives in `backend/app/evaluation/`:

| File | What it does |
| --- | --- |
| `judge.py` | The judge model the metrics run on (Gemini), embeddings wrapper, and synthetic test set generator |
| `metrics.py` | Online/offline metric selection, scoring one chat turn concurrently, summarizing many, and alert floors |
| `online.py` | Scores a sample of production answers in the background and stores scores in `answer_evaluations` |
| `cli.py` | `generate-testset`, `run`, and `report` CLI commands |
| `db/models/answer_evaluation.py` | SQLAlchemy model for the `answer_evaluations` table |

All commands below run from `backend/` with your activated backend virtual environment:

```bash
cd backend
python -m app.evaluation.cli --help
```

---

## 1. Installation

`ragas==0.4.*` and `rapidfuzz==3.*` (required by RAGAS synthetic test set transforms) are included in `backend/requirements.txt`, along with compatible pins for `langchain-core` (`1.8.3`), `langgraph` (`1.2.23`), and `pydantic-settings` (`2.16.*`).

On a fresh environment:

```bash
cd backend
pip install "torch>=2.13.0" --index-url https://download.pytorch.org/whl/cpu
pip install -r requirements.txt
alembic upgrade head      # ensures the answer_evaluations table and indexes exist
```

If you are behind an intercepting corporate HTTPS proxy, pass `--use-feature=truststore` to `pip install`.

### The Judge Model

Every metric is scored by an LLM judge—Gemini, reached through Google's OpenAI-compatible endpoint (`https://generativelanguage.googleapis.com/v1beta/openai/`), driven by RAGAS' `llm_factory` and `AsyncOpenAI` with `GEMINI_API_KEY`. Embeddings for semantic metrics (`answer_relevancy`) use Gemini's native `EMBEDDING_MODEL` via `google-genai`.

| Setting (`backend/app/core/config.py`) | Default | Notes |
| --- | --- | --- |
| `EVAL_JUDGE_MODEL` | `""` (uses `LLM_MODEL`) | A stronger judge than the answer model gives steadier scores |
| `EVAL_JUDGE_MAX_TOKENS` | `8192` | Thinking models spend output tokens on reasoning; RAGAS' default of 1024 can truncate JSON (`IncompleteOutputException`) |
| `EVAL_JUDGE_REASONING_EFFORT` | `"low"` | Faster while scoring as well as higher effort. Set empty (`EVAL_JUDGE_REASONING_EFFORT=`) for models that reject the parameter (e.g. `gemini-2.0-flash`) |

---

## 2. Metrics: What They Mean and How to Read Them

Every score is between `0` and `1` (higher is better). A metric that errors scores `None` and does not block the other metrics.

| Metric | Question it answers | Needs a reference? | Where it runs | A low score means |
| --- | --- | --- | --- | --- |
| **Faithfulness** | Is every claim in the answer supported by the retrieved sources? | No | online + offline | Hallucination: the model added facts the sources don't contain |
| **Answer relevancy** | Does the answer address the question that was asked? | No | online + offline | Off-topic, evasive, or padded answers |
| **Context precision** | Were the retrieved sources useful? | No online (judged vs. answer), yes offline (judged vs. reference) | online + offline | Retrieval noise: off-topic chunks ranked high |
| **Context recall** | Did retrieval find everything the reference answer needs? | Yes | offline | Retrieval misses: relevant documents were not found |
| **Factual correctness** | Does the answer agree with the reference answer? | Yes | offline | Wrong or incomplete answer |

"Retrieved contexts" are the exact numbered source blocks (library chunks, knowledge-graph facts, and web results) that `generate_node` passed to the model (`contexts` in `app/agent/nodes.py`).

### Diagnosing with Metrics Together

| Pattern | Likely cause | Where to look |
| --- | --- | --- |
| Low context recall, low faithfulness | Retrieval missed the evidence, so the model filled the gap | `RAG_MIN_SIMILARITY`, keyword thresholds, chunking, grader retries |
| High recall, low precision | The right chunks come back, buried in noise | `RAG_MAX_CHUNKS`, relevance thresholds, grader `drop` refinement |
| Good contexts, low faithfulness | The model ignores or goes beyond its sources | `RESEARCH_SYSTEM_PROMPT` citation rules, temperature |
| Good faithfulness, low factual correctness | Faithful to wrong or incomplete sources | Library coverage, grader retries |
| Low answer relevancy | The answer drifts or hedges | Prompt, answer-length limits |
| Many answers with 0 contexts | Library search finds nothing | Embeddings, `RAG_MIN_SIMILARITY` |

### Reading Scores Responsibly

- **One score is noisy.** Compare means over 20 or more questions, never single answers.
- **Keep the judge fixed** when comparing runs. Changing `EVAL_JUDGE_MODEL` makes old and new runs incomparable (each run saves `judge_model` in `summary.json`).
- **Read the worst answers.** Metrics show where to look; reading the actual answers reveals why.

---

## 3. Synthetic Evaluation Data

RAGAS builds a document knowledge graph from a user's indexed sources (filtered to >= 500 chars and capped at 20,000 chars per source) and generates questions with reference answers across query types:

- **single_hop_specific**: a fact from one document
- **multi_hop_abstract**: a theme synthesized across documents
- **multi_hop_specific**: a precise question requiring multiple documents together

Questions are generated using three fixed personas (`PERSONAS` in `judge.py`: graduate researcher, student learning the topic, industry analyst) with varied phrasing and length.

```bash
# 20 questions from one user's 30 most recent indexed sources
python -m app.evaluation.cli generate-testset --user-email you@example.com --size 20

# Small library (a handful of documents): single-document questions only
python -m app.evaluation.cli generate-testset --user-email you@example.com --size 10 --single-hop
```

This writes `eval_data/testset.jsonl` (read by `run`) and `eval_data/testset.csv` (for spreadsheet review).

### Making It High Quality

1. **Review every row.** Delete trivial, ambiguous, or unanswerable questions and fix incorrect reference answers.
2. **Add golden questions by hand**: real user questions, past bugs, and edge cases in the same JSONL format (only `question` is required):
   ```json
   {"question": "Compare HNSW and IVF indexes in my notes", "reference": "HNSW ... IVF ...", "synthesizer": "manual"}
   ```
   Questions without `reference` automatically skip `context_recall` and `factual_correctness`.
3. **Cover the whole pipeline**: single-source questions, multi-hop questions, follow-ups, small talk, and unanswerable questions.
4. **Size it well**: start with 20–50 questions (~10–20 Gemini calls per generated question).
5. **Freeze it.** Commit `eval_data/testset.jsonl` and change it deliberately so baselines remain comparable (`eval_data/runs/` is gitignored).

---

## 4. Offline Evaluation Runs

`run` executes the real LangGraph research agent (`build_graph()`) for each test question against the user's library (with rate limits disabled in-process), scores all five metrics concurrently, and writes artifacts.

```bash
python -m app.evaluation.cli run --user-email you@example.com

# Compare against an earlier baseline
python -m app.evaluation.cli run --user-email you@example.com \
    --baseline eval_data/runs/20261119-212640/summary.json

# Quick iteration check: first 5 questions, subset of metrics
python -m app.evaluation.cli run --user-email you@example.com --limit 5 \
    --metrics faithfulness,answer_relevancy
```

Key flags: `--user-id` / `--user-email`, `--testset`, `--out-dir`, `--limit`, `--concurrency` (default `2`), `--metrics`, `--baseline`, `--fail-on-alert`.

Sample output:

```text
metric                    n    mean  median     p10     min   vs base
---------------------------------------------------------------------
answer_relevancy          3   0.862   0.858   0.815   0.815    +0.046
context_precision         2   0.500   0.500   0.000   0.000    -0.500   << below floor
context_recall            2   0.750   0.750   0.750   0.750    +0.250
factual_correctness       3   0.223   0.000   0.000   0.000    +0.223
faithfulness              2   0.900   0.900   0.800   0.800
```

`n` is the number of applicable questions (context metrics skip answers with 0 contexts; reference metrics skip rows without a reference). `p10` highlights tail quality that the mean can hide.

Each run writes to `eval_data/runs/<timestamp>/`:
- `summary.json`: per-metric stats (`count`, `mean`, `median`, `p10`, `min`), models used, pipeline error count, and alerts (input to `--baseline`).
- `results.csv`: one row per question with metric scores, context count, retries, latency, answer, reference, and errors.
- `results.jsonl`: full records including retrieved `contexts` and `searches`.

### Analyzing Results

```python
import pandas as pd
df = pd.read_csv("eval_data/runs/<timestamp>/results.csv")
df.sort_values("faithfulness").head(10)[["question", "faithfulness", "contexts", "answer"]]
df[df.contexts == 0]
df.groupby(df.contexts > 0)[["faithfulness", "answer_relevancy"]].mean()
```

### In CI

`--fail-on-alert` exits with status `1` when any metric's mean drops below its floor (Section 5). Because a 30-question run takes several minutes and hundreds of Gemini calls, run it nightly or pre-release against a seeded database rather than on every push.

---

## 5. Online Monitoring (Production)

When `EVAL_ONLINE_ENABLED=true`, after each chat answer is saved and the SSE `done` event is emitted, a sampled fraction of turns is scored in a detached background task with the three reference-free metrics:

```text
chat answer saved -> done event sent -> sampled? -> background task: faithfulness, answer_relevancy,
context_precision -> answer_evaluations row + structured "ragas_online_eval" log line
```

It never delays or fails a user reply: it opens its own async DB session, enforces `EVAL_ONLINE_TIMEOUT_SECONDS`, and logs errors instead of raising them.

| Setting (`backend/app/core/config.py`) | Default | Notes |
| --- | --- | --- |
| `EVAL_ONLINE_ENABLED` | `false` | Enables background production scoring |
| `EVAL_ONLINE_SAMPLE_RATE` | `0.1` | Share of answers scored (`0` disables, `1.0` scores every turn; ~5–10 judge calls + embeddings each) |
| `EVAL_ONLINE_TIMEOUT_SECONDS` | `120` | Hard timeout per background evaluation |
| `EVAL_ALERT_FAITHFULNESS` | `0.7` | Alert floor for `report` and `--fail-on-alert` |
| `EVAL_ALERT_ANSWER_RELEVANCY` | `0.7` | Alert floor |
| `EVAL_ALERT_CONTEXT_PRECISION` | `0.5` | Alert floor |

Use `1.0` in development to verify end-to-end scoring, then `0.05–0.2` in production depending on traffic and Gemini quota (the judge shares `GEMINI_API_KEY` with chat).

### Viewing Scores

```bash
python -m app.evaluation.cli report --days 7
```

Prints the metric summary, count of answers with errors or zero contexts, a daily trend table, the `--worst` (default 5) least faithful answers with session/message IDs, and alerts (`--fail-on-alert` exits `1` for scheduled checks).

For SQL dashboards:

```sql
-- Daily means
SELECT date_trunc('day', created_at) AS day, count(*),
       avg(faithfulness), avg(answer_relevancy), avg(context_precision)
FROM answer_evaluations GROUP BY 1 ORDER BY 1 DESC;

-- Likely hallucinations with answer text
SELECT e.faithfulness, e.created_at, m.content
FROM answer_evaluations e JOIN chat_messages m ON m.id = e.message_id
WHERE e.faithfulness < 0.5 ORDER BY e.created_at DESC LIMIT 20;
```

Every scored answer also emits one structured `ragas_online_eval` log line with its scores for log-based dashboards and alerting.

---

## 6. Troubleshooting

| Symptom | Fix |
| --- | --- |
| `IncompleteOutputException` in `errors` | Raise `EVAL_JUDGE_MAX_TOKENS` or lower `EVAL_JUDGE_REASONING_EFFORT` |
| `400 ... reasoning_effort` | The judge model doesn't support it: set `EVAL_JUDGE_REASONING_EFFORT=` (empty) |
| `JudgeUnavailable` | `GEMINI_API_KEY` is missing or placeholder |
| `rapidfuzz is required` | Install the CPU torch wheel, then `pip install -r requirements.txt` |
| `generate-testset`: "No compatible query synthesizers" | Too few or too short documents for multi-hop: add `--single-hop` or more sources |
| Few samples generated | Gemini refused some documents (safety/recitation); they are skipped—generate a larger set |
| Online report is empty | Set `EVAL_ONLINE_ENABLED=true` and `EVAL_ONLINE_SAMPLE_RATE > 0`, then restart the backend |
| `answer_evaluations` already exists during `alembic upgrade` | Handled automatically: migration `c1d7e4a9f2b6` creates missing indexes if `create_all` already created the table |

---

## 7. Checklist

### Setup
- [ ] `pip install "torch>=2.13.0" --index-url https://download.pytorch.org/whl/cpu`, then `pip install -r backend/requirements.txt`
- [ ] `alembic upgrade head` (creates `answer_evaluations`)
- [ ] `GEMINI_API_KEY` set (optionally set `EVAL_JUDGE_MODEL`)
- [ ] `pytest backend/tests/unit/test_evaluation.py` passes

### Baseline & Iteration
- [ ] Generate a test set of 20–50 questions from a representative library and curate by hand
- [ ] Add 5–10 manual golden questions (real questions, edge cases, unanswerable queries)
- [ ] Commit `eval_data/testset.jsonl` and capture a baseline `summary.json`
- [ ] Tune `EVAL_ALERT_*` floors from the baseline and compare every pipeline/prompt change with `--baseline`

### Production Monitoring
- [ ] Verify with `EVAL_ONLINE_ENABLED=true` and `EVAL_ONLINE_SAMPLE_RATE=1.0` locally, then lower to `0.05–0.2` in production
- [ ] Schedule `report --days 1 --fail-on-alert` daily or alert on `ragas_online_eval` logs
- [ ] Promote recurring low-faithfulness failures into `eval_data/testset.jsonl`
