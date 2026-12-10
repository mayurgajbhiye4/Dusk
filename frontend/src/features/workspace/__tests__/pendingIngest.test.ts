import { describe, expect, it } from 'vitest';
import {
  failedIngestPending,
  libraryDockPending,
  pendingIngestReducer,
  sessionPendingRows,
  type IngestingSource,
  type PendingSource,
} from '../pendingIngest';

function reading(attempt = 1, tempId = 'row'): IngestingSource {
  return {
    tempId,
    kind: 'web',
    title: 'A page',
    input: 'https://example.com',
    status: 'ingesting',
    phase: 'reading',
    attempt,
  };
}

const failed: PendingSource = {
  tempId: 'row',
  kind: 'web',
  title: 'A page',
  input: 'https://example.com',
  status: 'failed',
  error: 'network down',
};

describe('pendingIngestReducer', () => {
  it('walks reading to indexing to ready, then drops the finished row', () => {
    const started = pendingIngestReducer([], { type: 'start', item: reading() });
    const indexing = pendingIngestReducer(started, { type: 'indexing', tempId: 'row', attempt: 1 });
    expect(indexing[0]).toMatchObject({ status: 'ingesting', phase: 'indexing' });

    const ready = pendingIngestReducer(indexing, {
      type: 'ready',
      tempId: 'row',
      attempt: 1,
      chunkCount: 4,
      title: 'Attention',
    });
    expect(ready[0]).toMatchObject({ status: 'ready', chunkCount: 4, title: 'Attention' });
    expect(pendingIngestReducer(ready, { type: 'clear_ready', tempId: 'row' })).toEqual([]);
  });

  it('retries only a failed row, and ignores the attempt that already failed', () => {
    const again = reading(2);
    const retried = pendingIngestReducer([failed], { type: 'retry', item: again });
    expect(retried).toEqual([again]);
    expect(pendingIngestReducer([reading()], { type: 'retry', item: again })).toEqual([reading()]);

    const lateFailure = pendingIngestReducer(retried, {
      type: 'failed',
      tempId: 'row',
      attempt: 1,
      error: 'the first try',
    });
    expect(lateFailure).toEqual(retried);

    const lateReady = pendingIngestReducer(retried, {
      type: 'ready',
      tempId: 'row',
      attempt: 1,
      chunkCount: 1,
      title: 'Stale',
    });
    expect(lateReady).toEqual(retried);
  });

  it('does not bring back a row the user dismissed, or mark a ready row failed', () => {
    expect(pendingIngestReducer([reading()], { type: 'dismiss', tempId: 'row' })).toEqual([]);
    const ready = pendingIngestReducer([reading()], {
      type: 'ready',
      tempId: 'row',
      attempt: 1,
      chunkCount: 1,
      title: 'A page',
    });
    expect(pendingIngestReducer(ready, { type: 'failed', tempId: 'row', attempt: 1, error: 'too late' })).toEqual(ready);
    expect(pendingIngestReducer(ready, { type: 'indexing', tempId: 'row', attempt: 1 })).toEqual(ready);
  });

  it('drops a row only while that attempt is still ingesting', () => {
    expect(pendingIngestReducer([reading()], { type: 'drop', tempId: 'row', attempt: 1 })).toEqual([]);
    expect(pendingIngestReducer([failed], { type: 'drop', tempId: 'row', attempt: 1 })).toEqual([failed]);
  });
});

describe('where a pending row is shown', () => {
  const ready: PendingSource = {
    tempId: 'done',
    kind: 'web',
    title: 'A page',
    input: 'https://example.com',
    status: 'ready',
    chunkCount: 2,
  };

  it('keeps a failed row in the session list and drops a ready row once that title is saved', () => {
    const other: PendingSource = { ...failed, tempId: 'other', targetSessionId: 'elsewhere' };
    const rows = sessionPendingRows([reading(), failed, ready, other], null, new Set(['A page']));
    expect(rows.map((row) => row.status)).toEqual(['ingesting', 'failed']);
  });

  it('keeps failures in the library dock and in the chat composer', () => {
    const pending = [reading(), failed, ready];
    expect(libraryDockPending(pending).map((row) => row.status)).toEqual(['ingesting', 'failed']);
    expect(failedIngestPending(pending)).toEqual([failed]);
  });
});
