import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  ChevronDown,
  ExternalLink,
  Link2,
  Loader2,
  MessageSquare,
  Minus,
  MoreVertical,
  Plus,
  RotateCw,
  Search,
  Trash2,
  TriangleAlert,
  X,
} from 'lucide-react';
import { sourcesApi, type Source } from '@/api/sources';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import {
  KIND_META,
  SOURCE_KINDS,
  getSourceKind,
  getSourceError,
  getSourceState,
  getSourceSubtitle,
  getSourceTitle,
  getSourceUrl,
  kindColor,
  type SourceKind,
} from '../sourceMeta';
import { INGEST_PHASE_COPY, useSourceCounts, useSourcesLibrary, withoutSource, type PendingSource } from '../useWorkspaceData';
import { ADD_SOURCE_OPTIONS, KIND_ICON, runAddSourceOption, type AddSourceApi } from './addSourceOptions';

export interface EntityFocus {
  id: string;
  name: string;
  type: string;
}

export type LibraryAddState =
  | { status: 'idle' }
  | { status: 'adding'; sourceId: string }
  | { status: 'error'; sourceId: string; message: string };

const IDLE_LIBRARY_ADD: LibraryAddState = { status: 'idle' };

interface SourcesDockProps {
  isAuthenticated: boolean;
  onSignIn: () => void;
  pending: PendingSource[];
  sessionSourceIds: Set<string>;
  entityCountBySource: Map<string, number>;
  hoveredSourceId: string | null;
  selectedSourceId: string | null;
  onHoverSource: (id: string | null) => void;
  onSelectSource: (id: string | null) => void;
  focusEntity: EntityFocus | null;
  focusSourceIds: Set<string> | null;
  onClearEntity: () => void;
  onAskAboutSource: (source: Source) => void;
  addSource: AddSourceApi;
  onRetryPending: (tempId: string) => void;
  onDismissPending: (tempId: string) => void;
  /** Folds the floating window back into its launcher. */
  onMinimize?: () => void;
  /** Replaces the "Your library" heading. */
  title?: ReactNode;
  /**
   * Adds a library source to the open session (starting one if there's none). Without it, sources can't be added from
   * here. `libraryAdd` tracks whether a source is currently being added or failed to add.
   */
  onAddToSession?: (source: Source) => void;
  libraryAdd?: LibraryAddState;
}

/** The library's search box, so whatever opens the library can put the cursor in it. */
export const LIBRARY_SEARCH_ID = 'library-search';

type KindFilter = 'all' | SourceKind;

// Searching waits for a pause in typing, so each keystroke isn't a request
const SEARCH_DEBOUNCE_MS = 250;
// The most ids the list endpoint takes, for a concept mentioned by very many sources
const MAX_FOCUS_IDS = 200;

function useInfiniteScrollSentinel(
  sentinelRef: RefObject<HTMLDivElement>,
  hasNextPage: boolean,
  isFetchingNextPage: boolean,
  fetchNextPage: () => void | Promise<unknown>
) {
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !hasNextPage || isFetchingNextPage) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) void fetchNextPage();
      },
      { rootMargin: '120px' }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [sentinelRef, hasNextPage, isFetchingNextPage, fetchNextPage]);
}

function useLibraryData(
  isAuthenticated: boolean,
  query: string,
  kindFilter: KindFilter,
  focusSourceIds: Set<string> | null
) {
  const [search, setSearch] = useState('');
  useEffect(() => {
    const id = setTimeout(() => setSearch(query.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(id);
  }, [query]);

  // Search, kind and concept focus are applied by the server, so only the page being looked at is ever fetched
  const focusIds = useMemo(() => (focusSourceIds ? [...focusSourceIds].slice(0, MAX_FOCUS_IDS) : undefined), [focusSourceIds]);
  const library = useSourcesLibrary(isAuthenticated, {
    query: search,
    kind: kindFilter === 'all' ? undefined : kindFilter,
    ids: focusIds,
  });
  const counts = useSourceCounts(isAuthenticated);
  const filtered = Boolean(search || kindFilter !== 'all' || focusSourceIds);
  return { library, counts, filtered };
}

function useDeleteSourceMutation(
  selectedSourceId: string | null,
  onSelectSource: (id: string | null) => void,
  onSettled: () => void
) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: (id: string) => sourcesApi.deleteSource(id),
    onSuccess: (_data, id) => {
      if (selectedSourceId === id) onSelectSource(null);
      // Gone from every loaded page at once; the refetches below then confirm it
      queryClient.setQueriesData({ queryKey: ['sources', 'list'] }, (old: unknown) => withoutSource(old, id));
      void queryClient.invalidateQueries({ queryKey: ['sources'] });
      void queryClient.invalidateQueries({ queryKey: ['knowledge-graph'] });
      void queryClient.invalidateQueries({ queryKey: ['session-sources'] });
    },
    onSettled,
  });
  const deletingId = mutation.isPending ? mutation.variables : null;
  return { deleteSource: mutation.mutate, deletingId };
}

function useScrollSelectedCard(cardRefs: RefObject<Map<string, HTMLDivElement>>, selectedSourceId: string | null) {
  useEffect(() => {
    if (!selectedSourceId) return;
    cardRefs.current?.get(selectedSourceId)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [cardRefs, selectedSourceId]);
}

function updateCardRef(map: Map<string, HTMLDivElement>, id: string, el: HTMLDivElement | null) {
  if (el) map.set(id, el);
  else map.delete(id);
}

function nextSelectedSourceId(selectedSourceId: string | null, id: string): string | null {
  return selectedSourceId === id ? null : id;
}

function PendingSourcesList({
  pending,
  focusEntity,
  onRetryPending,
  onDismissPending,
}: Readonly<{
  pending: PendingSource[];
  focusEntity: EntityFocus | null;
  onRetryPending: (tempId: string) => void;
  onDismissPending: (tempId: string) => void;
}>) {
  if (pending.length === 0 || focusEntity) return null;
  return (
    <>
      {pending.map((p) => (
        <PendingCard
          key={p.tempId}
          item={p}
          color={kindColor(p.kind)}
          onRetry={() => onRetryPending(p.tempId)}
          onDismiss={() => onDismissPending(p.tempId)}
        />
      ))}
    </>
  );
}

export default function SourcesDock({
  isAuthenticated,
  onSignIn,
  pending,
  sessionSourceIds,
  entityCountBySource,
  hoveredSourceId,
  selectedSourceId,
  onHoverSource,
  onSelectSource,
  focusEntity,
  focusSourceIds,
  onClearEntity,
  onAskAboutSource,
  addSource,
  onRetryPending,
  onDismissPending,
  onMinimize,
  title,
  onAddToSession,
  libraryAdd = IDLE_LIBRARY_ADD,
}: Readonly<SourcesDockProps>) {
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [query, setQuery] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const cardRefs = useRef(new Map<string, HTMLDivElement>());
  const sentinelRef = useRef<HTMLDivElement>(null);

  const { library, counts, filtered } = useLibraryData(isAuthenticated, query, kindFilter, focusSourceIds);
  const { sources: visible, isLoading, isError, hasNextPage, isFetchingNextPage, fetchNextPage } = library;
  const { deleteSource, deletingId } = useDeleteSourceMutation(selectedSourceId, onSelectSource, () => setConfirmDeleteId(null));

  // The next page loads as the end of the list scrolls into view
  useInfiniteScrollSentinel(sentinelRef, hasNextPage, isFetchingNextPage, fetchNextPage);

  // Keep the selected card visible when the selection comes from the graph.
  useScrollSelectedCard(cardRefs, selectedSourceId);

  const clearFilters = () => {
    setQuery('');
    setKindFilter('all');
    onClearEntity();
  };

  return (
    <section
      aria-label="Sources"
      className={cn('font-ui flex h-full min-h-0 flex-col text-[var(--ws-ink)]')}
    >
      <SourcesDockHeader
        title={title}
        counts={counts}
        addSource={addSource}
        onMinimize={onMinimize}
        query={query}
        onQueryChange={setQuery}
        kindFilter={kindFilter}
        onKindFilterChange={setKindFilter}
        focusEntity={focusEntity}
        focusSourceCount={focusSourceIds?.size ?? 0}
        onClearEntity={onClearEntity}
      />

      {/* List */}
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3 sidebar-scroll" onMouseLeave={() => onHoverSource(null)}>
        <div className="flex flex-col gap-2">
          <PendingSourcesList
            pending={pending}
            focusEntity={focusEntity}
            onRetryPending={onRetryPending}
            onDismissPending={onDismissPending}
          />

          <SourcesListBody
            isAuthenticated={isAuthenticated}
            isLoading={isLoading}
            isError={isError}
            filtered={filtered}
            pendingCount={pending.length}
            visible={visible}
            onSignIn={onSignIn}
            onRetryLoad={library.refetch}
            onAddWebLink={() => addSource.openLink('web')}
            onClearFilters={clearFilters}
            sessionSourceIds={sessionSourceIds}
            entityCountBySource={entityCountBySource}
            selectedSourceId={selectedSourceId}
            hoveredSourceId={hoveredSourceId}
            confirmDeleteId={confirmDeleteId}
            deletingId={deletingId}
            registerCardRef={(id, el) => updateCardRef(cardRefs.current, id, el)}
            onHoverSource={onHoverSource}
            onToggleSelect={(id) => onSelectSource(nextSelectedSourceId(selectedSourceId, id))}
            onAskAboutSource={onAskAboutSource}
            onAddToSession={onAddToSession}
            libraryAdd={libraryAdd}
            onRequestDelete={setConfirmDeleteId}
            onCancelDelete={() => setConfirmDeleteId(null)}
            onConfirmDelete={deleteSource}
          />
        </div>
        <div ref={sentinelRef} className="pointer-events-none h-px w-full" aria-hidden />
        {isFetchingNextPage && (
          <output className="flex items-center justify-center gap-1.5 py-2 text-[12px] text-[var(--ws-ink-faint)]">
            <Loader2 size={12} className="animate-spin" aria-hidden />
            Loading older sources
          </output>
        )}
      </div>

    </section>
  );
}

interface SourcesDockHeaderProps {
  title?: ReactNode;
  counts: ReturnType<typeof useSourceCounts>;
  addSource: AddSourceApi;
  onMinimize?: () => void;
  query: string;
  onQueryChange: (value: string) => void;
  kindFilter: KindFilter;
  onKindFilterChange: (filter: KindFilter) => void;
  focusEntity: EntityFocus | null;
  focusSourceCount: number;
  onClearEntity: () => void;
}

function SourcesDockHeader({
  title,
  counts,
  addSource,
  onMinimize,
  query,
  onQueryChange,
  kindFilter,
  onKindFilterChange,
  focusEntity,
  focusSourceCount,
  onClearEntity,
}: Readonly<SourcesDockHeaderProps>) {
  const total = counts?.total;
  const focusLabel = focusSourceCount === 1 ? 'source' : 'sources';
  return (
    <div className="shrink-0 space-y-2.5 px-3.5 pb-3 pt-3.5">
      <div className="flex items-center justify-between gap-2 pl-0.5">
        {title ?? (
          <h2 className="text-[15px] font-semibold tracking-tight">
            Your library
            {total !== undefined && <span className="ml-2 font-normal text-[var(--ws-ink-faint)] tabular-nums">{total}</span>}
          </h2>
        )}
        <div className="flex items-center gap-1">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className={cn(
                  'ui-press group flex h-8 items-center gap-1 rounded-lg px-2.5 text-[12.5px] font-semibold cursor-pointer',
                  addSource.disabled
                    ? 'border border-[var(--ws-danger)]/50 bg-[var(--ws-danger)]/10 text-[var(--ws-danger)]'
                    : 'glass-accent bg-[var(--ws-accent)] text-[var(--ws-on-accent)] hover:brightness-110'
                )}
              >
                <Plus size={14} strokeWidth={2.4} />
                {addSource.disabled ? `Wait ${addSource.cooldownSec}s` : 'Add'}
                <ChevronDown size={13} className="opacity-80 transition-transform group-data-[state=open]:rotate-180" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="font-ui min-w-[220px]">
              {ADD_SOURCE_OPTIONS.map((opt) => {
                const Icon = KIND_ICON[opt.kind];
                return (
                  <DropdownMenuItem key={opt.action} onSelect={() => runAddSourceOption(addSource, opt.action)} className="gap-2.5 py-2 text-[13px]">
                    <Icon size={15} style={{ color: kindColor(opt.kind) }} />
                    {opt.label}
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
          {onMinimize && (
            <button
              type="button"
              onClick={onMinimize}
              aria-label="Minimize your library"
              title="Minimize"
              className="ui-press grid h-8 w-8 place-items-center rounded-full text-[var(--ws-ink-soft)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] cursor-pointer"
            >
              <Minus size={16} />
            </button>
          )}
        </div>
      </div>

      <div className="relative">
        <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--ws-ink-faint)]" />
        <input
          id={LIBRARY_SEARCH_ID}
          type="search"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder="Search sources"
          aria-label="Search sources"
          className="h-9 w-full rounded-lg border border-[var(--ws-line)] bg-[var(--ws-canvas)] pl-8 pr-3 text-base sm:text-[13px] text-[var(--ws-ink)] placeholder:text-[var(--ws-ink-faint)] outline-none focus:border-[var(--ws-accent)] focus:ring-2 focus:ring-[var(--ws-accent-wash)]"
        />
      </div>

      <SourcesKindFilters counts={counts} kindFilter={kindFilter} onKindFilterChange={onKindFilterChange} />

      {focusEntity && (
        <div className="flex items-start gap-2 rounded-4xl border border-[var(--ws-accent)]/40 bg-[var(--ws-accent-wash)] px-3 py-2 text-[12.5px] leading-snug">
          <span className="mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--ws-accent)]" />
          <p className="min-w-0 flex-1 text-[var(--ws-ink-soft)]">
            Showing {focusSourceCount} {focusLabel} that mention{' '}
            <span className="font-semibold text-[var(--ws-ink)]">{focusEntity.name}</span>
          </p>
          <button
            type="button"
            onClick={onClearEntity}
            aria-label="Show all sources"
            className="-mr-1 grid h-5 w-5 place-items-center rounded-full text-[var(--ws-ink-soft)] hover:text-[var(--ws-ink)] cursor-pointer"
          >
            <X size={13} />
          </button>
        </div>
      )}
    </div>
  );
}

function SourcesKindFilters({
  counts,
  kindFilter,
  onKindFilterChange,
}: Readonly<{
  counts: ReturnType<typeof useSourceCounts>;
  kindFilter: KindFilter;
  onKindFilterChange: (filter: KindFilter) => void;
}>) {
  if (!counts || counts.total <= 0) return null;
  const visibleKinds = SOURCE_KINDS.filter((k) => counts.by_kind[k] > 0 || kindFilter === k);
  return (
    <div role="tablist" aria-label="Filter by type" className="flex gap-1.5 overflow-x-auto no-scrollbar">
      <FilterChip active={kindFilter === 'all'} onClick={() => onKindFilterChange('all')} label="All" count={counts.total} />
      {visibleKinds.map((k) => (
        <FilterChip
          key={k}
          active={kindFilter === k}
          onClick={() => onKindFilterChange(kindFilter === k ? 'all' : k)}
          label={KIND_META[k].label}
          count={counts.by_kind[k] ?? 0}
        />
      ))}
    </div>
  );
}

interface SourcesCardListProps {
  visible: Source[];
  sessionSourceIds: Set<string>;
  entityCountBySource: Map<string, number>;
  selectedSourceId: string | null;
  hoveredSourceId: string | null;
  confirmDeleteId: string | null;
  deletingId: string | null;
  registerCardRef: (id: string, el: HTMLDivElement | null) => void;
  onHoverSource: (id: string | null) => void;
  onToggleSelect: (id: string) => void;
  onAskAboutSource: (source: Source) => void;
  onAddToSession?: (source: Source) => void;
  libraryAdd: LibraryAddState;
  onRequestDelete: (id: string) => void;
  onCancelDelete: () => void;
  onConfirmDelete: (id: string) => void;
}

function SourcesCardList({
  visible,
  sessionSourceIds,
  entityCountBySource,
  selectedSourceId,
  hoveredSourceId,
  confirmDeleteId,
  deletingId,
  registerCardRef,
  onHoverSource,
  onToggleSelect,
  onAskAboutSource,
  onAddToSession,
  libraryAdd,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
}: Readonly<SourcesCardListProps>) {
  return (
    <>
      {visible.map((source) => (
        <SourceCard
          key={source.id}
          source={source}
          inSession={sessionSourceIds.has(source.id)}
          entityCount={entityCountBySource.get(source.id) ?? 0}
          isSelected={selectedSourceId === source.id}
          isHovered={hoveredSourceId === source.id}
          confirmingDelete={confirmDeleteId === source.id}
          isDeleting={deletingId === source.id}
          registerRef={(el) => registerCardRef(source.id, el)}
          onHover={onHoverSource}
          onSelect={() => onToggleSelect(source.id)}
          onAsk={() => onAskAboutSource(source)}
          onAdd={onAddToSession ? () => onAddToSession(source) : undefined}
          isAdding={libraryAdd.status === 'adding' && libraryAdd.sourceId === source.id}
          addError={libraryAdd.status === 'error' && libraryAdd.sourceId === source.id ? libraryAdd.message : null}
          onRequestDelete={() => onRequestDelete(source.id)}
          onCancelDelete={onCancelDelete}
          onConfirmDelete={() => onConfirmDelete(source.id)}
        />
      ))}
    </>
  );
}

interface SourcesListBodyProps extends SourcesCardListProps {
  isAuthenticated: boolean;
  isLoading: boolean;
  isError: boolean;
  filtered: boolean;
  pendingCount: number;
  onSignIn: () => void;
  onRetryLoad: () => void;
  onAddWebLink: () => void;
  onClearFilters: () => void;
}

function SourcesListBody({
  isAuthenticated,
  isLoading,
  isError,
  filtered,
  pendingCount,
  visible,
  onSignIn,
  onRetryLoad,
  onAddWebLink,
  onClearFilters,
  ...cardListProps
}: Readonly<SourcesListBodyProps>) {
  if (!isAuthenticated) {
    return <EmptyState title="Sign in to build a library" action={{ label: 'Log in', onClick: onSignIn }} />;
  }
  if (isLoading) {
    return (
      <>
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-[76px] animate-pulse rounded-4xl border border-[var(--ws-line)] bg-[var(--ws-card)]" />
        ))}
      </>
    );
  }
  if (isError) {
    return <EmptyState title="Sources didn't load" action={{ label: 'Try again', onClick: onRetryLoad }} />;
  }
  if (!filtered && visible.length === 0 && pendingCount === 0) {
    return <EmptyState title="No sources yet" action={{ label: 'Add a web page', onClick: onAddWebLink }} />;
  }
  if (visible.length === 0) {
    return <EmptyState title="No sources match" action={{ label: 'Clear filters', onClick: onClearFilters }} />;
  }
  return <SourcesCardList visible={visible} {...cardListProps} />;
}

function FilterChip({
  active,
  onClick,
  label,
  count,
  color,
}: Readonly<{
  active: boolean;
  onClick: () => void;
  label: string;
  count: number;
  color?: string;
}>) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn(
        'ui-press flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-[12.5px] font-medium cursor-pointer',
        active
          ? 'border-[var(--ws-accent)]/60 bg-[var(--ws-accent-wash)] text-[var(--ws-accent-ink)]'
          : 'border-[var(--ws-line)] text-[var(--ws-ink-soft)] hover:border-[var(--ws-line-strong)] hover:text-[var(--ws-ink)]'
      )}
    >
      {color && <span className="h-2 w-2 rounded-full" style={{ backgroundColor: color }} />}
      {label}
      <span className="tabular-nums opacity-70">{count}</span>
    </button>
  );
}

/** A source's state when it isn't the normal one; an indexed source shows nothing. */
function StatusBadge({ state }: Readonly<{ state: ReturnType<typeof getSourceState> }>) {
  if (state === 'indexed') return null;
  if (state === 'ingesting') {
    return (
      <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-[var(--ws-ingest)]">
        <Loader2 size={12} className="animate-spin" />
        Reading
      </span>
    );
  }
  if (state === 'stale') {
    return <span className="text-[11.5px] font-medium text-[var(--ws-ink-faint)]">Needs re-index</span>;
  }
  return (
    <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-red-400">
      <TriangleAlert size={12} />
      Ingestion failed
    </span>
  );
}

function KindTile({ kind, color, size = 44 }: Readonly<{ kind: SourceKind; color: string; size?: number }>) {
  const Icon = KIND_ICON[kind];
  return (
    <div
      className="grid shrink-0 place-items-center rounded-lg"
      style={{ width: size, height: size, backgroundColor: `${color}1f`, color }}
    >
      <Icon size={Math.round(size * 0.45)} />
    </div>
  );
}

function IngestBar() {
  return (
    <div className="mt-2.5 h-1 w-full overflow-hidden rounded-full bg-[var(--ws-line)]">
      <div className="ws-ingest-bar h-full w-2/5 rounded-full bg-[var(--ws-ingest)]" />
    </div>
  );
}

interface SourceCardProps {
  source: Source;
  inSession: boolean;
  entityCount: number;
  isSelected: boolean;
  isHovered: boolean;
  confirmingDelete: boolean;
  isDeleting: boolean;
  registerRef: (el: HTMLDivElement | null) => void;
  onHover: (id: string | null) => void;
  onSelect: () => void;
  onAsk: () => void;
  /** Adds it to the open session; left out where sources can't be added from the list. */
  onAdd?: () => void;
  isAdding: boolean;
  addError: string | null;
  onRequestDelete: () => void;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
}

function SourceCard({
  source,
  inSession,
  entityCount,
  isSelected,
  isHovered,
  confirmingDelete,
  isDeleting,
  registerRef,
  onHover,
  onSelect,
  onAsk,
  onAdd,
  isAdding,
  addError,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
}: Readonly<SourceCardProps>) {
  const kind = getSourceKind(source);
  const color = kindColor(kind);
  const state = getSourceState(source);
  const error = getSourceError(source);
  const url = getSourceUrl(source);
  const title = getSourceTitle(source);
  let cardBorderClass = 'border-[var(--ws-line)]';
  if (isSelected) {
    cardBorderClass = 'border-[var(--ws-accent)] shadow-[0_0_0_3px_var(--ws-accent-wash)]';
  } else if (isHovered) {
    cardBorderClass = 'border-[var(--ws-line-strong)] bg-[var(--ws-card-hover)]';
  }

  return (
    <div
      ref={registerRef}
      onMouseEnter={() => onHover(source.id)}
      onFocus={() => onHover(source.id)}
      className={cn(
        'group relative rounded-4xl border bg-[var(--ws-card)] p-3 transition-[border-color,background-color,box-shadow] duration-150',
        cardBorderClass
      )}
    >
      {/* Whole-card hit target; the menu sits above it. */}
      <button
        type="button"
        onClick={onSelect}
        aria-pressed={isSelected}
        aria-label={`${isSelected ? 'Deselect' : 'Select'} ${title}`}
        className="absolute inset-0 z-0 rounded-4xl cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ws-accent)]"
      />

      <div className="pointer-events-none relative flex gap-3">
        <KindTile kind={kind} color={color} />
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <h3 className="truncate pt-0.5 text-[13.5px] font-semibold leading-snug" title={title}>
              {title}
            </h3>
          </div>
          <p className="truncate text-[12.5px] text-[var(--ws-ink-soft)]" title={source.canonical_uri || undefined}>
            {getSourceSubtitle(source)}
          </p>
          {/* Only what's worth noticing: the icon already says the kind, and indexed is the normal state */}
          <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 empty:hidden">
            {entityCount > 0 && (
              <span className="text-[11.5px] text-[var(--ws-ink-soft)] tabular-nums">
                {entityCount} {entityCount === 1 ? 'concept' : 'concepts'}
              </span>
            )}
            <StatusBadge state={state} />
            {inSession && (
              <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-[var(--ws-accent-ink)]">
                <Link2 size={12} />
                In this session
              </span>
            )}
          </div>
          {state === 'ingesting' && <IngestBar />}
          {state === 'failed' && error && (
            <p className="mt-1 line-clamp-2 text-[12px] leading-snug text-red-400" title={error}>
              {error.replace(/^Ingestion failed:\s*/i, '')}
            </p>
          )}
        </div>
      </div>

      {/* Adding to the session: its own row, above the card's hit target, so it's never mistaken for picking the card */}
      {onAdd && !inSession && (
        <div className="relative z-10 mt-2.5 flex flex-wrap items-center gap-2 pl-[56px]">
          <button
            type="button"
            onClick={onAdd}
            disabled={isAdding}
            aria-label={`Add ${title} to this session`}
            className="ui-press inline-flex h-7 items-center gap-1.5 rounded-full border border-[var(--ws-line-strong)] bg-[var(--ws-card-hover)] px-2.5 text-[12px] font-medium text-[var(--ws-ink)] hover:border-[var(--ws-accent)]/60 disabled:cursor-wait disabled:opacity-70 cursor-pointer"
          >
            {isAdding ? <Loader2 size={12} className="animate-spin" aria-hidden /> : <Plus size={12} strokeWidth={2.4} aria-hidden />}
            {isAdding ? 'Adding…' : 'Add to session'}
          </button>
          {addError && (
            <p role="alert" className="min-w-0 text-[12px] leading-snug text-[var(--ws-danger)]">
              {addError}
            </p>
          )}
        </div>
      )}

      <div className="absolute right-2 top-2 z-10">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={`Actions for ${title}`}
              className="ui-press grid h-7 w-7 place-items-center rounded-full text-[var(--ws-ink-faint)] opacity-100 hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] data-[state=open]:opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 cursor-pointer"
            >
              <MoreVertical size={15} />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="font-ui">
            <DropdownMenuItem onSelect={onAsk} className="gap-2 text-[13px]">
              <MessageSquare size={14} /> Ask Copilot about this
            </DropdownMenuItem>
            {url && (
              <DropdownMenuItem asChild className="gap-2 text-[13px]">
                <a href={url} target="_blank" rel="noopener noreferrer">
                  <ExternalLink size={14} /> Open original
                </a>
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={onRequestDelete} className="gap-2 text-[13px] text-red-400">
              <Trash2 size={14} /> Delete source
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {confirmingDelete && (
        <div className="relative z-10 mt-3 flex items-center justify-between gap-2 rounded-4xl border border-red-500/30 bg-red-500/[0.06] px-3 py-2">
          <span className="text-[12.5px] text-[var(--ws-ink)]">Delete from your library?</span>
          <div className="flex gap-1.5">
            <button
              type="button"
              onClick={onCancelDelete}
              className="ui-press h-7 rounded-md px-2.5 text-[12px] font-medium text-[var(--ws-ink-soft)] hover:text-[var(--ws-ink)] cursor-pointer"
            >
              Keep
            </button>
            <button
              type="button"
              onClick={onConfirmDelete}
              disabled={isDeleting}
              className="ui-press inline-flex h-7 items-center gap-1 rounded-md bg-red-600 px-2.5 text-[12px] font-semibold text-white hover:bg-red-700 disabled:opacity-60 cursor-pointer"
            >
              {isDeleting && <Loader2 size={12} className="animate-spin" />}
              Delete
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function PendingCard({
  item,
  color,
  onRetry,
  onDismiss,
}: Readonly<{
  item: PendingSource;
  color: string;
  onRetry: () => void;
  onDismiss: () => void;
}>) {
  const failed = item.status === 'failed';
  return (
    <div
      className={cn(
        'rounded-4xl border bg-[var(--ws-card)] p-3',
        failed ? 'border-red-500/40' : 'border-dashed border-[var(--ws-ingest)]/60'
      )}
    >
      <div className="flex gap-3">
        <KindTile kind={item.kind} color={color} />
        <div className="min-w-0 flex-1">
          <h3 className="truncate pt-0.5 text-[13.5px] font-semibold leading-snug" title={item.input}>
            {item.title}
          </h3>
          {failed ? (
            <p className="mt-0.5 text-[12.5px] leading-snug text-red-400">{item.error}</p>
          ) : (
            <p className="truncate text-[12.5px] text-[var(--ws-ingest)]">{INGEST_PHASE_COPY[item.status === 'ingesting' ? item.phase : 'reading']}</p>
          )}
          {failed ? (
            <div className="mt-2 flex gap-1.5">
              <button
                type="button"
                onClick={onRetry}
                className="ui-press inline-flex h-7 items-center gap-1 rounded-md border border-[var(--ws-line)] px-2.5 text-[12px] font-medium hover:border-[var(--ws-line-strong)] cursor-pointer"
              >
                <RotateCw size={12} /> Retry
              </button>
              <button
                type="button"
                onClick={onDismiss}
                className="ui-press h-7 rounded-md px-2.5 text-[12px] font-medium text-[var(--ws-ink-soft)] hover:text-[var(--ws-ink)] cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          ) : (
            <IngestBar />
          )}
        </div>
      </div>
    </div>
  );
}

function EmptyState({ title, action }: Readonly<{ title: string; action: { label: string; onClick: () => void } }>) {
  return (
    <div className="col-span-full rounded-4xl border border-dashed border-[var(--ws-line-strong)] px-5 py-8 text-center">
      <p className="text-[14px] font-semibold">{title}</p>
      <button
        type="button"
        onClick={action.onClick}
        className="ui-press mt-4 h-8 rounded-lg border border-[var(--ws-line-strong)] px-3 text-[12.5px] font-medium hover:border-[var(--ws-accent)] hover:text-[var(--ws-accent-ink)] cursor-pointer"
      >
        {action.label}
      </button>
    </div>
  );
}
