import { describe, expect, it } from 'vitest';
import { IDLE_LIBRARY_ADD, libraryAddReducer } from '../libraryAdd';

const message = "Couldn't add it to this session. Try again.";

describe('libraryAddReducer', () => {
  it('goes idle, adding, then idle or error', () => {
    const adding = libraryAddReducer(IDLE_LIBRARY_ADD, { type: 'start', sourceId: 's1', requestId: 1 });
    expect(adding).toEqual({ status: 'adding', sourceId: 's1', requestId: 1 });
    expect(libraryAddReducer(adding, { type: 'done', requestId: 1 })).toEqual(IDLE_LIBRARY_ADD);
    expect(libraryAddReducer(adding, { type: 'fail', requestId: 1, message })).toEqual({
      status: 'error',
      sourceId: 's1',
      message,
    });
  });

  it('ignores the result of an add that a newer one replaced', () => {
    const first = libraryAddReducer(IDLE_LIBRARY_ADD, { type: 'start', sourceId: 's1', requestId: 1 });
    const second = libraryAddReducer(first, { type: 'start', sourceId: 's2', requestId: 2 });
    expect(libraryAddReducer(second, { type: 'fail', requestId: 1, message })).toEqual(second);
    expect(libraryAddReducer(second, { type: 'done', requestId: 1 })).toEqual(second);
    expect(libraryAddReducer(second, { type: 'done', requestId: 2 })).toEqual(IDLE_LIBRARY_ADD);
  });
});
