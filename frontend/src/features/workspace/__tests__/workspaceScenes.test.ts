import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/api/sessions';
import {
  SCENE_CYCLE_MS,
  SCENES,
  useSceneRotation,
  useSceneTransition,
  useSessionsBrowserScene,
  type WorkspaceActivity,
} from '../workspaceScenes';

const idle: WorkspaceActivity = { ingestingKeys: [], answering: false };
const answering: WorkspaceActivity = { ingestingKeys: [], answering: true };
const reading: WorkspaceActivity = { ingestingKeys: ['a:0'], answering: false };

function setup(initial: WorkspaceActivity = idle) {
  return renderHook((activity: WorkspaceActivity) => useSceneRotation(activity), { initialProps: initial });
}

const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));

describe('workspace scene rotation', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('starts on the meadow and stays put while nothing runs', () => {
    const { result } = setup();
    expect(result.current).toEqual({ index: 0, previous: null });
    wait(SCENE_CYCLE_MS * 3);
    expect(result.current.index).toBe(0);
  });

  it('moves on as an answer starts, keeps cycling while it runs, and stops where it got to', () => {
    const { result, rerender } = setup();
    rerender(answering);
    expect(result.current).toEqual({ index: 1, previous: 0 });
    wait(SCENE_CYCLE_MS);
    expect(result.current).toEqual({ index: 2, previous: 1 });
    wait(SCENE_CYCLE_MS);
    expect(result.current.index).toBe(3);
    rerender(idle);
    wait(SCENE_CYCLE_MS * 3);
    expect(result.current.index).toBe(3);
  });

  it('cycles while sources are read, and a source joining doesn\'t add an extra jump', () => {
    const { result, rerender } = setup();
    rerender(reading);
    expect(result.current.index).toBe(1);
    rerender({ ingestingKeys: ['a:0', 'b:0'], answering: false });
    expect(result.current.index).toBe(1);
    wait(SCENE_CYCLE_MS);
    expect(result.current.index).toBe(2);
    // Reading hands over to answering without a gap: one busy stretch, still on the same beat
    rerender(answering);
    expect(result.current.index).toBe(2);
    rerender(idle);
    expect(result.current.index).toBe(2);
  });

  it('wraps round and remembers where it stopped', () => {
    const { result, rerender, unmount } = setup();
    rerender(answering);
    wait(SCENE_CYCLE_MS * SCENES.length);
    expect(result.current.index).toBe(1);
    rerender(idle);
    unmount();
    expect(setup().result.current.index).toBe(1);
  });

  it('with reduced motion, moves on once per start instead of cycling', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce') }));
    const { result, rerender } = setup();
    rerender(answering);
    wait(SCENE_CYCLE_MS * 3);
    expect(result.current.index).toBe(1);
  });
});

const makeSession = (overrides: Partial<Session> = {}): Session => ({
  id: 'sess-1',
  user_id: 'u1',
  title: 'Research Session',
  status: 'active',
  source_policy: 'source_first',
  session_summary: null,
  last_activity_at: '2026-11-27T10:00:00.000Z',
  created_at: '2026-11-27T09:00:00.000Z',
  updated_at: '2026-11-27T10:00:00.000Z',
  source_count: 1,
  ...overrides,
});

describe('sessions browser dynamic background scene', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('starts on the meadow and advances whenever a session receives a chat or source update', () => {
    const s1 = makeSession({ id: 's1', last_activity_at: '2026-11-27T10:00:00.000Z', source_count: 1 });
    const s2 = makeSession({ id: 's2', last_activity_at: '2026-11-27T09:00:00.000Z', source_count: 2 });

    const { result, rerender } = renderHook(
      (sessions: Session[]) => useSessionsBrowserScene(sessions),
      { initialProps: [s1, s2] }
    );
    expect(result.current).toEqual({ index: 0, previous: null });

    // Chat update bumps last_activity_at on s1
    rerender([
      makeSession({ id: 's1', last_activity_at: '2026-11-27T10:05:00.000Z', source_count: 1 }),
      s2,
    ]);
    expect(result.current).toEqual({ index: 1, previous: 0 });

    // Source added to s2 bumps its last_activity_at and source_count
    rerender([
      makeSession({ id: 's2', last_activity_at: '2026-11-27T10:10:00.000Z', source_count: 3 }),
      makeSession({ id: 's1', last_activity_at: '2026-11-27T10:05:00.000Z', source_count: 1 }),
    ]);
    expect(result.current).toEqual({ index: 2, previous: 1 });

    // Source removed from s2 (even with same timestamp) changes source_count
    rerender([
      makeSession({ id: 's2', last_activity_at: '2026-11-27T10:10:00.000Z', source_count: 2 }),
      makeSession({ id: 's1', last_activity_at: '2026-11-27T10:05:00.000Z', source_count: 1 }),
    ]);
    expect(result.current).toEqual({ index: 3, previous: 2 });
  });

  it('does not advance when paginating older sessions or deleting the top session', () => {
    const s1 = makeSession({ id: 's1', last_activity_at: '2026-11-27T10:00:00.000Z' });
    const s2 = makeSession({ id: 's2', last_activity_at: '2026-11-27T09:00:00.000Z' });
    const s3 = makeSession({ id: 's3', last_activity_at: '2026-11-27T08:00:00.000Z' });

    const { result, rerender } = renderHook(
      (sessions: Session[]) => useSessionsBrowserScene(sessions),
      { initialProps: [s1, s2] }
    );
    expect(result.current.index).toBe(0);

    // Loading page 2 adds older session s3
    rerender([s1, s2, s3]);
    expect(result.current.index).toBe(0);

    // Deleting top session s1 leaves older s2 at the top
    rerender([s2, s3]);
    expect(result.current.index).toBe(0);
  });

  it('persists across reloads and wraps around SCENES', () => {
    const initial = makeSession({ id: 's1', last_activity_at: '2026-11-27T10:00:00.000Z' });
    const { result, rerender, unmount } = renderHook(
      (sessions: Session[]) => useSessionsBrowserScene(sessions),
      { initialProps: [initial] }
    );

    // Advance through every scene and wrap back to 0
    for (let step = 1; step <= SCENES.length; step += 1) {
      const ts = new Date(Date.parse('2026-11-27T10:00:00.000Z') + step * 60_000).toISOString();
      rerender([makeSession({ id: 's1', last_activity_at: ts })]);
    }
    expect(result.current.index).toBe(0);

    // One more update moves to index 1
    const updatedTs = '2026-11-27T11:00:00.000Z';
    rerender([makeSession({ id: 's1', last_activity_at: updatedTs })]);
    expect(result.current.index).toBe(1);
    unmount();

    // Reloading with the same sessions keeps index 1
    const reloadedSame = renderHook(
      (sessions: Session[]) => useSessionsBrowserScene(sessions),
      { initialProps: [makeSession({ id: 's1', last_activity_at: updatedTs })] }
    );
    expect(reloadedSame.result.current.index).toBe(1);
    reloadedSame.unmount();

    // Reloading after a newer session update happened elsewhere advances to index 2
    const reloadedNewer = renderHook(
      (sessions: Session[]) => useSessionsBrowserScene(sessions),
      { initialProps: [makeSession({ id: 's1', last_activity_at: '2026-11-27T11:05:00.000Z' })] }
    );
    expect(reloadedNewer.result.current.index).toBe(2);
  });
});

describe('useSceneTransition', () => {
  it('tracks the previous index whenever the displayed scene changes', () => {
    const { result, rerender } = renderHook((index: number) => useSceneTransition(index), { initialProps: 0 });
    expect(result.current).toEqual({ index: 0, previous: null });

    rerender(2);
    expect(result.current).toEqual({ index: 2, previous: 0 });

    rerender(1);
    expect(result.current).toEqual({ index: 1, previous: 2 });
  });
});
