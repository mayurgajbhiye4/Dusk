import { useEffect, useMemo, useState } from 'react';
import type { Session } from '@/api/sessions';
import cosmosMeadow from '@/assets/backgrounds/cosmos-meadow.jpg';
import amberForest from '@/assets/backgrounds/amber-forest.webp';
import duskButte from '@/assets/backgrounds/dusk-butte.webp';
import orangeRidges from '@/assets/backgrounds/orange-ridges.webp';
import valleyDusk from '@/assets/backgrounds/valley-dusk.webp';

/**
 * The workspace's landscapes, in the order they come round. The meadow is the app's own photo on `body`
 * (styles/global.css), so the rotation starts where every other page already is.
 */
export const SCENES = [
  { id: 'meadow', src: cosmosMeadow, position: 'center' },
  { id: 'forest', src: amberForest, position: 'center 45%' },
  { id: 'butte', src: duskButte, position: 'center 60%' },
  { id: 'ridges', src: orangeRidges, position: 'center 70%' },
  { id: 'valley', src: valleyDusk, position: 'center 65%' },
] as const;

const SCENE_KEY = 'scout_ws_scene';
const BROWSER_SCENE_KEY = 'scout_ws_browser_scene';
const BROWSER_ACTIVITY_KEY = 'scout_ws_browser_activity';

function readScene(key: string = SCENE_KEY): number {
  try {
    const saved = Number(localStorage.getItem(key));
    return Number.isInteger(saved) && saved >= 0 && saved < SCENES.length ? saved : 0;
  } catch {
    return 0;
  }
}

export interface SessionActivitySnapshot {
  id: string;
  lastActivityAt: string;
  sourceCount: number;
}

function readActivitySnapshot(): SessionActivitySnapshot | null {
  try {
    const raw = localStorage.getItem(BROWSER_ACTIVITY_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SessionActivitySnapshot>;
    if (typeof parsed.id === 'string' && typeof parsed.lastActivityAt === 'string' && typeof parsed.sourceCount === 'number') {
      return { id: parsed.id, lastActivityAt: parsed.lastActivityAt, sourceCount: parsed.sourceCount };
    }
    return null;
  } catch {
    return null;
  }
}

function parseTimestamp(value: string): number {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms;
}

function sameSnapshot(a: SessionActivitySnapshot | null, b: SessionActivitySnapshot | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.id === b.id && a.lastActivityAt === b.lastActivityAt && a.sourceCount === b.sourceCount;
}

/** Captures the most recently active session so we can detect chat or source updates across all sessions. */
export function getLatestSessionActivity(sessions: readonly Session[]): SessionActivitySnapshot | null {
  let latest: Session | null = null;
  let latestMs = -Infinity;
  for (const s of sessions) {
    const raw = s.last_activity_at || s.updated_at || s.created_at;
    const score = raw ? parseTimestamp(raw) : 0;
    if (!latest || score > latestMs) {
      latest = s;
      latestMs = score;
    }
  }
  if (!latest) return null;
  return {
    id: latest.id,
    lastActivityAt: latest.last_activity_at || latest.updated_at || latest.created_at || '',
    sourceCount: latest.source_count ?? 0,
  };
}

/** True when any session recorded newer activity (chat or source update) than the previous snapshot. */
export function isSessionActivityUpdated(prev: SessionActivitySnapshot, next: SessionActivitySnapshot): boolean {
  const prevMs = parseTimestamp(prev.lastActivityAt);
  const nextMs = parseTimestamp(next.lastActivityAt);
  if (nextMs > prevMs) return true;
  if (nextMs < prevMs) return false;
  return next.id !== prev.id || next.sourceCount !== prev.sourceCount;
}

/** The keys of the sources being read right now and whether an answer is on its way: what moves the scene on. */
export interface WorkspaceActivity {
  ingestingKeys: string[];
  answering: boolean;
}

/** How long each landscape holds while the workspace is busy, fade included. */
export const SCENE_CYCLE_MS = 10000;

const advance = (s: { index: number }) => ({ index: (s.index + 1) % SCENES.length, previous: s.index });

/**
 * Which landscape the workspace shows, and the one it is fading from. While something runs (a source being read, an
 * answer being written) the landscapes keep coming round, one every SCENE_CYCLE_MS, starting the moment it begins;
 * when it's done the workspace stays on whichever one it reached. With reduced motion it moves on once per start
 * instead. Remembered, so a reload keeps the last one.
 */
export function useSceneRotation({ ingestingKeys, answering }: WorkspaceActivity) {
  const active = ingestingKeys.length > 0 || answering;
  const [state, setState] = useState(() => ({
    index: readScene(),
    previous: null as number | null,
    active,
  }));

  // Going from idle to busy moves on straight away. Set from what this render saw, so a repeat render agrees.
  if (state.active !== active) {
    setState(active ? { ...advance(state), active } : { ...state, active });
  }

  useEffect(() => {
    if (!active || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const timer = window.setInterval(() => setState((s) => ({ ...s, ...advance(s) })), SCENE_CYCLE_MS);
    return () => window.clearInterval(timer);
  }, [active]);

  useEffect(() => {
    try {
      localStorage.setItem(SCENE_KEY, String(state.index));
    } catch {
      // storage unavailable (private mode); the workspace just starts on the meadow next time
    }
  }, [state.index]);

  return { index: state.index, previous: state.previous };
}

/**
 * Tracks the All Sessions grid page's background landscape from `SCENES`, advancing to the next asset whenever
 * any research session is updated (chat or source updates). Persisted so reloads keep the last landscape unless
 * a session updated in the meantime.
 */
export function useSessionsBrowserScene(sessions: readonly Session[]) {
  const latest = useMemo(() => getLatestSessionActivity(sessions), [sessions]);
  const [state, setState] = useState(() => ({
    index: readScene(BROWSER_SCENE_KEY),
    previous: null as number | null,
    snapshot: readActivitySnapshot(),
  }));

  if (latest && !sameSnapshot(state.snapshot, latest)) {
    const shouldAdvance = state.snapshot !== null && isSessionActivityUpdated(state.snapshot, latest);
    setState(shouldAdvance ? { ...advance(state), snapshot: latest } : { ...state, snapshot: latest });
  }

  useEffect(() => {
    try {
      localStorage.setItem(BROWSER_SCENE_KEY, String(state.index));
      if (state.snapshot) {
        localStorage.setItem(BROWSER_ACTIVITY_KEY, JSON.stringify(state.snapshot));
      }
    } catch {
      // storage unavailable (private mode); the browser starts on the meadow next time
    }
  }, [state.index, state.snapshot]);

  return { index: state.index, previous: state.previous };
}

/** Tracks the previous scene index whenever the active backdrop index changes, for smooth crossfades. */
export function useSceneTransition(index: number) {
  const [state, setState] = useState<{ index: number; previous: number | null }>({ index, previous: null });
  if (state.index !== index) {
    setState({ index, previous: state.index });
  }
  return state;
}
