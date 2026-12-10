import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Archive,
  ArchiveRestore,
  ArrowUpRight,
  Check,
  ChevronDown,
  FileText,
  Globe,
  LayoutGrid,
  Link2,
  List,
  Loader2,
  MoreVertical,
  Network,
  Paperclip,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  sessionsApi,
  type Session,
  type SessionSortKey,
  type SessionStatusFilter,
} from '@/api/sessions';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import DeleteSessionPopover from '@/features/research/DeleteSessionPopover';
import { formatRelativeTime, formatSessionTitle, getSmartSessionFallbackSummary } from '@/lib/formatters';
import { staggerDelay } from '@/lib/motion';
import { cn } from '@/lib/utils';
import { KIND_ICON, type AddSourceApi } from './canvas/addSourceOptions';
import type { SessionTab } from './openTabs';
import { useSessionsList, type SessionsList } from './useSessionsList';
import { SCENES } from './workspaceScenes';

const VIEW_MODE_KEY = 'scout_ws_sessions_view';
const PAGE_SIZE = 20;

type StatusFilter = SessionStatusFilter;
type SortKey = SessionSortKey;
type ViewMode = 'grid' | 'list';

const SORT_LABELS: Record<SortKey, string> = {
  last_activity: 'Last active',
  newest: 'Newest',
  most_sources: 'Most sources',
  title: 'Title A–Z',
};

const FILTER_OPTIONS: ReadonlyArray<{ id: StatusFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'active', label: 'Active' },
  { id: 'archived', label: 'Archived' },
];

export interface SessionsBrowserProps {
  list: SessionsList;
  /** Currently open session id in the workspace (if any). */
  activeSessionId: string | null;
  /** Open session tabs, used to mark sessions that are already open. */
  openTabs: SessionTab[];
  /** Whether the active session is currently streaming an answer. */
  answering?: boolean;
  /** Opens an existing session in the 3-panel workspace. */
  onOpen: (session: { id: string; title: string }) => void;
  /** Opens a blank 3-panel workspace to start a new session. */
  onNew: () => void;
  /** Submits a quick-start prompt or URL from the centered pill bar. */
  onQuickStart: (text: string) => void;
  /** Drops files or links onto the browser to start a new session with them. */
  onDropSources?: (data: DataTransfer) => void;
  /** Add-source triggers for the quick-start composer icon pills. */
  addSource?: AddSourceApi;
  /** Called after a session is deleted. */
  onDeleted: (sessionId: string) => void;
}

function readViewMode(): ViewMode {
  try {
    return localStorage.getItem(VIEW_MODE_KEY) === 'list' ? 'list' : 'grid';
  } catch {
    return 'grid';
  }
}

function hashString(input: string): number {
  let hash = 0;
  for (let i = 0; i < input.length; i += 1) {
    hash = (hash * 31 + input.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

function pickSceneForSession(sessionId: string) {
  return SCENES[hashString(sessionId) % SCENES.length] ?? SCENES[0];
}

function formatShortDate(dateString?: string | null): string {
  if (!dateString) return '';
  try {
    const date = new Date(dateString);
    if (Number.isNaN(date.getTime())) return '';
    const diffMs = Date.now() - date.getTime();
    if (diffMs >= 0 && diffMs < 1000 * 60 * 60 * 24) {
      return formatRelativeTime(dateString);
    }
    return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(date);
  } catch {
    return '';
  }
}

function formatSourceCount(count?: number): string {
  const n = count ?? 0;
  return n === 1 ? '1 source' : `${n} sources`;
}

function SessionGlyph({ session, size = 15 }: Readonly<{ session: Session; size?: number }>) {
  if (session.status === 'archived') return <Archive size={size} aria-hidden />;
  if (session.source_policy === 'web_only') return <Globe size={size} aria-hidden />;
  if ((session.source_count ?? 0) >= 6) return <Network size={size} aria-hidden />;
  if ((session.source_count ?? 0) >= 1) return <FileText size={size} aria-hidden />;
  return <Sparkles size={size} aria-hidden />;
}

function carriesDropPayload(data: DataTransfer): boolean {
  return Array.from(data.types).some((t) => t === 'Files' || t === 'text/uri-list' || t === 'text/plain');
}

/**
 * Full-canvas Sessions Browser replacing the narrow sidebar History list.
 * Features a centered pill quick-start bar, an atmospheric Pinned/Featured shelf,
 * and a filterable pill-accented Recent sessions grid/list.
 */
export default function SessionsBrowser({
  list,
  activeSessionId,
  openTabs,
  answering = false,
  onOpen,
  onNew,
  onQuickStart,
  onDropSources,
  addSource,
  onDeleted,
}: Readonly<SessionsBrowserProps>) {
  const queryClient = useQueryClient();

  const [pendingPins, setPendingPins] = useState<Record<string, boolean>>({});
  const [showAllPinned, setShowAllPinned] = useState(false);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [sortBy, setSortBy] = useState<SortKey>('last_activity');
  const [viewMode, setViewMode] = useState<ViewMode>(readViewMode);
  const [quickPrompt, setQuickPrompt] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [renamingTarget, setRenamingTarget] = useState<{ section: 'shelf' | 'grid'; id: string } | null>(null);

  const isCustomQuery = statusFilter !== 'all' || sortBy !== 'last_activity';
  const filteredList = useSessionsList(isCustomQuery, { status: statusFilter, sort: sortBy });
  // Fetch pinned sessions in parallel with the main sessions list rather than waiting for list.isLoading
  const pinnedQuery = useQuery({
    queryKey: ['sessions', 'pinned'] as const,
    queryFn: () => sessionsApi.listSessions({ pinned: true, limit: 100 }),
  });
  const activeList = isCustomQuery ? filteredList : list;
  const {
    sessions: gridSessions,
    isLoading: isGridLoading,
    isError: isGridError,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
    refetch,
  } = activeList;

  const scrollRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    try {
      localStorage.setItem(VIEW_MODE_KEY, viewMode);
    } catch {
      // ignore storage failures
    }
  }, [viewMode]);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    const root = scrollRef.current;
    if (!sentinel || !root || !hasNextPage || isFetchingNextPage) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) fetchNextPage();
      },
      { root, rootMargin: '160px' }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);

  const updateMutation = useMutation({
    mutationFn: ({
      id,
      data,
    }: {
      id: string;
      data: { title?: string; status?: string; is_pinned?: boolean };
    }) => sessionsApi.updateSession(id, data),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['sessions'] });
    },
    onSettled: (_data, _error, variables) => {
      if (variables.data.is_pinned !== undefined) {
        setPendingPins((prev) => {
          if (!(variables.id in prev)) return prev;
          const next = { ...prev };
          delete next[variables.id];
          return next;
        });
      }
    },
  });

  const openTabIds = useMemo(() => new Set(openTabs.map((t) => t.id)), [openTabs]);

  // Combine server-fetched pinned sessions with loaded pages so newly pinned or older pinned sessions stay in sync
  const explicitPinned = useMemo(() => {
    const byId = new Map<string, Session>();
    for (const s of pinnedQuery.data ?? []) byId.set(s.id, s);
    for (const s of list.sessions) byId.set(s.id, s);
    for (const s of gridSessions) byId.set(s.id, s);
    return Array.from(byId.values()).filter((s) => pendingPins[s.id] ?? Boolean(s.is_pinned));
  }, [pinnedQuery.data, list.sessions, gridSessions, pendingPins]);

  const pinnedSet = useMemo(() => new Set(explicitPinned.map((s) => s.id)), [explicitPinned]);

  const togglePin = (id: string) => {
    const nextPinned = !pinnedSet.has(id);
    setPendingPins((prev) => ({ ...prev, [id]: nextPinned }));
    updateMutation.mutate({ id, data: { is_pinned: nextPinned } });
  };

  const handleRename = (id: string, nextTitle: string, currentTitle?: string | null) => {
    const trimmed = nextTitle.trim();
    setRenamingTarget(null);
    if (!trimmed || trimmed === (currentTitle ?? '').trim()) return;
    updateMutation.mutate({ id, data: { title: trimmed } });
  };

  const handleToggleArchive = (session: Session) => {
    const nextStatus = session.status === 'archived' ? 'active' : 'archived';
    updateMutation.mutate({ id: session.id, data: { status: nextStatus } });
  };

  const handleDeleted = (id: string) => {
    setPendingPins((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    onDeleted(id);
  };

  const hasExplicitPins = explicitPinned.length > 0;
  const shelfSessions = useMemo(() => {
    if (hasExplicitPins) return showAllPinned ? explicitPinned : explicitPinned.slice(0, 4);
    const activeOnes = list.sessions.filter((s) => s.status !== 'archived');
    return activeOnes.slice(0, 4);
  }, [explicitPinned, hasExplicitPins, list.sessions, showAllPinned]);

  const handleQuickStartSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = quickPrompt.trim();
    if (!trimmed) return;
    setQuickPrompt('');
    onQuickStart(trimmed);
  };

  const handleDragOver = (e: DragEvent<HTMLElement>) => {
    if (!onDropSources || !carriesDropPayload(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (!dragOver) setDragOver(true);
  };

  const handleDragLeave = (e: DragEvent<HTMLElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false);
  };

  const handleDrop = (e: DragEvent<HTMLElement>) => {
    if (!onDropSources) return;
    e.preventDefault();
    setDragOver(false);
    onDropSources(e.dataTransfer);
  };

  return (
    <section
      aria-label="Sessions browser"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={cn(
        'font-ui relative flex h-full w-full flex-col overflow-hidden text-[var(--ws-ink)]',
        dragOver && 'ring-2 ring-inset ring-[var(--ws-accent)]/60'
      )}
    >
      <div
        ref={scrollRef}
        className="sidebar-scroll h-full w-full overflow-y-auto px-3 pb-10 pt-[70px] sm:px-4 sm:pb-12 sm:pt-[82px]"
      >
        <div className="mx-auto flex w-full max-w-[1320px] flex-col gap-6 sm:gap-8">
          {/* ── Centered Pill Quick-Start Composer ── */}
          <form
            onSubmit={handleQuickStartSubmit}
            className="ui-in-up mx-auto flex w-full max-w-[740px] items-center gap-1 rounded-full border border-[var(--ws-line)] glass p-1 pl-2 shadow-[var(--ws-shadow-sm)] transition-[border-color,box-shadow] duration-200 focus-within:border-[var(--ws-accent)]/70 focus-within:shadow-[0_0_0_3px_var(--ws-accent-wash),var(--ws-shadow-sm)] sm:gap-1.5 sm:p-1.5 sm:pl-2.5"
          >
            {addSource && (
              <div className="flex shrink-0 items-center gap-0.5">
                <button
                  type="button"
                  onClick={() => addSource.openLink('web')}
                  disabled={addSource.disabled}
                  aria-label="Add web link"
                  title="Add web link"
                  className="ui-press grid h-9 w-9 place-items-center rounded-full text-[var(--ws-ink-soft)] transition-colors hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] disabled:opacity-50 cursor-pointer"
                >
                  <Link2 size={15} aria-hidden />
                </button>
                <button
                  type="button"
                  onClick={() => addSource.pickFile()}
                  disabled={addSource.disabled}
                  aria-label="Upload PDF or document"
                  title="Upload PDF or document"
                  className="ui-press grid h-9 w-9 place-items-center rounded-full text-[var(--ws-ink-soft)] transition-colors hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] disabled:opacity-50 cursor-pointer"
                >
                  <Paperclip size={15} aria-hidden />
                </button>
                <button
                  type="button"
                  onClick={() => addSource.openLink('youtube')}
                  disabled={addSource.disabled}
                  aria-label="Add YouTube video"
                  title="Add YouTube video"
                  className="ui-press hidden h-9 w-9 place-items-center rounded-full text-[var(--ws-ink-soft)] transition-colors hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] disabled:opacity-50 sm:grid cursor-pointer"
                >
                  <KIND_ICON.youtube size={15} aria-hidden />
                </button>
              </div>
            )}
            <input
              type="text"
              value={quickPrompt}
              onChange={(e) => setQuickPrompt(e.target.value)}
              placeholder="Ask a question, paste a URL, or drop a PDF to start a new session…"
              aria-label="Start a new research session"
              className="min-w-0 flex-1 bg-transparent px-1.5 text-base text-[var(--ws-ink)] outline-none placeholder:text-[var(--ws-ink-faint)] sm:px-2 sm:text-[14px]"
            />
            <button
              type="submit"
              disabled={!quickPrompt.trim()}
              aria-label="Start research"
              title="Start research"
              className="ui-press grid h-10 w-10 shrink-0 place-items-center rounded-full bg-[var(--ws-accent)] text-[var(--ws-on-accent)] shadow-sm transition-all hover:brightness-110 disabled:opacity-45 cursor-pointer"
            >
              <ArrowUpRight size={18} strokeWidth={2.25} aria-hidden />
            </button>
          </form>

          {/* ── Top Shelf: Pinned / Continue Researching ── */}
          {(hasExplicitPins || !list.isLoading) && shelfSessions.length > 0 && (
            <section aria-label={hasExplicitPins ? 'Pinned sessions' : 'Continue researching'} className="space-y-3.5">
              <div className="flex items-center justify-between gap-2 px-1">
                <h2 className="text-[18px] font-semibold tracking-[-0.02em] text-[var(--ws-ink)]">
                  {hasExplicitPins ? 'Pinned sessions' : 'Continue researching'}
                </h2>
                {hasExplicitPins && explicitPinned.length > 4 && (
                  <button
                    type="button"
                    onClick={() => setShowAllPinned((v) => !v)}
                    className="ui-press rounded-full px-3 py-1 text-[12.5px] font-medium text-[var(--ws-ink-soft)] transition-colors hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] cursor-pointer"
                  >
                    {showAllPinned ? 'Show less' : `View all (${explicitPinned.length})`}
                  </button>
                )}
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                {shelfSessions.map((session, idx) => (
                  <PinnedSessionCard
                    key={session.id}
                    session={session}
                    index={idx}
                    pinned={pinnedSet.has(session.id)}
                    isOpen={openTabIds.has(session.id)}
                    isAnswering={answering && session.id === activeSessionId}
                    renaming={renamingTarget?.section === 'shelf' && renamingTarget.id === session.id}
                    onOpen={() => onOpen({ id: session.id, title: session.title })}
                    onTogglePin={() => togglePin(session.id)}
                    onStartRename={() => setRenamingTarget({ section: 'shelf', id: session.id })}
                    onCommitRename={(t) => handleRename(session.id, t, session.title)}
                    onCancelRename={() => setRenamingTarget(null)}
                    onToggleArchive={() => handleToggleArchive(session)}
                    onDeleted={() => handleDeleted(session.id)}
                  />
                ))}
              </div>
            </section>
          )}

          {/* ── Main Section: Recent Sessions ── */}
          <section aria-label="Recent sessions" className="space-y-4">
            <div className="flex flex-col gap-3 px-1 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
              <div className="flex flex-wrap items-center justify-between gap-2.5 sm:justify-start sm:gap-3">
                <div className="flex items-center gap-2">
                  <h2 className="text-[18px] font-semibold tracking-[-0.02em] text-[var(--ws-ink)]">
                    Recent sessions
                  </h2>
                  {!isGridLoading && (
                    <span className="inline-flex h-6 min-w-6 items-center justify-center rounded-full border border-[var(--ws-line)] bg-[var(--ws-card)] px-2 text-[11.5px] font-medium tabular-nums text-[var(--ws-ink-soft)]">
                      {gridSessions.length}
                      {hasNextPage ? '+' : ''}
                    </span>
                  )}
                </div>

                {/* Status Filter Pills */}
                <div
                  role="group"
                  aria-label="Filter by status"
                  className="flex items-center gap-0.5 rounded-full border border-[var(--ws-line)] glass p-1"
                >
                  {FILTER_OPTIONS.map((opt) => {
                    const active = statusFilter === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setStatusFilter(opt.id)}
                        aria-pressed={active}
                        className={cn(
                          'ui-press rounded-full px-2.5 py-1 text-[12px] font-medium transition-colors cursor-pointer sm:px-3',
                          active
                            ? 'bg-[var(--ws-card-hover)] text-[var(--ws-ink)] ring-1 ring-inset ring-[var(--ws-line-strong)]'
                            : 'text-[var(--ws-ink-soft)] hover:text-[var(--ws-ink)]'
                        )}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 sm:justify-end">
                {/* Sort Pill Dropdown */}
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      aria-label="Sort sessions"
                      className="ui-press flex h-9 items-center gap-1.5 rounded-full border border-[var(--ws-line)] glass px-3.5 text-[12.5px] font-medium text-[var(--ws-ink-soft)] transition-colors hover:border-[var(--ws-line-strong)] hover:text-[var(--ws-ink)] cursor-pointer"
                    >
                      <span>{SORT_LABELS[sortBy]}</span>
                      <ChevronDown size={14} aria-hidden />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" sideOffset={6} className="font-ui min-w-[168px] rounded-2xl p-1.5">
                    {(Object.keys(SORT_LABELS) as SortKey[]).map((key) => (
                      <DropdownMenuItem
                        key={key}
                        onSelect={() => setSortBy(key)}
                        className="flex items-center justify-between rounded-full px-3 py-1.5 text-[12.5px]"
                      >
                        <span>{SORT_LABELS[key]}</span>
                        {sortBy === key && <Check size={13} className="text-[var(--ws-accent-ink)]" aria-hidden />}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>

                {/* Grid / List Pill Toggle */}
                <div
                  role="group"
                  aria-label="View layout"
                  className="flex items-center gap-0.5 rounded-full border border-[var(--ws-line)] glass p-1"
                >
                  <button
                    type="button"
                    onClick={() => setViewMode('grid')}
                    aria-label="Grid view"
                    aria-pressed={viewMode === 'grid'}
                    title="Grid view"
                    className={cn(
                      'ui-press grid h-7 w-7 place-items-center rounded-full transition-colors cursor-pointer',
                      viewMode === 'grid'
                        ? 'bg-[var(--ws-card-hover)] text-[var(--ws-ink)] ring-1 ring-inset ring-[var(--ws-line-strong)]'
                        : 'text-[var(--ws-ink-soft)] hover:text-[var(--ws-ink)]'
                    )}
                  >
                    <LayoutGrid size={14} aria-hidden />
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewMode('list')}
                    aria-label="List view"
                    aria-pressed={viewMode === 'list'}
                    title="List view"
                    className={cn(
                      'ui-press grid h-7 w-7 place-items-center rounded-full transition-colors cursor-pointer',
                      viewMode === 'list'
                        ? 'bg-[var(--ws-card-hover)] text-[var(--ws-ink)] ring-1 ring-inset ring-[var(--ws-line-strong)]'
                        : 'text-[var(--ws-ink-soft)] hover:text-[var(--ws-ink)]'
                    )}
                  >
                    <List size={14} aria-hidden />
                  </button>
                </div>

                {/* Primary Pill CTA */}
                <button
                  type="button"
                  onClick={onNew}
                  title="New session (Ctrl/⌘ N)"
                  className="ui-press flex h-9 items-center gap-1.5 rounded-full bg-[var(--ws-accent)] px-4 text-[13px] font-semibold text-[var(--ws-on-accent)] shadow-sm transition-all hover:brightness-110 cursor-pointer"
                >
                  <Plus size={15} strokeWidth={2.4} aria-hidden />
                  <span>New session</span>
                </button>
              </div>
            </div>

            <SessionsGridBody
              isLoading={isGridLoading}
              isError={isGridError}
              sessions={gridSessions}
              statusFilter={statusFilter}
              viewMode={viewMode}
              pinnedSet={pinnedSet}
              openTabIds={openTabIds}
              activeSessionId={activeSessionId}
              answering={answering}
              renamingId={renamingTarget?.section === 'grid' ? renamingTarget.id : null}
              onOpen={onOpen}
              onNew={onNew}
              onRetry={refetch}
              onResetFilter={() => setStatusFilter('all')}
              onTogglePin={togglePin}
              onStartRename={(id) => setRenamingTarget({ section: 'grid', id })}
              onCommitRename={handleRename}
              onCancelRename={() => setRenamingTarget(null)}
              onToggleArchive={handleToggleArchive}
              onDeleted={handleDeleted}
            />

            <div ref={sentinelRef} className="pointer-events-none h-2 w-full" />
            {isFetchingNextPage && (
              <div className="flex items-center justify-center gap-2 py-3 text-[12.5px] text-[var(--ws-ink-faint)]">
                <Loader2 size={14} className="animate-spin" />
                Loading older sessions…
              </div>
            )}
          </section>
        </div>
      </div>
    </section>
  );
}

function SessionsGridBody({
  isLoading,
  isError,
  sessions,
  statusFilter,
  viewMode,
  pinnedSet,
  openTabIds,
  activeSessionId,
  answering,
  renamingId,
  onOpen,
  onNew,
  onRetry,
  onResetFilter,
  onTogglePin,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onToggleArchive,
  onDeleted,
}: Readonly<{
  isLoading: boolean;
  isError: boolean;
  sessions: Session[];
  statusFilter: StatusFilter;
  viewMode: ViewMode;
  pinnedSet: ReadonlySet<string>;
  openTabIds: ReadonlySet<string>;
  activeSessionId: string | null;
  answering: boolean;
  renamingId: string | null;
  onOpen: (session: { id: string; title: string }) => void;
  onNew: () => void;
  onRetry: () => void;
  onResetFilter: () => void;
  onTogglePin: (id: string) => void;
  onStartRename: (id: string) => void;
  onCommitRename: (id: string, title: string, currentTitle?: string | null) => void;
  onCancelRename: () => void;
  onToggleArchive: (session: Session) => void;
  onDeleted: (id: string) => void;
}>) {
  if (isLoading) {
    return (
      <div
        aria-label="Loading sessions"
        className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
      >
        {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
          <div
            key={i}
            className="session-card flex h-[116px] animate-pulse flex-col justify-between rounded-[22px] px-4 py-3.5"
          >
            <div className="h-8 w-8 rounded-full bg-[var(--ws-card-hover)]" />
            <div className="h-4 w-3/4 rounded-full bg-[var(--ws-card-hover)]" />
            <div className="h-3 w-1/2 rounded-full bg-[var(--ws-card-hover)]/70" />
          </div>
        ))}
      </div>
    );
  }

  if (isError) {
    return (
      <div className="ui-in-up flex flex-col items-center justify-center rounded-[28px] border border-[var(--ws-line)] glass px-6 py-14 text-center">
        <p className="text-[15px] font-semibold">Sessions didn’t load</p>
        <p className="mt-1 text-[13px] text-[var(--ws-ink-soft)]">Check your connection and try again.</p>
        <button
          type="button"
          onClick={onRetry}
          className="ui-press mt-4 h-9 rounded-full border border-[var(--ws-line)] bg-[var(--ws-card)] px-4 text-[13px] font-medium hover:border-[var(--ws-line-strong)] hover:bg-[var(--ws-card-hover)] cursor-pointer"
        >
          Try again
        </button>
      </div>
    );
  }

  if (sessions.length === 0) {
    if (statusFilter !== 'all') {
      return (
        <div className="ui-in-up flex flex-col items-center justify-center rounded-[28px] border border-[var(--ws-line)] glass px-6 py-14 text-center">
          <p className="text-[15px] font-semibold">No {statusFilter} sessions</p>
          <button
            type="button"
            onClick={onResetFilter}
            className="ui-press mt-4 h-9 rounded-full border border-[var(--ws-line)] bg-[var(--ws-card)] px-4 text-[13px] font-medium hover:border-[var(--ws-line-strong)] hover:bg-[var(--ws-card-hover)] cursor-pointer"
          >
            Show all sessions
          </button>
        </div>
      );
    }
    return (
      <div className="ui-in-up flex flex-col items-center justify-center rounded-[28px] border border-[var(--ws-line)] glass px-6 py-16 text-center">
        <span className="grid h-12 w-12 place-items-center rounded-full bg-[var(--ws-accent-wash)] text-[var(--ws-accent-ink)] ring-1 ring-[var(--ws-accent)]/30">
          <Sparkles size={20} aria-hidden />
        </span>
        <p className="mt-4 text-[16px] font-semibold">Start your first research session</p>
        <p className="mt-1 max-w-[38ch] text-[13px] text-[var(--ws-ink-soft)]">
          Ask a question above, drop a PDF or link anywhere, or open a fresh workspace.
        </p>
        <button
          type="button"
          onClick={onNew}
          className="ui-press mt-5 flex h-9 items-center gap-1.5 rounded-full bg-[var(--ws-accent)] px-4 text-[13px] font-semibold text-[var(--ws-on-accent)] hover:brightness-110 cursor-pointer"
        >
          <Plus size={15} strokeWidth={2.4} aria-hidden />
          New session
        </button>
      </div>
    );
  }

  if (viewMode === 'list') {
    return (
      <ul className="flex flex-col gap-2">
        {sessions.map((session, idx) => (
          <SessionListRow
            key={session.id}
            session={session}
            index={idx}
            pinned={pinnedSet.has(session.id)}
            isOpen={openTabIds.has(session.id)}
            isAnswering={answering && session.id === activeSessionId}
            renaming={renamingId === session.id}
            onOpen={() => onOpen({ id: session.id, title: session.title })}
            onTogglePin={() => onTogglePin(session.id)}
            onStartRename={() => onStartRename(session.id)}
            onCommitRename={(t) => onCommitRename(session.id, t, session.title)}
            onCancelRename={onCancelRename}
            onToggleArchive={() => onToggleArchive(session)}
            onDeleted={() => onDeleted(session.id)}
          />
        ))}
      </ul>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
      {sessions.map((session, idx) => (
        <SessionGridCard
          key={session.id}
          session={session}
          index={idx}
          pinned={pinnedSet.has(session.id)}
          isOpen={openTabIds.has(session.id)}
          isAnswering={answering && session.id === activeSessionId}
          renaming={renamingId === session.id}
          onOpen={() => onOpen({ id: session.id, title: session.title })}
          onTogglePin={() => onTogglePin(session.id)}
          onStartRename={() => onStartRename(session.id)}
          onCommitRename={(t) => onCommitRename(session.id, t, session.title)}
          onCancelRename={onCancelRename}
          onToggleArchive={() => onToggleArchive(session)}
          onDeleted={() => onDeleted(session.id)}
        />
      ))}
    </div>
  );
}

interface CardSharedProps {
  session: Session;
  index: number;
  pinned: boolean;
  isOpen: boolean;
  isAnswering: boolean;
  renaming: boolean;
  onOpen: () => void;
  onTogglePin: () => void;
  onStartRename: () => void;
  onCommitRename: (title: string) => void;
  onCancelRename: () => void;
  onToggleArchive: () => void;
  onDeleted: () => void;
}

function PinnedSessionCard({
  session,
  index,
  pinned,
  isOpen,
  isAnswering,
  renaming,
  onOpen,
  onTogglePin,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onToggleArchive,
  onDeleted,
}: Readonly<CardSharedProps>) {
  const title = formatSessionTitle(session.title);
  const scene = pickSceneForSession(session.id);

  return (
    <article
      style={staggerDelay(index, 70)}
      onClick={() => {
        if (!renaming) onOpen();
      }}
      className={cn(
        'ui-in-up session-pinned-card group relative flex h-[156px] flex-col justify-between overflow-hidden rounded-[24px] bg-[var(--ws-solid)] p-4 text-left transition-[transform,border-color,box-shadow] duration-200 hover:-translate-y-0.5 sm:h-[176px] sm:rounded-[28px]',
        !renaming && 'cursor-pointer'
      )}
    >
      {/* Atmospheric twilight landscape backdrop + legible scrim */}
      <img
        src={scene.src}
        alt=""
        aria-hidden
        style={{ objectPosition: scene.position }}
        className="pointer-events-none absolute inset-0 h-full w-full object-cover brightness-[1.16] contrast-[1.04] saturate-[1.14] transition-[transform,filter] duration-500 ease-out group-hover:scale-105 group-hover:brightness-[1.24] group-hover:saturate-[1.2]"
      />
      <div
        aria-hidden
        className="session-pinned-scrim pointer-events-none absolute inset-0"
      />

      {/* Top Row: Status / Glyph Pill + Overflow Pill */}
      <div className="relative z-10 flex items-center justify-between gap-2">
        {isAnswering ? (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-white/25 bg-black/55 px-3 py-1 text-[11.5px] font-medium text-white backdrop-blur-md">
            <span className="h-2 w-2 animate-pulse rounded-full bg-[var(--ws-accent)]" aria-hidden />
            Answering…
          </span>
        ) : (
          <span className="grid h-9 w-9 place-items-center rounded-full border border-white/25 bg-black/45 text-white backdrop-blur-md">
            <SessionGlyph session={session} size={15} />
          </span>
        )}

        <SessionCardMenu
          session={session}
          pinned={pinned}
          onDarkBackdrop
          onTogglePin={onTogglePin}
          onStartRename={onStartRename}
          onToggleArchive={onToggleArchive}
          onDeleted={onDeleted}
        />
      </div>

      {/* Bottom Row: Title + Metadata */}
      <div className="relative z-10 min-w-0">
        {renaming ? (
          <InlineRenameInput
            initialValue={session.title}
            onDarkBackdrop
            onCommit={onCommitRename}
            onCancel={onCancelRename}
          />
        ) : (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpen();
            }}
            title={title}
            className="block w-full text-left outline-none focus-visible:rounded-md focus-visible:ring-2 focus-visible:ring-[var(--ws-accent)] cursor-pointer"
          >
            <h3 className="line-clamp-2 text-[15px] font-semibold leading-snug tracking-[-0.01em] text-white [text-shadow:0_1px_8px_rgba(0,0,0,0.7)]">
              {title}
            </h3>
          </button>
        )}

        <div className="mt-1.5 flex items-center gap-2 text-[12px] text-white/85 tabular-nums [text-shadow:0_1px_4px_rgba(0,0,0,0.7)]">
          <span>{formatShortDate(session.last_activity_at || session.created_at)}</span>
          <span aria-hidden>·</span>
          <span>{formatSourceCount(session.source_count)}</span>
          {isOpen && !isAnswering && (
            <span className="ml-auto inline-flex items-center gap-1 rounded-full border border-white/20 bg-black/50 px-2 py-0.5 text-[10.5px] font-medium text-white backdrop-blur-sm">
              <span className="h-1.5 w-1.5 rounded-full bg-[var(--ws-accent)]" aria-hidden />
              Open
            </span>
          )}
        </div>
      </div>
    </article>
  );
}

function SessionGridCard({
  session,
  index,
  pinned,
  isOpen,
  isAnswering,
  renaming,
  onOpen,
  onTogglePin,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onToggleArchive,
  onDeleted,
}: Readonly<CardSharedProps>) {
  const title = formatSessionTitle(session.title);

  return (
    <article
      style={staggerDelay(index % PAGE_SIZE, 55)}
      className={cn(
        'ui-in-up session-card group relative flex min-h-[116px] flex-col justify-between rounded-[22px] px-4 py-3.5 text-left transition-[transform,border-color,background,box-shadow] duration-200 hover:-translate-y-0.5',
        (isOpen || isAnswering) && 'session-card-active'
      )}
    >
      {/* Top Row: Pill Icon Badge + Menu */}
      <div className="relative z-10 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span
            className={cn(
              'grid h-8 w-8 place-items-center rounded-full border transition-colors',
              isAnswering || isOpen
                ? 'border-[var(--ws-accent)]/45 bg-[var(--ws-accent-wash)] text-[var(--ws-accent-ink)]'
                : 'session-card-icon'
            )}
          >
            <SessionGlyph session={session} size={14} />
          </span>
          {isAnswering && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--ws-accent)]/35 bg-[var(--ws-accent-wash)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--ws-accent-ink)]">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--ws-accent)]" aria-hidden />
              Answering…
            </span>
          )}
          {pinned && !isAnswering && (
            <span
              title="Pinned"
              className="grid h-6 w-6 place-items-center rounded-full bg-[var(--ws-card)] text-[var(--ws-accent-ink)] ring-1 ring-[var(--ws-line-strong)]"
            >
              <Pin size={11} aria-hidden />
            </span>
          )}
        </div>

        <SessionCardMenu
          session={session}
          pinned={pinned}
          onTogglePin={onTogglePin}
          onStartRename={onStartRename}
          onToggleArchive={onToggleArchive}
          onDeleted={onDeleted}
        />
      </div>

      {/* Body: Title */}
      <div className="mt-2.5 min-w-0">
        {renaming ? (
          <InlineRenameInput
            initialValue={session.title}
            onCommit={onCommitRename}
            onCancel={onCancelRename}
          />
        ) : (
          <button
            type="button"
            onClick={onOpen}
            title={title}
            className="block w-full text-left outline-none after:absolute after:inset-0 after:rounded-[22px] focus-visible:after:ring-2 focus-visible:after:ring-[var(--ws-accent)] cursor-pointer"
          >
            <h3 className="session-card-title line-clamp-1 text-[14.5px] font-semibold leading-snug tracking-[-0.01em]">
              {title}
            </h3>
          </button>
        )}
      </div>

      {/* Footer: Date · Source Count */}
      <div className="session-card-meta mt-2.5 flex items-center gap-2 text-[12px] tabular-nums">
        <span>{formatShortDate(session.last_activity_at || session.created_at)}</span>
        <span aria-hidden>·</span>
        <span>{formatSourceCount(session.source_count)}</span>
        {session.status === 'archived' && (
          <span className="ml-auto rounded-full border border-[var(--ws-line-strong)] bg-black/35 px-2 py-0.5 text-[10.5px] text-zinc-200">
            Archived
          </span>
        )}
        {isOpen && session.status !== 'archived' && !isAnswering && (
          <span className="ml-auto inline-flex items-center gap-1 rounded-full border border-[var(--ws-accent)]/45 bg-[var(--ws-accent-wash)] px-2 py-0.5 text-[10.5px] font-medium text-[#f4b69d] [text-shadow:0_1px_2px_rgba(0,0,0,0.7)]">
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--ws-accent)]" aria-hidden />
            Open
          </span>
        )}
      </div>
    </article>
  );
}

function SessionListRow({
  session,
  index,
  pinned,
  isOpen,
  isAnswering,
  renaming,
  onOpen,
  onTogglePin,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onToggleArchive,
  onDeleted,
}: Readonly<CardSharedProps>) {
  const title = formatSessionTitle(session.title);
  const summary = session.session_summary?.trim() || getSmartSessionFallbackSummary(session);

  return (
    <li
      style={staggerDelay(index % PAGE_SIZE, 35)}
      className={cn(
        'ui-in-up session-card group relative flex items-center gap-3 rounded-2xl px-3.5 py-2.5 transition-[border-color,background,box-shadow] duration-150 sm:rounded-full',
        (isOpen || isAnswering) && 'session-card-active'
      )}
    >
      <span
        className={cn(
          'grid h-9 w-9 shrink-0 place-items-center rounded-full border transition-colors',
          isAnswering || isOpen
            ? 'border-[var(--ws-accent)]/45 bg-[var(--ws-accent-wash)] text-[var(--ws-accent-ink)]'
            : 'session-card-icon'
        )}
      >
        <SessionGlyph session={session} size={15} />
      </span>

      <div className="min-w-0 flex-1">
        {renaming ? (
          <InlineRenameInput
            initialValue={session.title}
            onCommit={onCommitRename}
            onCancel={onCancelRename}
          />
        ) : (
          <button
            type="button"
            onClick={onOpen}
            title={title}
            className="flex w-full min-w-0 flex-col text-left outline-none after:absolute after:inset-0 after:rounded-full focus-visible:after:ring-2 focus-visible:after:ring-[var(--ws-accent)] cursor-pointer sm:flex-row sm:items-center sm:gap-3"
          >
            <span className="session-card-title truncate text-[13.5px] font-semibold">{title}</span>
            <span className="hidden min-w-0 flex-1 truncate text-[12.5px] text-zinc-300/85 [text-shadow:0_1px_3px_rgba(0,0,0,0.75)] md:inline">
              {summary}
            </span>
          </button>
        )}
      </div>

      <div className="session-card-meta relative z-10 flex shrink-0 items-center gap-2.5 text-[12px] tabular-nums">
        {isAnswering && (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--ws-accent-wash)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--ws-accent-ink)]">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--ws-accent)]" aria-hidden />
            Answering…
          </span>
        )}
        <span className="hidden sm:inline">{formatSourceCount(session.source_count)}</span>
        <span className="hidden sm:inline" aria-hidden>·</span>
        <span>{formatShortDate(session.last_activity_at || session.created_at)}</span>
        <SessionCardMenu
          session={session}
          pinned={pinned}
          onTogglePin={onTogglePin}
          onStartRename={onStartRename}
          onToggleArchive={onToggleArchive}
          onDeleted={onDeleted}
        />
      </div>
    </li>
  );
}

function InlineRenameInput({
  initialValue,
  onDarkBackdrop = false,
  onCommit,
  onCancel,
}: Readonly<{
  initialValue: string;
  onDarkBackdrop?: boolean;
  onCommit: (nextTitle: string) => void;
  onCancel: () => void;
}>) {
  const [value, setValue] = useState(initialValue);

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      onCommit(value);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onCancel();
    }
  };

  return (
    <div
      className="relative z-20 flex items-center gap-1"
      onClick={(e) => e.stopPropagation()}
    >
      <input
        type="text"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={onKeyDown}
        onBlur={() => onCommit(value)}
        autoFocus
        aria-label="Rename session"
        className={cn(
          'h-8 min-w-0 flex-1 rounded-full border px-3 text-[13px] font-medium outline-none focus:border-[var(--ws-accent)] focus:ring-2 focus:ring-[var(--ws-accent-wash)]',
          onDarkBackdrop
            ? 'border-white/25 bg-black/65 text-white placeholder:text-white/50'
            : 'border-[var(--ws-line-strong)] bg-[var(--ws-canvas)] text-[var(--ws-ink)]'
        )}
      />
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={onCancel}
        aria-label="Cancel rename"
        className="ui-press grid h-7 w-7 shrink-0 place-items-center rounded-full text-[var(--ws-ink-soft)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] cursor-pointer"
      >
        <X size={13} aria-hidden />
      </button>
    </div>
  );
}

function SessionCardMenu({
  session,
  pinned,
  onDarkBackdrop = false,
  onTogglePin,
  onStartRename,
  onToggleArchive,
  onDeleted,
}: Readonly<{
  session: Session;
  pinned: boolean;
  onDarkBackdrop?: boolean;
  onTogglePin: () => void;
  onStartRename: () => void;
  onToggleArchive: () => void;
  onDeleted: () => void;
}>) {
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const pendingDeleteRef = useRef(false);
  const pendingRenameRef = useRef(false);
  const title = formatSessionTitle(session.title);

  return (
    <DeleteSessionPopover
      session={session}
      open={confirmDeleteOpen}
      onOpenChange={setConfirmDeleteOpen}
      asAnchor
      side="bottom"
      align="end"
      sideOffset={6}
      onSuccess={onDeleted}
    >
      <div onClick={(e) => e.stopPropagation()}>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              onClick={(e) => e.stopPropagation()}
              aria-label={`Session options for ${title}`}
              title="More options"
              className={cn(
                'ui-press relative z-20 grid h-8 w-8 shrink-0 place-items-center rounded-full transition-colors cursor-pointer',
                onDarkBackdrop
                  ? 'text-white/85 hover:bg-black/55 hover:text-white'
                  : 'text-zinc-300/85 hover:bg-white/10 hover:text-white'
              )}
            >
              <MoreVertical size={15} aria-hidden />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            sideOffset={6}
            onClick={(e) => e.stopPropagation()}
            onCloseAutoFocus={(e) => {
              if (pendingDeleteRef.current) {
                e.preventDefault();
                pendingDeleteRef.current = false;
                setConfirmDeleteOpen(true);
              } else if (pendingRenameRef.current) {
                e.preventDefault();
                pendingRenameRef.current = false;
                onStartRename();
              }
            }}
            className="font-ui min-w-[172px] rounded-2xl p-1.5"
          >
            <DropdownMenuItem onSelect={onTogglePin} className="gap-2 rounded-full px-3 py-1.5 text-[12.5px]">
              {pinned ? <PinOff size={14} aria-hidden /> : <Pin size={14} aria-hidden />}
              {pinned ? 'Unpin session' : 'Pin session'}
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => {
                pendingRenameRef.current = true;
              }}
              className="gap-2 rounded-full px-3 py-1.5 text-[12.5px]"
            >
              <Pencil size={14} aria-hidden />
              Rename
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onToggleArchive} className="gap-2 rounded-full px-3 py-1.5 text-[12.5px]">
              {session.status === 'archived' ? <ArchiveRestore size={14} aria-hidden /> : <Archive size={14} aria-hidden />}
              {session.status === 'archived' ? 'Restore session' : 'Archive'}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={() => {
                pendingDeleteRef.current = true;
              }}
              className="gap-2 rounded-full px-3 py-1.5 text-[12.5px] text-[var(--ws-danger)] focus:text-[var(--ws-danger)]"
            >
              <Trash2 size={14} aria-hidden />
              Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </DeleteSessionPopover>
  );
}
