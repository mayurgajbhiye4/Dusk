import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { LayoutGrid, Loader2, Maximize2, Plus, X } from 'lucide-react';
import type { ChatMessage } from '@/api/chat';
import { sessionsApi, type Session } from '@/api/sessions';
import type { Source } from '@/api/sources';
import LogoutConfirmPopover from '@/features/auth/LogoutConfirmPopover';
import { useAuth } from '@/features/auth/useAuth';
import { openAuthDialog } from '@/features/auth/authEvents';
import { resolveReferencedSources, splitReferences } from '@/lib/citations';
import { formatSessionTitle } from '@/lib/formatters';
import { introDelay } from '@/lib/motion';
import { cn } from '@/lib/utils';
import Wordmark from '@/components/brand/Wordmark';
import { INGEST_STAGES } from '@/features/marketing/pipelineStages';
import { useAddSource } from './canvas/AddSource';
import type { AddSourceApi } from './canvas/addSourceOptions';
import { BarDivider, FLOATING_BAR, FLOATING_HEADER_SPLIT, IconButton } from './FloatingBar';
import GraphCanvas from './canvas/GraphCanvas';
import MapSketch from './canvas/MapSketch';
import { ALL_RELATIONS, nextCompare, type MapScope, type RelationFilter } from './canvas/graphView';
import SourcesDock, { LIBRARY_SEARCH_ID, type EntityFocus } from './canvas/SourcesDock';
import { IDLE_LIBRARY_ADD, libraryAddReducer, type LibraryAddState } from './libraryAdd';
import { failedIngestPending, libraryDockPending, sessionPendingRows } from './pendingIngest';
import CopilotChat, { type ComposerDraft } from './copilot/CopilotChat';
import { useResearchChat } from './copilot/useResearchChat';
import { type WindowId } from './floatingWindows';
import { neighbourAfterClose, parseTabs, withTab, withoutTab, type SessionTab } from './openTabs';
import SessionTabs from './SessionTabs';
import SessionsBrowser from './SessionsBrowser';
import PipelineStrip from './PipelineStrip';
import WorkspaceBackdrop from './WorkspaceBackdrop';
import { useSceneRotation, useSceneTransition, useSessionsBrowserScene } from './workspaceScenes';
import {
  CONTENT_TOP,
  DOCKED_QUERY,
  EDGE,
  SOURCES_COMPACT_MAX_WIDTH,
  SOURCES_MAX_WIDTH,
  SOURCES_MIN_WIDTH,
  SOURCES_WIDTH,
  clampSourcesWidth,
} from './workspaceLayout';
import SidebarResizeHandle from './SidebarResizeHandle';
import SessionFlow, { type MobileWorkspaceTab, type StudioMode } from './flow/SessionFlow';
import UniversalSearch from './search/UniversalSearch';
import { pickScopeSource, type SearchRow } from './search/searchRows';
import type { FlowRow } from './flow/FlowSources';
import { getSourceKind, getSourceTitle, KIND_META } from './sourceMeta';
import { useSessionsList } from './useSessionsList';
import {
  useKnowledgeGraph,
  useMediaQuery,
  useRebuildRelations,
  useSessionSourceIds,
  useSessionSources,
  useSourceIngest,
  useSourceLookup,
  type PendingSource,
  type WorkspaceGraph,
} from './useWorkspaceData';

type SessionRef = { id: string; title: string };

interface UnifiedWorkspaceProps {
  sessionId: string | null;
  isHome: boolean;
  onOpenSession: (session: SessionRef) => void;
  onOpenBrowser: () => void;
  onNewConversation: () => void;
  onSessionDeleted: (sessionId: string) => void;
}

const NOTHING_COMPARED: ReadonlySet<string> = new Set();
const TABS_KEY = 'scout_ws_tabs';
const SOURCES_COLLAPSED_KEY = 'scout_ws_sources_collapsed';
const STUDIO_MODE_KEY = 'scout_ws_studio_mode';
const STUDIO_COLLAPSED_KEY = 'scout_ws_studio_collapsed';
const STUDIO_EXPANDED_KEY = 'scout_ws_studio_expanded';
const INTRO_MS = 1000;

const windowDomId = (id: WindowId) => `ws-window-${id}`;

function writePref(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // storage unavailable (private mode); preferences just won't persist
  }
}

/** Where a source came from, in a few words: its site, or what kind of source it is. */
function sourceOrigin(source: Source): string {
  const kind = getSourceKind(source);
  if (kind === 'notes') return 'Your notes';
  try {
    return source.canonical_uri ? new URL(source.canonical_uri).hostname.replace(/^www\./, '') : KIND_META[kind].label;
  } catch {
    return KIND_META[kind].label;
  }
}

function readTabs(): SessionTab[] {
  try {
    return parseTabs(localStorage.getItem(TABS_KEY));
  } catch {
    return [];
  }
}

function readBoolPref(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    return raw === 'true';
  } catch {
    return fallback;
  }
}

function readStudioMode(): StudioMode {
  try {
    const saved = localStorage.getItem(STUDIO_MODE_KEY);
    if (saved === 'normal' || saved === 'collapsed' || saved === 'expanded') return saved;
    if (localStorage.getItem(STUDIO_COLLAPSED_KEY) === 'true') return 'collapsed';
    if (localStorage.getItem(STUDIO_EXPANDED_KEY) === 'true') return 'expanded';
    return 'normal';
  } catch {
    return 'normal';
  }
}

function focusElementById(id: string) {
  requestAnimationFrame(() => document.getElementById(id)?.focus());
}

function resolveSyncedTabs(
  tabs: SessionTab[],
  sessionId: string | null,
  activeTabTitle: string,
  isAuthenticated: boolean,
  closedTabId: string | null
): SessionTab[] {
  if (!isAuthenticated) return tabs.length > 0 ? [] : tabs;
  if (!sessionId || sessionId === closedTabId) return tabs;
  return withTab(tabs, { id: sessionId, title: activeTabTitle });
}

function openNeighbourOrNew(
  neighbour: SessionTab | null,
  onOpenSession: (session: SessionRef) => void,
  onNewConversation: () => void
) {
  if (neighbour) onOpenSession(neighbour);
  else onNewConversation();
}

function resolveActiveTabTitle(sessionId: string | null, chatTitle: string | undefined, sessions: Session[]): string {
  if (!sessionId) return '';
  return chatTitle ?? sessions.find((s) => s.id === sessionId)?.title ?? '';
}

function collectNeededSourceIds(
  selectedSourceId: string | null,
  messages: ChatMessage[],
  graph: WorkspaceGraph,
  selectedEntity: EntityFocus | null
): Set<string> {
  const ids = new Set<string>();
  if (selectedSourceId) ids.add(selectedSourceId);
  for (const m of messages) {
    for (const c of m.citations ?? []) {
      if (c.source_id) ids.add(c.source_id);
    }
  }
  if (selectedEntity) {
    const node = graph.nodes.find((n) => n.id === selectedEntity.id);
    node?.sourceIds.slice(0, 50).forEach((id) => ids.add(id));
  }
  return ids;
}

function buildEntityCountBySource(graph: WorkspaceGraph): Map<string, number> {
  const counts = new Map<string, number>();
  graph.entitiesBySource.forEach((set, id) => counts.set(id, set.size));
  return counts;
}

function getFocusSourceIds(graph: WorkspaceGraph, selectedEntity: EntityFocus | null): Set<string> | null {
  if (!selectedEntity) return null;
  const node = graph.nodes.find((n) => n.id === selectedEntity.id);
  return new Set(node?.sourceIds ?? []);
}

function buildConceptsByLabel(graph: WorkspaceGraph): Map<string, EntityFocus> {
  const concepts = new Map<string, EntityFocus>();
  graph.nodes.forEach((n) => {
    if (n.isSource || n.isUser) return;
    const key = n.label.trim().toLowerCase();
    if (!concepts.has(key)) concepts.set(key, { id: n.id, name: n.label, type: n.type });
  });
  return concepts;
}

function resolveSelectedSourceId(
  selectedSourceIdState: string | null,
  sourcesById: Map<string, Source>,
  isResolving: (id: string) => boolean
): string | null {
  if (!selectedSourceIdState) return null;
  return sourcesById.has(selectedSourceIdState) || isResolving(selectedSourceIdState) ? selectedSourceIdState : null;
}

function filterComparedIds(
  compared: { sessionId: string | null; ids: ReadonlySet<string> },
  sessionId: string | null,
  sessionSourceIds: ReadonlySet<string>
): Set<string> {
  if (compared.sessionId !== sessionId) return new Set<string>();
  const live = [...compared.ids].filter((id) => sessionSourceIds.has(id));
  return new Set(live.length >= 2 ? live : []);
}

function buildMapScope(
  comparedIds: Set<string>,
  selectedSource: Source | null,
  sessionId: string | null,
  sessionTitle: string,
  sessionSourceIds: Set<string>
): MapScope | null {
  if (comparedIds.size > 0) return { kind: 'compare', title: `Comparing ${comparedIds.size} sources`, sourceIds: comparedIds };
  if (selectedSource) return { kind: 'source', title: getSourceTitle(selectedSource), sourceIds: new Set([selectedSource.id]) };
  if (sessionId) return { kind: 'session', title: sessionTitle, sourceIds: sessionSourceIds };
  return null;
}

function buildScopeKey(mapScope: MapScope | null): string {
  if (!mapScope) return '';
  return `${mapScope.kind}:${[...mapScope.sourceIds].sort((a, b) => a.localeCompare(b)).join(',')}`;
}

function buildFlowRows(
  sources: Source[],
  pending: PendingSource[],
  entityCountBySource: Map<string, number>,
  sessionId: string | null
): FlowRow[] {
  const added = sources
    .filter((s) => s.status !== 'failed')
    .map((s) => ({
      id: s.id,
      sourceId: s.id,
      kind: getSourceKind(s),
      title: getSourceTitle(s),
      origin: sourceOrigin(s),
      conceptCount: entityCountBySource.get(s.id) ?? 0,
    }));
  // A finished one stays until the session's list has it, so the row doesn't blink out in between.
  // Failed rows stay too: their error, retry, and dismiss live on the row (and again above the composer).
  // Newest first, like the list, so they sit above the pages still to load
  const inFlight = sessionPendingRows(pending, sessionId, new Set(added.map((s) => s.title))).map((p) => ({
    id: `pending:${p.tempId}`,
    kind: p.kind,
    title: p.title,
    origin: '',
    pending: p,
  }));
  return [...inFlight, ...added];
}

function buildCitedIndex(
  messages: ChatMessage[],
  status: string,
  sessionSourceIds: ReadonlySet<string>
): Map<string, number> {
  const byId = new Map<string, number>();
  const last = [...messages].reverse().find((m) => m.role === 'assistant');
  if (!last || status !== 'idle') return byId;
  const refs = resolveReferencedSources(last.citations ?? [], splitReferences(last.content).body);
  for (const ref of refs) {
    if (ref.sourceId && sessionSourceIds.has(ref.sourceId) && !byId.has(ref.sourceId)) {
      byId.set(ref.sourceId, ref.displayIndex);
    }
  }
  return byId;
}

function buildLitIds(
  hoveredSourceId: string | null,
  selectedSourceId: string | null,
  comparedIds: ReadonlySet<string>,
  focusSourceIds: ReadonlySet<string> | null
): Set<string> {
  const set = new Set<string>();
  if (hoveredSourceId) set.add(hoveredSourceId);
  if (selectedSourceId) set.add(selectedSourceId);
  comparedIds.forEach((id) => set.add(id));
  focusSourceIds?.forEach((id) => set.add(id));
  return set;
}

function getIngestStatus(ingesting: Array<PendingSource & { status: 'ingesting' }>) {
  const mapping = ingesting.length > 0;
  const stage = ingesting.some((p) => p.phase === 'reading') ? 0 : 1;
  let copy = stage === 0 ? 'Reading your source…' : 'Indexing passages…';
  if (ingesting.length > 1) copy = `Mapping ${ingesting.length} sources…`;
  return { mapping, stage, copy };
}

function boardEmptyMessage(mapping: boolean, ingestCopy: string, hasSources: boolean): string {
  if (mapping) return ingestCopy;
  return hasSources ? "These sources aren't mapped yet." : 'Paste a link or add a source to map its concepts.';
}

function getLibraryWindowStyle(floating: boolean, width: number, intro?: CSSProperties): CSSProperties {
  if (!floating) return SHEET_INSET;
  return {
    left: EDGE,
    top: CONTENT_TOP,
    bottom: EDGE,
    width,
    maxWidth: `calc(100% - ${EDGE * 2}px)`,
    ...intro,
  };
}

function resolveSessionTitle(sessionId: string | null, rawTitle: string | undefined): string {
  if (!sessionId) return 'New research';
  return formatSessionTitle(rawTitle) || 'Research session';
}

function getIngestingPending(pending: PendingSource[]): Array<PendingSource & { status: 'ingesting' }> {
  return pending.flatMap((p) => (p.status === 'ingesting' ? [p] : []));
}

function isPromptBoxMode(sessionId: string | null, messageCount: number, chatStatus: string): boolean {
  return !sessionId && messageCount === 0 && chatStatus === 'idle';
}

function canReturnToSession(sessionId: string | null, selectedSource: Source | null, comparedCount: number): boolean {
  return Boolean(sessionId && (selectedSource || comparedCount > 0));
}

function computeTotalSources(sessionId: string | null, sessionSourceIdCount: number, loadedCount: number): number {
  return sessionId ? Math.max(sessionSourceIdCount, loadedCount) : 0;
}

function getDropCooldown(addSource: AddSourceApi): number {
  return addSource.disabled ? addSource.cooldownSec : 0;
}

function dropSourcesOnMap(data: DataTransfer, addSource: AddSourceApi) {
  return addSource.dropSources(data);
}

function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return Boolean(el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable));
}

interface SearchPickHandlers {
  openSession: (session: SessionRef) => void;
  selectSource: (id: string | null) => void;
  mapScopeSourceIds: ReadonlySet<string>;
  sessionSourceIds: ReadonlySet<string>;
  draftAboutConcept: (name: string) => void;
  setSelectedEntity: (entity: EntityFocus | null) => void;
}

function dispatchSearchResult(row: SearchRow, handlers: SearchPickHandlers) {
  if (row.kind === 'session') {
    handlers.openSession({ id: row.session.id, title: row.session.title });
    return;
  }
  if (row.kind === 'source') {
    handlers.selectSource(row.source.id);
    return;
  }
  const entity = row.kind === 'relation' ? row.relation.source : row.entity;
  const sourceIds = row.kind === 'relation' ? row.relation.source_ids : row.entity.source_ids;
  const scope = pickScopeSource(sourceIds, handlers.mapScopeSourceIds, handlers.sessionSourceIds);
  if (!scope) {
    // Nothing of the user's holds it any longer, so there's no map to show it on: ask about it instead
    handlers.draftAboutConcept(entity.label);
    return;
  }
  if (!scope.alreadyShown) handlers.selectSource(scope.sourceId);
  handlers.setSelectedEntity({ id: entity.id, name: entity.label, type: entity.type });
}

interface WorkspaceShortcutOptions {
  chatStatus: string;
  stopChat: () => void;
  focusCopilot: () => void;
  clearSelection: () => void;
  hasSelection: boolean;
  libraryOpen: boolean;
  closeLibrary: () => void;
  toggleSourcesCollapsed: () => void;
}

function handleEscapeKey(e: KeyboardEvent, opts: WorkspaceShortcutOptions) {
  if (opts.chatStatus !== 'idle') {
    opts.stopChat();
  } else if (opts.libraryOpen) {
    opts.closeLibrary();
  } else if (!isTypingTarget(e.target) && opts.hasSelection) {
    opts.clearSelection();
  }
}

function handleWorkspaceKeyDown(e: KeyboardEvent, opts: WorkspaceShortcutOptions) {
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key.toLowerCase() === 'b') {
    e.preventDefault();
    opts.toggleSourcesCollapsed();
    return;
  }
  if (mod && e.key.toLowerCase() === 'j') {
    e.preventDefault();
    opts.focusCopilot();
    return;
  }
  if (e.key === 'Escape' && !e.defaultPrevented) {
    handleEscapeKey(e, opts);
  }
}

function useSidebarPrefs(closeLibrary: () => void) {
  const [sourcesCollapsed, setSourcesCollapsed] = useState<boolean>(() => readBoolPref(SOURCES_COLLAPSED_KEY, false));
  const [sourcesWidth, setSourcesWidthState] = useState<number>(SOURCES_WIDTH);
  const [studioMode, setStudioMode] = useState<StudioMode>(readStudioMode);

  useEffect(() => writePref(SOURCES_COLLAPSED_KEY, String(sourcesCollapsed)), [sourcesCollapsed]);
  useEffect(() => writePref(STUDIO_MODE_KEY, studioMode), [studioMode]);

  const setSourcesWidth = useCallback((width: number) => {
    setSourcesWidthState(clampSourcesWidth(width));
  }, []);

  const toggleSourcesCollapsed = useCallback(() => {
    setSourcesCollapsed((prev) => {
      const next = !prev;
      focusElementById(next ? 'sources-rail-toggle' : 'sources-collapse-toggle');
      return next;
    });
  }, []);

  const toggleStudioCollapsed = useCallback(() => {
    setStudioMode((prev) => {
      const next: StudioMode = prev === 'collapsed' ? 'normal' : 'collapsed';
      focusElementById(next === 'collapsed' ? 'studio-rail-toggle' : 'studio-collapse-toggle');
      return next;
    });
  }, []);

  const toggleStudioExpanded = useCallback(() => {
    setStudioMode((prev) => (prev === 'expanded' ? 'normal' : 'expanded'));
  }, []);

  const expandStudio = useCallback(() => {
    setStudioMode('expanded');
  }, []);

  const expandToSources = useCallback(() => {
    closeLibrary();
    setSourcesCollapsed(false);
  }, [closeLibrary]);

  return {
    sourcesCollapsed,
    sourcesWidth,
    studioMode,
    setSourcesWidth,
    toggleSourcesCollapsed,
    toggleStudioCollapsed,
    toggleStudioExpanded,
    expandStudio,
    expandToSources,
  };
}

function useIntroTiming() {
  // Windows open on load stagger in after the top bar; ones opened later open straight away
  const [introDone, setIntroDone] = useState(false);
  useEffect(() => {
    const t = window.setTimeout(() => setIntroDone(true), INTRO_MS);
    return () => window.clearTimeout(t);
  }, []);
  return (ms: number) => (introDone ? undefined : introDelay(ms));
}

function useWorkspaceWindows() {
  const floating = useMediaQuery('(min-width: 768px)');
  const [libraryOpen, setLibraryOpen] = useState(false);

  const openLibrary = useCallback(() => {
    setLibraryOpen(true);
    focusElementById(LIBRARY_SEARCH_ID);
  }, []);

  const closeLibrary = useCallback(() => {
    setLibraryOpen(false);
  }, []);

  const focusCopilot = useCallback(() => {
    focusElementById('copilot-input');
  }, []);

  return {
    floating,
    libraryOpen,
    openLibrary,
    closeLibrary,
    focusCopilot,
  };
}

function useSessionCreation(sessionId: string | null, onOpenSession: (session: SessionRef) => void) {
  // A source added before there's a session starts one, so everything from the first action on is one session.
  // Quick drops share the one being created.
  const queryClient = useQueryClient();
  const creatingSession = useRef<Promise<string> | null>(null);
  useEffect(() => {
    creatingSession.current = null;
  }, [sessionId]);
  return useCallback(
    (title: string) => {
      if (creatingSession.current) return creatingSession.current;
      const promise = sessionsApi.createSession({ title: title.slice(0, 48), source_policy: 'source_first' }).then((created) => {
        void queryClient.invalidateQueries({ queryKey: ['sessions'] });
        onOpenSession(created);
        return created.id;
      });
      promise.catch(() => {
        creatingSession.current = null;
      });
      creatingSession.current = promise;
      return promise;
    },
    [onOpenSession, queryClient]
  );
}

function useLibraryAdd(sessionId: string | null, ensureSession: (title: string) => Promise<string>) {
  const queryClient = useQueryClient();
  // Adding a source from your library: to the open session, or to a new one started for it, like a dropped link
  const [libraryAdd, dispatchLibraryAdd] = useReducer(libraryAddReducer, IDLE_LIBRARY_ADD);
  const libraryRequest = useRef(0);
  const addFromLibrary = useCallback(
    async (source: Source) => {
      libraryRequest.current += 1;
      const requestId = libraryRequest.current;
      dispatchLibraryAdd({ type: 'start', sourceId: source.id, requestId });
      try {
        const target = sessionId ?? (await ensureSession('New Session'));
        await sessionsApi.addLibrarySource(target, source.id);
        // The card keeps "Adding…" until the session's list has it, so it goes straight to "In this session"
        await queryClient.invalidateQueries({ queryKey: ['session-sources', target] });
        void queryClient.invalidateQueries({ queryKey: ['sessions'] });
        dispatchLibraryAdd({ type: 'done', requestId });
      } catch {
        dispatchLibraryAdd({
          type: 'fail',
          requestId,
          message: "Couldn't add it to this session. Try again.",
        });
      }
    },
    [ensureSession, queryClient, sessionId]
  );
  return { libraryAdd, addFromLibrary };
}

function useOpenSessionTabs({
  isAuthenticated,
  sessionId,
  activeTabTitle,
  onOpenSession,
  onNewConversation,
  onSessionDeleted,
}: {
  isAuthenticated: boolean;
  sessionId: string | null;
  activeTabTitle: string;
  onOpenSession: (session: SessionRef) => void;
  onNewConversation: () => void;
  onSessionDeleted: (sessionId: string) => void;
}) {
  // ── Tabs: the sessions kept open (remembered). The open session is always one of them, however it was opened ──
  const [tabs, setTabs] = useState<SessionTab[]>(readTabs);
  // The tab just closed, until the URL has moved off its session; without it the rule above would put it straight back
  const [closedTabId, setClosedTabId] = useState<string | null>(null);
  useEffect(() => writePref(TABS_KEY, JSON.stringify(tabs)), [tabs]);

  if (closedTabId && closedTabId !== sessionId) {
    setClosedTabId(null);
  } else {
    const next = resolveSyncedTabs(tabs, sessionId, activeTabTitle, isAuthenticated, closedTabId);
    if (next !== tabs) setTabs(next);
  }

  const dropTab = (id: string) => {
    if (id === sessionId) setClosedTabId(id);
    setTabs((prev) => withoutTab(prev, id));
  };

  // Closing a tab keeps the session; closing the open one moves to the tab beside it, or to a new conversation
  const closeTab = (id: string) => {
    const neighbour = neighbourAfterClose(tabs, id);
    dropTab(id);
    if (id !== sessionId) return;
    openNeighbourOrNew(neighbour, onOpenSession, onNewConversation);
  };

  const sessionDeleted = (id: string) => {
    dropTab(id);
    onSessionDeleted(id);
  };

  return { tabs, closeTab, sessionDeleted };
}

type SourceSelection =
  | { kind: 'none' }
  | { kind: 'single'; sourceId: string }
  | { kind: 'compare'; sessionId: string | null; ids: ReadonlySet<string> };

const NO_SOURCE_SELECTION: SourceSelection = { kind: 'none' };

function useWorkspaceSelection(
  isAuthenticated: boolean,
  sessionId: string | null,
  sessionSourceIds: ReadonlySet<string>,
  messages: ChatMessage[],
  graph: WorkspaceGraph
) {
  // ── Cross-highlight state shared by sources, map and chat ──
  const [hoveredSourceId, setHoveredSourceId] = useState<string | null>(null);
  // Source selection is mutually exclusive: none, one source, or two+ sources compared in a session
  const [sourceSelection, setSourceSelection] = useState<SourceSelection>(NO_SOURCE_SELECTION);
  const [selectedEntity, setSelectedEntity] = useState<EntityFocus | null>(null);

  const selectedSourceIdState = sourceSelection.kind === 'single' ? sourceSelection.sourceId : null;

  // Sources the chat, the map's inspector or the selection point at; any no list has loaded yet are fetched by id
  const neededSourceIds = useMemo(
    () => collectNeededSourceIds(selectedSourceIdState, messages, graph, selectedEntity),
    [messages, graph, selectedEntity, selectedSourceIdState]
  );
  const { sourcesById, isResolving } = useSourceLookup(isAuthenticated, neededSourceIds);
  const focusSourceIds = useMemo(() => getFocusSourceIds(graph, selectedEntity), [graph, selectedEntity]);

  // Selections pointing at deleted sources are treated as cleared.
  const selectedSourceId = resolveSelectedSourceId(selectedSourceIdState, sourcesById, isResolving);
  const selectedSource = selectedSourceId ? sourcesById.get(selectedSourceId) ?? null : null;

  // Only sources still in this session count, and it takes two to compare
  const comparedIds = useMemo(
    () =>
      sourceSelection.kind === 'compare'
        ? filterComparedIds(sourceSelection, sessionId, sessionSourceIds)
        : new Set<string>(),
    [sourceSelection, sessionId, sessionSourceIds]
  );

  // Picking a source (or none) ends a comparison. Comparing only changes the map; the chat stays on the whole session.
  const selectSource = useCallback((id: string | null) => {
    setSourceSelection(id ? { kind: 'single', sourceId: id } : NO_SOURCE_SELECTION);
  }, []);

  const toggleCompare = useCallback(
    (id: string) => {
      const next = nextCompare(comparedIds, selectedSourceId, id);
      if (next.compared.size >= 2) {
        setSourceSelection({ kind: 'compare', sessionId, ids: next.compared });
      } else if (next.selected) {
        setSourceSelection({ kind: 'single', sourceId: next.selected });
      } else {
        setSourceSelection(NO_SOURCE_SELECTION);
      }
    },
    [comparedIds, selectedSourceId, sessionId]
  );

  // A source taken out of the session can't stay picked or lit; comparisons already drop sources outside the session
  const onSourceRemoved = useCallback(
    (id: string) => {
      if (selectedSourceId === id) selectSource(null);
      setHoveredSourceId((h) => (h === id ? null : h));
    },
    [selectSource, selectedSourceId]
  );

  const clearSelection = useCallback(() => {
    setSelectedEntity(null);
    selectSource(null);
  }, [selectSource]);

  const hasSelection = Boolean(selectedEntity || selectedSourceId || comparedIds.size > 0);

  return {
    hoveredSourceId,
    setHoveredSourceId,
    selectedSourceId,
    selectedSource,
    comparedIds,
    selectedEntity,
    setSelectedEntity,
    sourcesById,
    focusSourceIds,
    selectSource,
    toggleCompare,
    onSourceRemoved,
    clearSelection,
    hasSelection,
  };
}

function useWorkspaceShortcuts(opts: WorkspaceShortcutOptions) {
  const {
    chatStatus,
    stopChat,
    focusCopilot,
    clearSelection,
    hasSelection,
    libraryOpen,
    closeLibrary,
    toggleSourcesCollapsed,
  } = opts;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) =>
      handleWorkspaceKeyDown(e, {
        chatStatus,
        stopChat,
        focusCopilot,
        clearSelection,
        hasSelection,
        libraryOpen,
        closeLibrary,
        toggleSourcesCollapsed,
      });
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    chatStatus,
    clearSelection,
    closeLibrary,
    focusCopilot,
    hasSelection,
    libraryOpen,
    stopChat,
    toggleSourcesCollapsed,
  ]);
}

/**
 * The research workspace, arranged left to right:
 * - Left: compact Sources & History sidebar (collapsible to icon rail)
 * - Center: Chat window
 * - Right: Studio panel displaying the interactive MapView (expandable & collapsible to icon rail)
 */
export default function UnifiedWorkspace({
  sessionId,
  isHome,
  onOpenSession,
  onOpenBrowser,
  onNewConversation,
  onSessionDeleted,
}: Readonly<UnifiedWorkspaceProps>) {
  const { isAuthenticated, isLoading: isAuthLoading, user, logout } = useAuth();
  const windows = useWorkspaceWindows();
  const sidebar = useSidebarPrefs(windows.closeLibrary);
  const intro = useIntroTiming();

  // The map renders its caption and controls inside the right-hand Studio panel
  const [dockSlot, setDockSlot] = useState<HTMLDivElement | null>(null);
  const [headerSlot, setHeaderSlot] = useState<HTMLDivElement | null>(null);
  const [inspectorSlot, setInspectorSlot] = useState<HTMLDivElement | null>(null);
  const [draft, setDraft] = useState<ComposerDraft | null>(null);
  const [mobileTab, setMobileTab] = useState<MobileWorkspaceTab>('chat');
  // Driven by the route: `/` shows the Sessions Browser; `/new` and `/sessions/:id` show the 3-panel workspace
  const browserOpen = isHome;

  // ── Data ──
  // Only fetch the sessions list when the Sessions Browser is open, and only fetch the knowledge graph
  // when the 3-panel session workspace is visible, so neither competes on initial load of the other view.
  const sessionsList = useSessionsList(isAuthenticated && browserOpen);
  const knowledge = useKnowledgeGraph(isAuthenticated && !browserOpen);
  const relations = useRebuildRelations();
  const { ids: sessionSourceIds, isLoading: isLoadingSessionSourceIds } = useSessionSourceIds(sessionId);
  const sessionSources = useSessionSources(isAuthenticated ? sessionId : null);
  const ensureSession = useSessionCreation(sessionId, onOpenSession);
  const ingest = useSourceIngest(sessionId, ensureSession);
  const addSource = useAddSource(ingest.ingest);
  const { libraryAdd, addFromLibrary } = useLibraryAdd(sessionId, ensureSession);
  const chat = useResearchChat({
    sessionId,
    preserveStreamOnNull: browserOpen,
    onSessionCreated: (s: Session) => onOpenSession(s),
  });

  const activeTabTitle = resolveActiveTabTitle(sessionId, chat.session?.title, sessionsList.sessions);
  const { tabs, closeTab, sessionDeleted } = useOpenSessionTabs({
    isAuthenticated,
    sessionId,
    activeTabTitle,
    onOpenSession,
    onNewConversation,
    onSessionDeleted,
  });

  const selection = useWorkspaceSelection(isAuthenticated, sessionId, sessionSourceIds, chat.messages, knowledge.graph);

  // In-flight rows, and failures, stay in the library dock. A phone sheet covers the chat, so the error has to be here too.
  const dockPending = useMemo(() => libraryDockPending(ingest.pending), [ingest.pending]);
  const chatIngest = useMemo(() => failedIngestPending(ingest.pending), [ingest.pending]);
  const entityCountBySource = useMemo(() => buildEntityCountBySource(knowledge.graph), [knowledge.graph]);
  // Concepts named in an answer, matched to the knowledge map by name so the answer can show them there
  const conceptsByLabel = useMemo(() => buildConceptsByLabel(knowledge.graph), [knowledge.graph]);
  const findConcept = useCallback((label: string) => conceptsByLabel.get(label.trim().toLowerCase()) ?? null, [conceptsByLabel]);

  const askCopilot = useCallback(
    (text: string) => {
      setDraft({ text, nonce: Date.now() });
      setMobileTab('chat');
      windows.focusCopilot();
    },
    [windows]
  );

  // Clicking an entity pill in the Mind Map triggers the sample discussion prompt directly in Chat
  const triggerMindMapPrompt = useCallback(
    (prompt: string) => {
      if (chat.status === 'idle') {
        void chat.send(prompt);
      } else {
        setDraft({ text: prompt, nonce: Date.now() });
      }
      setMobileTab('chat');
      windows.focusCopilot();
    },
    [chat, windows]
  );

  // A concept picked on the map: the chat drafts a question about it, ready to send, unless one is being typed
  const draftAboutConcept = useCallback(
    (name: string) => {
      setDraft({ text: `Explain "${name}" using my sources`, nonce: Date.now(), keepTyped: true });
      setMobileTab('chat');
      windows.focusCopilot();
    },
    [windows]
  );

  // Dropping sources on the map adds them to the session
  const dropOnMap = (data: DataTransfer) => dropSourcesOnMap(data, addSource);

  // Links pasted on the workspace land on the map
  const pasteOnMap = (links: string[]) => {
    links.forEach((link) => ingest.ingest('web', link));
  };

  // Picking a session closes any open library overlay and opens the session workspace
  const openSession = (s: SessionRef) => {
    windows.closeLibrary();
    if (s.id !== sessionId) selection.clearSelection();
    onOpenSession(s);
  };

  const newConversation = () => {
    windows.closeLibrary();
    selection.clearSelection();
    onNewConversation();
    windows.focusCopilot();
  };

  const openBrowser = useCallback(() => {
    windows.closeLibrary();
    onOpenBrowser();
  }, [onOpenBrowser, windows]);

  // Quick-start from the Sessions Browser's centered pill bar: URLs ingest directly; questions open & ask
  const quickStartFromBrowser = (raw: string) => {
    const text = raw.trim();
    if (!text) return;
    windows.closeLibrary();
    selection.clearSelection();
    onNewConversation();
    if (/^https?:\/\/\S+$/i.test(text)) {
      ingest.ingest('web', text, undefined, { forceNewSession: true });
      return;
    }
    if (chat.status === 'idle') {
      void chat.send(text);
    } else {
      setDraft({ text, nonce: Date.now() });
      windows.focusCopilot();
    }
  };

  const dropOnBrowser = (data: DataTransfer) => {
    selection.clearSelection();
    onNewConversation();
    return addSource.dropSources(data, { forceNewSession: true });
  };

  useWorkspaceShortcuts({
    chatStatus: chat.status,
    stopChat: chat.stop,
    focusCopilot: windows.focusCopilot,
    clearSelection: selection.clearSelection,
    hasSelection: selection.hasSelection,
    libraryOpen: windows.libraryOpen,
    closeLibrary: windows.closeLibrary,
    toggleSourcesCollapsed: sidebar.toggleSourcesCollapsed,
  });

  const sessionTitle = resolveSessionTitle(sessionId, chat.session?.title);
  // ── What the map is about: the sources being compared, else the selected one, else the open session's, else nothing ──
  const mapScope = useMemo<MapScope | null>(
    () => buildMapScope(selection.comparedIds, selection.selectedSource, sessionId, sessionTitle, sessionSourceIds),
    [selection.comparedIds, selection.selectedSource, sessionId, sessionTitle, sessionSourceIds]
  );

  // ── Search: each result opens where it lives ──
  const openSearchResult = (row: SearchRow) => {
    if (browserOpen && row.kind !== 'session') {
      onNewConversation();
    }
    dispatchSearchResult(row, {
      openSession,
      selectSource: selection.selectSource,
      mapScopeSourceIds: mapScope?.sourceIds ?? NOTHING_COMPARED,
      sessionSourceIds,
      draftAboutConcept,
      setSelectedEntity: selection.setSelectedEntity,
    });
  };

  // The relationship chip belongs to the scope it was picked in; a new scope starts back at '*'
  const scopeKey = buildScopeKey(mapScope);
  const [pickedRelation, setPickedRelation] = useState<{ scopeKey: string; filter: RelationFilter }>({
    scopeKey: '',
    filter: ALL_RELATIONS,
  });
  const relationFilter = pickedRelation.scopeKey === scopeKey ? pickedRelation.filter : ALL_RELATIONS;
  const promptBox = isPromptBoxMode(sessionId, chat.messages.length, chat.status);

  // ── The flow: this session's sources (and ones being added to it), what the last answer cited, and the map's size ──
  const flowRows = useMemo<FlowRow[]>(
    () => buildFlowRows(sessionSources.sources, ingest.pending, entityCountBySource, sessionId),
    [entityCountBySource, ingest.pending, sessionId, sessionSources.sources]
  );
  // The number the latest answer cites each of this session's sources by, so the sources column can carry the same [n]
  const citedIndex = useMemo(
    () => buildCitedIndex(chat.messages, chat.status, sessionSourceIds),
    [chat.messages, chat.status, sessionSourceIds]
  );
  const litIds = useMemo(
    () => buildLitIds(selection.hoveredSourceId, selection.selectedSourceId, selection.comparedIds, selection.focusSourceIds),
    [selection.comparedIds, selection.focusSourceIds, selection.hoveredSourceId, selection.selectedSourceId]
  );
  const ingesting = useMemo(() => getIngestingPending(ingest.pending), [ingest.pending]);

  // Each source starting to be read, and each answer starting, moves the workspace backdrop on to its next landscape.
  // On the All Sessions grid page, the backdrop dynamically advances whenever any session is updated (chat or source updates).
  const ingestingKeys = useMemo(() => ingesting.map((p) => `${p.tempId}:${p.attempt ?? 0}`), [ingesting]);
  const workspaceScene = useSceneRotation({ ingestingKeys, answering: chat.status !== 'idle' });
  const browserScene = useSessionsBrowserScene(sessionsList.sessions);
  const scene = useSceneTransition(browserOpen ? browserScene.index : workspaceScene.index);

  const ingestStatus = getIngestStatus(ingesting);
  // Stop polling as soon as newly ingested sources appear in the knowledge graph
  useEffect(() => {
    for (const id of ingest.extractingMapIds) {
      if ((entityCountBySource.get(id) ?? 0) > 0) {
        ingest.markMapExtracted(id);
      }
    }
  }, [entityCountBySource, ingest]);
  const buildingMindMap = useMemo(
    () => ingest.extractingMapIds.some((id) => (entityCountBySource.get(id) ?? 0) === 0),
    [entityCountBySource, ingest.extractingMapIds]
  );
  const canBackToSession = canReturnToSession(sessionId, selection.selectedSource, selection.comparedIds.size);
  const totalSources = computeTotalSources(sessionId, sessionSourceIds.size, sessionSources.sources.length);

  const centerChat = (
    <CopilotChat
      chat={chat}
      sessionId={sessionId}
      sessionTitle={sessionTitle}
      sourceCount={totalSources}
      promptBox={promptBox}
      addSource={addSource}
      ingest={{ items: chatIngest, onRetry: ingest.retry, onDismiss: ingest.dismiss }}
      draft={draft}
      entityFocus={selection.selectedEntity}
      onClearConcept={() => selection.setSelectedEntity(null)}
      selectedSource={selection.selectedSource}
      onClearSource={() => selection.selectSource(null)}
      sourcesById={selection.sourcesById}
      onHoverSource={selection.setHoveredSourceId}
      onSelectSource={selection.selectSource}
      findConcept={findConcept}
      onFocusConcept={selection.setSelectedEntity}
    />
  );

  return (
    <div className="font-ui relative h-full w-full overflow-hidden text-[var(--ws-ink)]">
      <WorkspaceBackdrop index={scene.index} previous={scene.previous} />

      {/* ── Main canvas: full-screen Sessions Browser or Three-panel workspace (Sources → Chat → Studio) ── */}
      <main className="ui-in-fade absolute inset-0">
        {browserOpen ? (
          <SessionsBrowser
            list={sessionsList}
            activeSessionId={sessionId ?? chat.activeTurnSessionId}
            openTabs={tabs}
            answering={chat.status !== 'idle'}
            onOpen={openSession}
            onNew={newConversation}
            onQuickStart={quickStartFromBrowser}
            onDropSources={dropOnBrowser}
            addSource={addSource}
            onDeleted={sessionDeleted}
          />
        ) : (
          <SessionFlow
            rows={flowRows}
            totalSources={totalSources}
            moreSources={sessionSources}
            litIds={litIds}
            citedIndex={citedIndex}
            chat={centerChat}
            map={
              <GraphCanvas
                graph={knowledge.graph}
                sourcesById={selection.sourcesById}
                isAuthenticated={isAuthenticated}
                isLoading={knowledge.isLoading || (Boolean(sessionId) && isLoadingSessionSourceIds)}
                isError={knowledge.isError}
                isFetching={knowledge.isFetching}
                onRetry={() => knowledge.refetch()}
                hoveredSourceId={selection.hoveredSourceId}
                selectedSourceId={selection.selectedSourceId}
                selectedEntity={selection.selectedEntity}
                onHoverSource={selection.setHoveredSourceId}
                onSelectSource={selection.selectSource}
                onSelectEntity={selection.setSelectedEntity}
                onAsk={askCopilot}
                onTriggerMindMapPrompt={triggerMindMapPrompt}
                onOpenMindMap={sidebar.expandStudio}
                onPickConcept={draftAboutConcept}
                onAddSource={() => addSource.openLink('web')}
                scope={mapScope}
                onOpenSources={windows.openLibrary}
                onOpenSessions={openBrowser}
                relationFilter={relationFilter}
                onRelationFilterChange={(filter: RelationFilter) => setPickedRelation({ scopeKey, filter })}
                onBackToSession={canBackToSession ? () => selection.selectSource(null) : undefined}
                onRebuildRelations={() => relations.rebuild()}
                isRebuildingRelations={relations.isRebuilding || buildingMindMap}
                rebuildError={relations.error}
                onDropSources={dropOnMap}
                onPasteLinks={pasteOnMap}
                dropPausedFor={getDropCooldown(addSource)}
                variant="board"
                boardEmpty={
                  <BoardEmptyState
                    mapping={ingestStatus.mapping}
                    buildingMindMap={buildingMindMap}
                    ingestStage={ingestStatus.stage}
                    ingestCopy={ingestStatus.copy}
                    hasSources={flowRows.length > 0}
                    copilotInset={0}
                    isRebuilding={relations.isRebuilding}
                    onRebuild={() => relations.rebuild()}
                  />
                }
                boardActivity={
                  ingestStatus.mapping ? (
                    <BoardActivityPill
                      ingestStage={ingestStatus.stage}
                      ingestCopy={ingestStatus.copy}
                    />
                  ) : buildingMindMap || relations.isRebuilding ? (
                    <MindMapLoadingPill
                      label={relations.isRebuilding ? 'Rebuilding mind map…' : 'Building mind map…'}
                    />
                  ) : null
                }
                dockContainer={dockSlot}
                headerContainer={headerSlot}
                inspectorContainer={inspectorSlot}
                insetRight={0}
              />
            }
            headerSlot={setHeaderSlot}
            dockSlot={setDockSlot}
            inspectorSlot={setInspectorSlot}
            studioMode={sidebar.studioMode}
            onToggleStudioCollapse={sidebar.toggleStudioCollapsed}
            onToggleStudioExpand={sidebar.toggleStudioExpanded}
            sourcesCollapsed={sidebar.sourcesCollapsed}
            onToggleSourcesCollapse={sidebar.toggleSourcesCollapsed}
            sourcesWidth={sidebar.sourcesWidth}
            onResizeSources={sidebar.setSourcesWidth}
            onExpandToSources={sidebar.expandToSources}
            selectedSourceId={selection.selectedSourceId}
            comparedIds={selection.comparedIds}
            onHoverSource={selection.setHoveredSourceId}
            onSelectSource={selection.selectSource}
            onToggleCompare={selection.toggleCompare}
            addSource={addSource}
            onOpenLibrary={isAuthenticated ? windows.openLibrary : undefined}
            onRetryPending={ingest.retry}
            onDismissPending={ingest.dismiss}
            sessionId={sessionId}
            onSourceRemoved={selection.onSourceRemoved}
            mobileTab={mobileTab}
            onMobileTabChange={setMobileTab}
          />
        )}
      </main>

      <WorkspaceHeader
        isAuthenticated={isAuthenticated}
        isAuthLoading={isAuthLoading}
        floating={windows.floating}
        tabs={tabs}
        sessionId={sessionId}
        browserOpen={browserOpen}
        answering={chat.status !== 'idle'}
        user={user}
        onOpenBrowser={openBrowser}
        onNewConversation={newConversation}
        onPickSearch={openSearchResult}
        onSelectTab={openSession}
        onCloseTab={closeTab}
        onLogout={logout}
      />

      <WorkspaceOverlays
        floating={windows.floating}
        sourcesWidth={sidebar.sourcesWidth}
        onResizeSources={sidebar.setSourcesWidth}
        libraryOpen={windows.libraryOpen}
        isAuthenticated={isAuthenticated}
        dockPending={dockPending}
        sessionSourceIds={sessionSourceIds}
        entityCountBySource={entityCountBySource}
        hoveredSourceId={selection.hoveredSourceId}
        selectedSourceId={selection.selectedSourceId}
        selectedEntity={selection.selectedEntity}
        focusSourceIds={selection.focusSourceIds}
        addSource={addSource}
        libraryAdd={libraryAdd}
        libraryIntro={intro(100)}
        onHoverSource={selection.setHoveredSourceId}
        onSelectSource={selection.selectSource}
        onClearEntity={() => selection.setSelectedEntity(null)}
        onAskAboutSource={(s) => {
          selection.selectSource(s.id);
          askCopilot(`Summarize the key findings in "${getSourceTitle(s)}".`);
        }}
        onRetryPending={ingest.retry}
        onDismissPending={ingest.dismiss}
        onCloseLibrary={windows.closeLibrary}
        onAddFromLibrary={addFromLibrary}
      />

      {addSource.element}
    </div>
  );
}

function BoardEmptyState({
  mapping,
  buildingMindMap,
  ingestStage,
  ingestCopy,
  hasSources,
  copilotInset,
  isRebuilding,
  onRebuild,
}: Readonly<{
  mapping: boolean;
  buildingMindMap: boolean;
  ingestStage: number;
  ingestCopy: string;
  hasSources: boolean;
  copilotInset: number;
  isRebuilding: boolean;
  onRebuild: () => void;
}>) {
  const isMindMapLoading = buildingMindMap || isRebuilding;

  if (!mapping && isMindMapLoading) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex w-full min-w-0 flex-col items-center gap-3"
        style={{ paddingRight: copilotInset }}
      >
        <div className="grid h-10 w-10 place-items-center rounded-full border border-[var(--ws-line)] glass">
          <Loader2 size={18} className="animate-spin text-[var(--ws-accent)]" aria-hidden />
        </div>
        <p className="max-w-[26ch] text-center text-[13px] leading-relaxed text-[var(--ws-ink-soft)]">
          {isRebuilding ? 'Rebuilding mind map…' : 'Building mind map…'}
        </p>
      </div>
    );
  }

  return (
    <div className="flex w-full min-w-0 flex-col items-center" style={{ paddingRight: copilotInset }}>
      {mapping ? (
        <PipelineStrip stages={INGEST_STAGES} active={ingestStage} titles size="md" className="w-full max-w-[360px]" />
      ) : (
        <MapSketch className="w-[78%] max-w-[260px]" />
      )}
      <p className={cn('max-w-[26ch] text-center text-[13px] leading-relaxed text-[var(--ws-ink-soft)]', mapping ? 'mt-5' : 'mt-3')}>
        {boardEmptyMessage(mapping, ingestCopy, hasSources)}
      </p>
      {!mapping && hasSources && (
        <button
          type="button"
          onClick={onRebuild}
          className="ui-press mt-3 h-8 rounded-full border border-[var(--ws-line)] glass px-3 text-[12.5px] font-medium hover:border-[var(--ws-line-strong)] cursor-pointer"
        >
          Rebuild map
        </button>
      )}
    </div>
  );
}

function MindMapLoadingPill({ label }: Readonly<{ label: string }>) {
  return (
    <div
      role="status"
      aria-live="polite"
      className="ui-in-up flex max-w-full min-w-0 items-center gap-2 rounded-full border border-[var(--ws-line)] glass py-1.5 pl-2.5 pr-3.5"
    >
      <Loader2 size={13} className="shrink-0 animate-spin text-[var(--ws-accent)]" aria-hidden />
      <span className="min-w-0 truncate text-[12px] text-[var(--ws-ink-soft)]">{label}</span>
    </div>
  );
}

function BoardActivityPill({
  ingestStage,
  ingestCopy,
}: Readonly<{
  ingestStage: number;
  ingestCopy: string;
}>) {
  return (
    <div className="ui-in-up flex max-w-full min-w-0 items-center gap-2.5 rounded-full border border-[var(--ws-line)] glass py-1.5 pl-2 pr-3.5">
      <PipelineStrip stages={INGEST_STAGES} active={ingestStage} className="w-[132px] shrink-0" />
      <span className="min-w-0 truncate text-[12px] text-[var(--ws-ink-soft)]">{ingestCopy}</span>
    </div>
  );
}

function WorkspaceHeader({
  isAuthenticated,
  isAuthLoading,
  floating,
  tabs,
  sessionId,
  browserOpen,
  answering,
  user,
  onOpenBrowser,
  onNewConversation,
  onPickSearch,
  onSelectTab,
  onCloseTab,
  onLogout,
}: Readonly<{
  isAuthenticated: boolean;
  isAuthLoading: boolean;
  floating: boolean;
  tabs: SessionTab[];
  sessionId: string | null;
  browserOpen: boolean;
  answering: boolean;
  user?: { name?: string; email?: string } | null;
  onOpenBrowser: () => void;
  onNewConversation: () => void;
  onPickSearch: (row: SearchRow) => void;
  onSelectTab: (tab: SessionTab) => void;
  onCloseTab: (id: string) => void;
  onLogout: () => void;
}>) {
  const showTabs = floating && isAuthenticated;
  return (
    // ── Top bar: pill bars, brand and search on the left, sessions browser + tabs in the middle, actions on the right ──
    <header className={FLOATING_HEADER_SPLIT}>
      <div
        className={cn(
          FLOATING_BAR,
          'ui-in-up',
          isAuthenticated && 'min-w-0 flex-1 sm:w-[340px] sm:flex-none sm:shrink-0 md:w-[332px] lg:w-[380px] xl:w-[420px]'
        )}
      >
        <button
          type="button"
          onClick={isAuthenticated ? onOpenBrowser : onNewConversation}
          aria-label={isAuthenticated ? 'Dusk, open sessions browser' : 'Dusk, start new research'}
          title={isAuthenticated ? 'Sessions browser' : 'New research (Ctrl/⌘ N)'}
          className="flex h-9 shrink-0 items-center gap-2 rounded-full px-1 cursor-pointer sm:px-2"
        >
          <Wordmark hideLabelOnMobile={isAuthenticated} />
        </button>
        {isAuthenticated && (
          <>
            <BarDivider />
            <UniversalSearch enabled={isAuthenticated} onPick={onPickSearch} />
          </>
        )}
      </div>
      {/* Phones have no room for a strip; there the sessions browser button and search switch sessions */}
      {showTabs && (
        <SessionTabs
          tabs={tabs}
          activeId={sessionId}
          browserOpen={browserOpen}
          busy={answering}
          onSelect={onSelectTab}
          onClose={onCloseTab}
          onNew={onNewConversation}
          onOpenBrowser={onOpenBrowser}
        />
      )}
      <div className={cn(FLOATING_BAR, 'ui-in-up')}>
        {/* On narrow screens without a tab strip, keep both Sessions Browser and New research pills here */}
        {!showTabs && isAuthenticated && (
          <IconButton
            label="Sessions browser"
            onClick={onOpenBrowser}
            className={cn(browserOpen && 'bg-[var(--ws-accent-wash)] text-[var(--ws-accent-ink)] ring-1 ring-inset ring-[var(--ws-accent)]/40')}
          >
            <LayoutGrid size={15} aria-hidden />
          </IconButton>
        )}
        {!showTabs && (
          <IconButton label="New research (Ctrl/⌘ N)" onClick={onNewConversation}>
            <Plus size={16} aria-hidden />
          </IconButton>
        )}
        {isAuthenticated && (
          <LogoutConfirmPopover user={user} onLogout={onLogout} side="bottom" align="end" sideOffset={10}>
            <button
              type="button"
              aria-label={isAuthLoading && !user ? 'Loading account' : 'Account'}
              aria-busy={isAuthLoading && !user ? true : undefined}
              className="ui-press grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[var(--ws-card-hover)] text-[13px] font-medium text-[var(--ws-ink)] ring-1 ring-[var(--ws-line)] hover:ring-[var(--ws-line-strong)] cursor-pointer"
            >
              {isAuthLoading && !user ? (
                <Loader2 size={14} className="animate-spin text-[var(--ws-accent)]" aria-hidden />
              ) : (
                user?.name?.charAt(0).toUpperCase() || 'U'
              )}
            </button>
          </LogoutConfirmPopover>
        )}
      </div>
    </header>
  );
}

function WorkspaceOverlays({
  floating,
  sourcesWidth,
  onResizeSources,
  libraryOpen,
  isAuthenticated,
  dockPending,
  sessionSourceIds,
  entityCountBySource,
  hoveredSourceId,
  selectedSourceId,
  selectedEntity,
  focusSourceIds,
  addSource,
  libraryAdd,
  libraryIntro,
  onHoverSource,
  onSelectSource,
  onClearEntity,
  onAskAboutSource,
  onRetryPending,
  onDismissPending,
  onCloseLibrary,
  onAddFromLibrary,
}: Readonly<{
  floating: boolean;
  sourcesWidth: number;
  onResizeSources: (width: number) => void;
  libraryOpen: boolean;
  isAuthenticated: boolean;
  dockPending: PendingSource[];
  sessionSourceIds: Set<string>;
  entityCountBySource: Map<string, number>;
  hoveredSourceId: string | null;
  selectedSourceId: string | null;
  selectedEntity: EntityFocus | null;
  focusSourceIds: Set<string> | null;
  addSource: AddSourceApi;
  libraryAdd: LibraryAddState;
  libraryIntro?: CSSProperties;
  onHoverSource: (id: string | null) => void;
  onSelectSource: (id: string | null) => void;
  onClearEntity: () => void;
  onAskAboutSource: (source: Source) => void;
  onRetryPending: (tempId: string) => void;
  onDismissPending: (tempId: string) => void;
  onCloseLibrary: () => void;
  onAddFromLibrary: (source: Source) => Promise<void>;
}>) {
  const roomy = useMediaQuery(DOCKED_QUERY);
  const maxSourcesWidth = roomy ? SOURCES_MAX_WIDTH : SOURCES_COMPACT_MAX_WIDTH;
  const libraryWidth = clampSourcesWidth(sourcesWidth, maxSourcesWidth);

  return (
    <>
      {/* On narrow screens the library opens as a sheet over a scrim; tapping the scrim folds it away */}
      {!floating && libraryOpen && (
        <div
          aria-hidden
          onClick={onCloseLibrary}
          className="absolute inset-0 z-20 bg-[var(--ws-scrim)] animate-[uiFadeIn_240ms_var(--ease-out-quart)]"
        />
      )}

      {/*
        ── Your sources library, opening over the sidebar when adding existing sources. The key starts it afresh once
        the window folds, so it always reopens with an empty search bar ──
      */}
      <FloatingWindow
        key={libraryOpen ? 'open' : 'folded'}
        id={windowDomId('sessions')}
        shown={libraryOpen}
        origin="origin-top-left"
        asSheet={!floating}
        className="absolute z-20"
        style={getLibraryWindowStyle(floating, libraryWidth, libraryIntro)}
        resizeHandle={
          floating ? (
            <SidebarResizeHandle
              width={libraryWidth}
              minWidth={SOURCES_MIN_WIDTH}
              maxWidth={maxSourcesWidth}
              defaultWidth={SOURCES_WIDTH}
              label="Resize library sidebar"
              className="-right-[7px]"
              onResize={onResizeSources}
            />
          ) : undefined
        }
      >
        {libraryOpen && (
          <SourcesDock
            isAuthenticated={isAuthenticated}
            onSignIn={openAuthDialog}
            pending={dockPending}
            sessionSourceIds={sessionSourceIds}
            entityCountBySource={entityCountBySource}
            hoveredSourceId={hoveredSourceId}
            selectedSourceId={selectedSourceId}
            onHoverSource={onHoverSource}
            onSelectSource={onSelectSource}
            focusEntity={selectedEntity}
            focusSourceIds={focusSourceIds}
            onClearEntity={onClearEntity}
            onAskAboutSource={onAskAboutSource}
            addSource={addSource}
            onRetryPending={onRetryPending}
            onDismissPending={onDismissPending}
            onMinimize={onCloseLibrary}
            onAddToSession={onAddFromLibrary}
            libraryAdd={libraryAdd}
          />
        )}
      </FloatingWindow>
    </>
  );
}

/** A window opened as a sheet on a phone: the whole screen below the top bar, within the usual margins. */
const SHEET_INSET: CSSProperties = { left: EDGE, right: EDGE, top: CONTENT_TOP, bottom: EDGE };

/**
 * The copilot, minimized: a pill in the bottom-right corner naming the session and whether an answer is on its way.
 * The pill itself brings the window back; expand and close sit beside it.
 */
export function CopilotPill({
  title,
  answering,
  onRestore,
  onExpand,
  onClose,
}: Readonly<{
  title: string;
  answering: boolean;
  onRestore: () => void;
  onExpand?: () => void;
  onClose: () => void;
}>) {
  return (
    <div className="ui-in-window origin-bottom-right pointer-events-auto absolute bottom-4 right-4 z-20 flex h-11 max-w-[calc(100%-32px)] items-center gap-0.5 rounded-full border border-[var(--ws-line)] glass px-1">
      <button
        id="copilot-pill"
        type="button"
        onClick={onRestore}
        aria-controls={windowDomId('copilot')}
        aria-expanded={false}
        title="Open Research Copilot (Ctrl/⌘ J)"
        className="ui-press flex h-9 min-w-0 items-center gap-2 rounded-full pl-2.5 pr-3 text-[13px] hover:bg-[var(--ws-card-hover)] cursor-pointer"
      >
        <span
          aria-hidden
          className={cn('h-2 w-2 shrink-0 rounded-full', answering ? 'animate-pulse bg-[var(--ws-accent)]' : 'bg-[var(--ws-line-strong)]')}
        />
        <span className="min-w-0 max-w-[220px] truncate font-medium text-[var(--ws-ink)]">{title}</span>
        <span className="shrink-0 text-[12px] text-[var(--ws-ink-faint)]">
          {answering ? 'Answering…' : 'Copilot'}
        </span>
      </button>
      {onExpand && (
        <IconButton label="Expand Research Copilot" onClick={onExpand} className="h-8 w-8">
          <Maximize2 size={14} aria-hidden />
        </IconButton>
      )}
      <IconButton label="Close Research Copilot" onClick={onClose} className="h-8 w-8">
        <X size={16} aria-hidden />
      </IconButton>
    </div>
  );
}

/**
 * A window floating over the workspace. Kept mounted while folded away unless its key says otherwise; showing it again
 * replays its opening motion, out of `origin` (the corner its launcher is in).
 */
function FloatingWindow({
  id,
  label,
  shown,
  origin,
  asSheet = false,
  className,
  style,
  resizeHandle,
  children,
}: Readonly<{
  id: string;
  label?: string;
  shown: boolean;
  origin: string;
  /** On narrow screens the window is a sheet: it rises on the drawer curve instead of opening out of `origin`. */
  asSheet?: boolean;
  className?: string;
  style?: CSSProperties;
  resizeHandle?: ReactNode;
  children: ReactNode;
}>) {
  const containerClass = cn('pointer-events-auto relative min-h-0', !shown && 'hidden', className);
  const content = (
    <>
      <div className={cn('h-full overflow-hidden rounded-3xl border border-[var(--ws-line)] glass', asSheet ? 'ui-in-sheet' : ['ui-in-window', origin])}>
        {children}
      </div>
      {resizeHandle}
    </>
  );
  if (label) {
    return (
      <section id={id} aria-label={label} className={containerClass} style={style}>
        {content}
      </section>
    );
  }
  return (
    <div id={id} className={containerClass} style={style}>
      {content}
    </div>
  );
}
