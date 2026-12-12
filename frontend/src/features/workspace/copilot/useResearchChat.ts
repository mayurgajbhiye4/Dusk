import { useCallback, useEffect, useReducer, useRef, type Dispatch } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { API_BASE_URL } from '@/api/client';
import { sessionsApi, type Session } from '@/api/sessions';
import { chatApi } from '@/api/chat';
import { notifySessionExpired } from '@/features/auth/authEvents';
import { useRateLimit, rateLimitManager } from '@/lib/rateLimitManager';
import { chatReducer, INITIAL_CHAT_STATE, type ChatAction, type ChatStreamEvent, type CopilotStatus } from './chatTurn';
import type { ResearchActivityItem } from './researchProgress';

export type { CopilotStatus };

interface UseResearchChatOptions {
  sessionId: string | null;
  /** Keep an in-flight stream alive when `sessionId` temporarily becomes `null` (e.g. while browsing the homescreen). */
  preserveStreamOnNull?: boolean;
  /** Called when the first message of a fresh conversation creates its session. */
  onSessionCreated?: (session: Session) => void;
}

/** The turn in progress. Set synchronously, so it also stops a second send before React has re-rendered. */
interface RunningTurn {
  id: string;
  controller: AbortController;
  /** The session it writes to, once known. */
  sessionId: string | null;
}

const NO_ACTIVITY: ResearchActivityItem[] = [];

interface RateLimitBody {
  error?: { message?: string; details?: { retry_after?: number } };
  detail?: string;
}

interface SessionTitleFields {
  id: string;
  title?: string;
  session_summary?: string | null;
}

/** Patches a session's title/summary in any cached shape: single session, list, or infinite-query pages. */
function patchSessionTitle(old: unknown, sessionId: string, title?: string, summary?: string): unknown {
  const patch = (s: SessionTitleFields) =>
    s.id === sessionId ? { ...s, title: title || s.title, session_summary: summary || s.session_summary } : s;
  if (!old || typeof old !== 'object') return old;
  if (Array.isArray(old)) return (old as SessionTitleFields[]).map(patch);
  const cache = old as { pages?: SessionTitleFields[][]; id?: string };
  if (Array.isArray(cache.pages)) return { ...cache, pages: cache.pages.map((page) => page.map(patch)) };
  if (cache.id) return patch(cache as SessionTitleFields);
  return old;
}

function parseIntHeader(raw: string | null, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    const secs = Math.ceil((dateMs - Date.now()) / 1000);
    if (secs > 0) return secs;
  }
  return fallback;
}

async function ensureChatSession(opts: {
  sessionId: string | null;
  content: string;
  turnId: string;
  running: RunningTurn;
  controller: AbortController;
  release: () => void;
  dispatch: Dispatch<ChatAction>;
  queryClient: QueryClient;
  onSessionCreated?: (session: Session) => void;
}): Promise<string | null> {
  if (opts.sessionId) return opts.sessionId;
  try {
    const created = await sessionsApi.createSession({
      title: opts.content.slice(0, 48),
      source_policy: 'source_first',
    });
    void opts.queryClient.invalidateQueries({ queryKey: ['sessions'] });
    if (opts.controller.signal.aborted) {
      opts.release();
      opts.dispatch({ type: 'aborted', turnId: opts.turnId });
      return null;
    }
    opts.running.sessionId = created.id;
    opts.onSessionCreated?.(created);
    return created.id;
  } catch (err) {
    console.error('Failed to create a session for the copilot:', err);
    opts.release();
    opts.dispatch({ type: 'session_failed', turnId: opts.turnId });
    return null;
  }
}

async function handleRateLimitedResponse(
  response: Response,
  targetId: string,
  turnId: string,
  dispatch: Dispatch<ChatAction>,
  now: () => string
) {
  let body: RateLimitBody = {};
  try {
    body = await response.json();
  } catch {
    // ignore malformed error bodies
  }
  const retryAfter = body.error?.details?.retry_after || parseIntHeader(response.headers.get('retry-after'), 30);
  const limit = parseIntHeader(response.headers.get('x-ratelimit-limit'), 15);
  const message = body.error?.message || body.detail || 'Maximum 15 research chats per minute reached.';
  rateLimitManager.notify({
    scope: 'chat:stream',
    retryAfter,
    limit,
    message,
    endpoint: `/api/v1/chat/sessions/${targetId}/chat`,
  });
  dispatch({
    type: 'rate_limited',
    turnId,
    content: `**Chat limit reached.** ${message} You can send again in about ${retryAfter}s.`,
    createdAt: now(),
  });
}

function applySessionTitlePatch(queryClient: QueryClient, targetId: string, data: ChatStreamEvent) {
  if (!data.done || (!data.session_title && !data.session_summary)) return;
  queryClient.setQueryData(['sessions', targetId], (old: unknown) =>
    patchSessionTitle(old, targetId, data.session_title, data.session_summary)
  );
  queryClient.setQueriesData({ queryKey: ['sessions'] }, (old: unknown) =>
    patchSessionTitle(old, targetId, data.session_title, data.session_summary)
  );
}

async function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  targetId: string,
  turnId: string,
  dispatch: Dispatch<ChatAction>,
  queryClient: QueryClient
) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const processLine = (line: string) => {
    if (!line.startsWith('data: ')) return;
    const raw = line.slice(6).trim();
    if (!raw) return;
    let data: ChatStreamEvent;
    try {
      data = JSON.parse(raw);
    } catch (err) {
      console.error('SSE parse error:', err);
      return;
    }
    dispatch({ type: 'stream_event', turnId, event: data });
    applySessionTitlePatch(queryClient, targetId, data);
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        if (buffer) {
          for (const line of buffer.split('\n')) processLine(line);
        }
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) processLine(line);
    }
  } finally {
    reader.releaseLock?.();
  }
}

/**
 * Streaming research chat for one session. Extracted from LandingChatWindow so the copilot drawer
 * can stay mounted (and keep streaming) while it is collapsed.
 */
export function useResearchChat({ sessionId, preserveStreamOnNull = false, onSessionCreated }: UseResearchChatOptions) {
  const queryClient = useQueryClient();
  const { isScopeRateLimited, getScopeSecondsLeft } = useRateLimit();
  const isRateLimited = isScopeRateLimited('chat:stream');
  const cooldownSec = getScopeSecondsLeft('chat:stream');

  const [{ messages, turn }, dispatch] = useReducer(chatReducer, INITIAL_CHAT_STATE);
  const runningRef = useRef<RunningTurn | null>(null);

  const { data: session } = useQuery({
    queryKey: ['sessions', sessionId],
    queryFn: () => sessionsApi.getSession(sessionId!),
    enabled: Boolean(sessionId),
  });

  const {
    data: history,
    isLoading: isLoadingHistory,
    isFetching: isFetchingHistory,
    isError: historyFailed,
    refetch: refetchHistory,
  } = useQuery({
    queryKey: ['chat', sessionId],
    queryFn: () => chatApi.getMessages(sessionId!),
    enabled: Boolean(sessionId),
  });

  // Opening a different conversation ends the reply in progress. The session id also changes mid-stream when
  // the first message creates the session, or temporarily becomes null while browsing the homescreen (`/`),
  // in which case the reply carries on in the background.
  useEffect(() => {
    const running = runningRef.current;
    if (!running || running.sessionId === sessionId) return;
    if (preserveStreamOnNull && sessionId === null) return;
    running.controller.abort();
    runningRef.current = null;
    dispatch({ type: 'abandoned', turnId: running.id });
  }, [preserveStreamOnNull, sessionId]);

  // The reducer ignores this while a reply is in progress, so a sync can't clobber it
  useEffect(() => {
    dispatch({ type: 'history', sessionId, history });
  }, [sessionId, history]);

  const stop = useCallback(() => {
    runningRef.current?.controller.abort();
  }, []);

  useEffect(() => () => runningRef.current?.controller.abort(), []);

  const send = useCallback(
    async (text: string) => {
      const content = text.trim();
      if (!content || runningRef.current || isRateLimited) return false;

      const turnId = crypto.randomUUID();
      const controller = new AbortController();
      const running: RunningTurn = { id: turnId, controller, sessionId };
      runningRef.current = running;
      const release = () => {
        if (runningRef.current === running) runningRef.current = null;
      };
      dispatch({ type: 'begin', turnId, sessionId });

      const targetId = await ensureChatSession({
        sessionId,
        content,
        turnId,
        running,
        controller,
        release,
        dispatch,
        queryClient,
        onSessionCreated,
      });
      if (!targetId) return false;

      const now = () => new Date().toISOString();
      dispatch({
        type: 'request_started',
        turnId,
        sessionId: targetId,
        userMessage: { id: crypto.randomUUID(), session_id: targetId, role: 'user', content, status: 'sent', created_at: now() },
      });

      try {
        const token = localStorage.getItem('airw_token') || localStorage.getItem('token');
        const response = await fetch(`${API_BASE_URL}/chat/sessions/${targetId}/chat`, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ content }),
        });

        if (response.status === 401) {
          const hadToken = Boolean(localStorage.getItem('airw_token'));
          localStorage.removeItem('airw_token');
          if (hadToken) notifySessionExpired();
          dispatch({ type: 'aborted', turnId });
          return false;
        }

        if (response.status === 429) {
          await handleRateLimitedResponse(response, targetId, turnId, dispatch, now);
          return true;
        }

        if (!response.ok || !response.body) throw new Error(`Chat request failed (${response.status})`);

        dispatch({ type: 'stream_opened', turnId, createdAt: now() });
        await consumeSseStream(response.body, targetId, turnId, dispatch, queryClient);
        dispatch({ type: 'stream_closed', turnId, createdAt: now() });
      } catch (err) {
        if (controller.signal.aborted) {
          dispatch({ type: 'aborted', turnId });
        } else {
          console.error('Copilot chat error:', err);
          dispatch({ type: 'connection_lost', turnId, createdAt: now() });
        }
      } finally {
        release();
        void queryClient.invalidateQueries({ queryKey: ['sessions'] });
        void queryClient.invalidateQueries({ queryKey: ['session-sources', targetId] });
        void queryClient.invalidateQueries({ queryKey: ['sources'] });
        void queryClient.invalidateQueries({ queryKey: ['chat', targetId] });
      }
      return true;
    },
    [isRateLimited, onSessionCreated, queryClient, sessionId]
  );

  return {
    session,
    messages,
    status: turn.phase as CopilotStatus,
    step: turn.step,
    /** Session id of the reply currently in flight, if any (stays set even while browsing the homescreen). */
    activeTurnSessionId: turn.phase === 'idle' ? null : turn.sessionId,
    // Searches, evidence checks and retries of the reply in progress
    activity: turn.phase === 'idle' ? NO_ACTIVITY : turn.activity,
    isLoadingHistory: Boolean(sessionId) && (isLoadingHistory || (historyFailed && isFetchingHistory && history === undefined)),
    // A failed load with nothing cached must not look like an empty conversation.
    isHistoryError: Boolean(sessionId) && historyFailed && !isFetchingHistory && history === undefined,
    retryHistory: () => void refetchHistory(),
    send,
    stop,
    isRateLimited,
    cooldownSec,
  };
}
