/**
 * The state machine for one optimistic source row.
 *
 *   (absent) ── start ──> ingesting/reading ── indexing ──> ingesting/indexing
 *                              │                                    │
 *                              ├── ready ── clear_ready ──> (absent) ┤
 *                              ├── drop ──────────────────> (absent) ┤
 *                              └── failed ── retry ──> ingesting/reading
 *
 * `dismiss` removes a row from any state. Every event names an attempt. It applies only while that
 * attempt is still `ingesting`, so a timer or response left over from an earlier try cannot overwrite
 * a retry, and a row the user already dismissed stays gone.
 */
import type { SourceKind } from './sourceMeta';

interface PendingSourceBase {
  tempId: string;
  kind: SourceKind;
  title: string;
  /** A link, or for a file its name. */
  input: string;
  /** A PDF, Word, text or Markdown file to upload; kept so a failed upload can be retried. */
  file?: File;
  /** The session this ingest belongs to (null when starting a new session or library-only). */
  targetSessionId?: string | null;
}

/** An optimistic row: ingesting → ready (then removed) | failed → ingesting again on retry. */
export type PendingSource = PendingSourceBase &
  (
    | {
        status: 'ingesting';
        /** The request reads and indexes in one go, so the switch to 'indexing' is timed, not reported. */
        phase: 'reading' | 'indexing';
        /** Which try this is, so a timer left over from an earlier one can't touch it. */
        attempt?: number;
      }
    | { status: 'ready'; chunkCount: number }
    | { status: 'failed'; error: string }
  );

export type IngestingSource = PendingSource & { status: 'ingesting' };

export type PendingIngestAction =
  | { type: 'start'; item: IngestingSource }
  | { type: 'retry'; item: IngestingSource }
  | { type: 'indexing'; tempId: string; attempt: number }
  | { type: 'bind_session'; tempId: string; attempt: number; targetSessionId: string }
  | { type: 'ready'; tempId: string; attempt: number; chunkCount: number; title: string }
  | { type: 'drop'; tempId: string; attempt: number }
  | { type: 'failed'; tempId: string; attempt: number; error: string }
  | { type: 'dismiss'; tempId: string }
  | { type: 'clear_ready'; tempId: string };

function ingestBase(row: PendingSource): PendingSourceBase {
  const { tempId, kind, title, input, file, targetSessionId } = row;
  return { tempId, kind, title, input, file, targetSessionId };
}

function isAttempt(row: PendingSource, tempId: string, attempt: number): row is IngestingSource {
  return row.tempId === tempId && row.status === 'ingesting' && row.attempt === attempt;
}

/** Replaces or removes the one row `when` accepts. Returns the same list when nothing matched. */
function updateRow(
  state: PendingSource[],
  tempId: string,
  when: (row: PendingSource) => boolean,
  next: (row: PendingSource) => PendingSource | null,
): PendingSource[] {
  let changed = false;
  const rows: PendingSource[] = [];
  for (const row of state) {
    if (row.tempId !== tempId || !when(row)) {
      rows.push(row);
      continue;
    }
    changed = true;
    const updated = next(row);
    if (updated) rows.push(updated);
  }
  return changed ? rows : state;
}

/**
 * Optimistic rows for one session. A ready row stays until a saved source with the same title is in the list,
 * so it doesn't blink out. A failed row stays so the user can retry or dismiss it.
 */
export function sessionPendingRows(
  pending: PendingSource[],
  sessionId: string | null,
  savedTitles: ReadonlySet<string>,
): PendingSource[] {
  return pending.filter((row) => {
    if ((row.targetSessionId ?? null) !== sessionId) return false;
    if (row.status === 'ready' && savedTitles.has(row.title)) return false;
    return true;
  });
}

/** Rows the library dock should keep on screen: still reading, or failed so the error isn't hidden under the sheet. */
export function libraryDockPending(pending: PendingSource[]): PendingSource[] {
  return pending.filter((row) => row.status === 'ingesting' || row.status === 'failed');
}

/** Failures the chat composer shows, with retry and dismiss. */
export function failedIngestPending(pending: PendingSource[]): PendingSource[] {
  return pending.filter((row) => row.status === 'failed');
}

export function pendingIngestReducer(state: PendingSource[], action: PendingIngestAction): PendingSource[] {
  switch (action.type) {
    case 'start':
      return [action.item, ...state];
    case 'retry':
      return updateRow(
        state,
        action.item.tempId,
        (row) => row.status === 'failed',
        () => action.item,
      );
    case 'indexing':
      return updateRow(
        state,
        action.tempId,
        (row) => isAttempt(row, action.tempId, action.attempt) && row.phase === 'reading',
        (row) => ({ ...row, phase: 'indexing' }),
      );
    case 'bind_session':
      return updateRow(
        state,
        action.tempId,
        (row) => isAttempt(row, action.tempId, action.attempt),
        (row) => ({ ...row, targetSessionId: action.targetSessionId }),
      );
    case 'ready':
      return updateRow(
        state,
        action.tempId,
        (row) => isAttempt(row, action.tempId, action.attempt),
        (row) => ({ ...ingestBase(row), status: 'ready', chunkCount: action.chunkCount, title: action.title }),
      );
    case 'drop':
      return updateRow(
        state,
        action.tempId,
        (row) => isAttempt(row, action.tempId, action.attempt),
        () => null,
      );
    case 'failed':
      return updateRow(
        state,
        action.tempId,
        (row) => isAttempt(row, action.tempId, action.attempt),
        (row) => ({ ...ingestBase(row), status: 'failed', error: action.error }),
      );
    case 'dismiss':
      return updateRow(
        state,
        action.tempId,
        () => true,
        () => null,
      );
    case 'clear_ready':
      return updateRow(
        state,
        action.tempId,
        (row) => row.status === 'ready',
        () => null,
      );
  }
}
