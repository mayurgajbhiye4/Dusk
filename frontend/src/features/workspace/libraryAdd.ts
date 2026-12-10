/**
 * Adding one library source to a session.
 *
 *   idle ── start ──> adding ── done ──> idle
 *                        │
 *                        └── fail ──> error ── start ──> adding
 *
 * `done` and `fail` name the request that started them. A newer `start` wins, and the older
 * request's result is ignored, so two quick adds cannot clear or fail the one still running.
 */
export type LibraryAddState =
  | { status: 'idle' }
  | { status: 'adding'; sourceId: string; requestId: number }
  | { status: 'error'; sourceId: string; message: string };

export const IDLE_LIBRARY_ADD: LibraryAddState = { status: 'idle' };

export type LibraryAddAction =
  | { type: 'start'; sourceId: string; requestId: number }
  | { type: 'done'; requestId: number }
  | { type: 'fail'; requestId: number; message: string };

export function libraryAddReducer(state: LibraryAddState, action: LibraryAddAction): LibraryAddState {
  switch (action.type) {
    case 'start':
      return { status: 'adding', sourceId: action.sourceId, requestId: action.requestId };
    case 'done':
      return state.status === 'adding' && state.requestId === action.requestId ? IDLE_LIBRARY_ADD : state;
    case 'fail':
      return state.status === 'adding' && state.requestId === action.requestId
        ? { status: 'error', sourceId: state.sourceId, message: action.message }
        : state;
  }
}
