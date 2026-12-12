import { useEffect, useId, useRef, useState, type DragEvent, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { ChevronDown, ChevronUp, ClipboardPaste, History, Layers, Library, Loader2, PanelLeftClose, PanelLeftOpen, Plus, RotateCw, SquarePen, Trash2, TriangleAlert, X } from 'lucide-react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { ADD_SOURCE_OPTIONS, KIND_ICON, linksIn, runAddSourceOption, type AddSourceApi } from '../canvas/addSourceOptions';
import SessionsRail from '../SessionsRail';
import { kindColor, type SourceKind } from '../sourceMeta';
import type { SessionsList } from '../useSessionsList';
import { INGEST_PHASE_COPY, type PendingSource } from '../useWorkspaceData';
import { PANEL_COUNT, PANEL_HEADER, PANEL_TITLE } from '../workspaceLayout';
import RemoveSourcePopover from './RemoveSourcePopover';

/** Session history shown inline above Sources in the left sidebar. */
export interface SidebarHistoryProps {
  list: SessionsList;
  activeId: string | null;
  onOpen: (session: { id: string; title: string }) => void;
  onNew: () => void;
  onDeleted: (sessionId: string) => void;
}

/** One row of the sources column: a source in the session, or one still being added to it. */
export interface FlowRow {
  /** The source id, `pending:<tempId>` while it's being added, or `ghost:<action>` for an empty session's suggestions. */
  id: string;
  kind: SourceKind;
  title: string;
  origin: string;
  /** Concepts mapped from it; left out while it's being added. */
  conceptCount?: number;
  sourceId?: string;
  pending?: PendingSource;
}

interface FlowSourcesProps {
  rows: FlowRow[];
  /** How many sources the session holds, loaded or not; the rows can be just the first pages. */
  total?: number;
  /** True while the first page of session sources is still loading. */
  isLoading?: boolean;
  /** More sources are on the server; `onLoadMore` fetches the next page. */
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  /** Rows lit: hovered, selected, or holding the picked concept. */
  litIds: Set<string>;
  /** The number the latest answer cites each source by, so a row can carry the same [n] as the answer. */
  citedIndex?: ReadonlyMap<string, number>;
  selectedSourceId: string | null;
  /** Sources being compared on the map; empty unless two or more are. */
  comparedIds: Set<string>;
  onHoverSource: (id: string | null) => void;
  onSelectSource: (id: string | null) => void;
  /** Ctrl/⌘-click: adds a source to the comparison, or takes it out. */
  onToggleCompare: (id: string) => void;
  addSource: AddSourceApi;
  /** Opens your library, to add sources already in it; left out where there's no library (signed out). */
  onOpenLibrary?: () => void;
  onRetryPending: (tempId: string) => void;
  onDismissPending: (tempId: string) => void;
  /** The open session; its sources can be removed from it. */
  sessionId: string | null;
  /** A source was taken out of the session. */
  onSourceRemoved: (sourceId: string) => void;
  /** Side-by-side layout: a column of rows in its own panel, as tall as the map. Otherwise the rows wrap as a strip. */
  wide: boolean;
  /** Fills the parent container height with internal scrolling (used for the dedicated mobile Sources tab). */
  fillHeight?: boolean;
  /** Whether the sidebar is folded horizontally to its icon rail (wide) or header bar (narrow). */
  collapsed?: boolean;
  /** Toggles the sidebar between expanded and folded. */
  onToggleCollapse?: () => void;
  /** Inline session history rendered above Sources inside the same sidebar. */
  history?: SidebarHistoryProps;
  /** Whether the inline History list is expanded vertically. */
  historyExpanded?: boolean;
  /** Toggles the inline History list vertically. */
  onToggleHistoryExpanded?: () => void;
  /** Expands a collapsed sidebar directly to the History list. */
  onExpandToHistory?: () => void;
  /** Expands a collapsed sidebar directly to the Sources list. */
  onExpandToSources?: () => void;
}

interface DropHandlers {
  onDragOver: (e: DragEvent<HTMLElement>) => void;
  onDragLeave: (e: DragEvent<HTMLElement>) => void;
  onDrop: (e: DragEvent<HTMLElement>) => void;
}

const NO_CITATIONS: ReadonlyMap<string, number> = new Map();
const ROW_SHELL =
  'relative flex min-h-[34px] w-full min-w-0 items-center gap-2 rounded-lg border px-2 py-1.5 text-left transition-[border-color,background-color] duration-150';
const RAIL_ICON_BTN =
  'ui-press relative grid h-9 w-9 shrink-0 place-items-center rounded-full text-[var(--ws-ink-soft)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] cursor-pointer';
const COMPACT_BTN =
  'ui-press grid h-8 w-8 shrink-0 place-items-center rounded-full text-[var(--ws-ink-soft)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] cursor-pointer';

/** Whether a drag carries something that can be added as a source: files, links or text */
function carriesSource(data: DataTransfer) {
  return Array.from(data.types).some((t) => t === 'Files' || t === 'text/uri-list' || t === 'text/plain');
}

function isCompareModifier(e: MouseEvent): boolean {
  return e.ctrlKey || e.metaKey;
}

function computeSourceSummary(rows: FlowRow[], total?: number) {
  const empty = rows.length === 0;
  const pendingCount = rows.filter((r) => r.pending).length;
  const ingesting = rows.some((r) => r.pending?.status === 'ingesting');
  const count = Math.max(rows.length, (total ?? 0) + pendingCount);
  return { empty, ingesting, count };
}

function formatHistoryCount(history?: SidebarHistoryProps): string | null {
  if (!history || history.list.isLoading) return null;
  const suffix = history.list.hasNextPage ? '+' : '';
  return `${history.list.sessions.length}${suffix}`;
}

function formatHistoryAriaLabel(countLabel: string | null): string {
  if (!countLabel) return 'History';
  const noun = countLabel === '1' ? 'session' : 'sessions';
  return `History, ${countLabel} ${noun}`;
}

function formatSourcesAriaLabel(count: number, ingesting = false): string {
  const parts = ['Sources'];
  if (count > 0) {
    const noun = count === 1 ? 'source' : 'sources';
    parts.push(`${count} ${noun}`);
  }
  if (ingesting) {
    parts.push('reading');
  }
  return parts.join(', ');
}

function getHistorySectionLayoutClass(isHistoryOpen: boolean, wide: boolean): string {
  if (!isHistoryOpen || !wide) return 'shrink-0';
  return 'max-h-[45%] shrink';
}

function getSourcesSectionLayoutClass(scrollVertically: boolean): string {
  return scrollVertically ? 'flex-1' : 'shrink-0';
}

function getPendingStatusText(pending: PendingSource): string {
  if (pending.status === 'failed') return pending.error || "Couldn't add this source";
  if (pending.status === 'ready') return 'Mapped';
  return INGEST_PHASE_COPY[pending.phase ?? 'reading'];
}

function getSourceRowHighlightClass(selected: boolean, lit: boolean): string {
  if (selected) return 'border-[var(--ws-accent)]/55 bg-[var(--ws-accent-wash)]';
  if (lit) return 'border-[var(--ws-line-strong)] bg-[var(--ws-card-hover)]';
  return 'border-transparent hover:bg-[var(--ws-card-hover)]';
}

function formatConceptCount(conceptCount?: number): string {
  if (conceptCount === undefined) return 'Indexed';
  const noun = conceptCount === 1 ? 'concept' : 'concepts';
  return `${conceptCount} ${noun}`;
}

function useSectionToggle(controlled?: boolean, onToggle?: () => void) {
  // Local fallback so sections stay vertically collapsible even when rendered standalone
  const [localOpen, setLocalOpen] = useState(true);
  const isOpen = controlled ?? localOpen;
  const toggle = onToggle ?? (() => setLocalOpen((v) => !v));
  return [isOpen, toggle] as const;
}

function useSourceDropHandlers(addSource: AddSourceApi): { dragOver: boolean; dropHandlers: DropHandlers } {
  const [dragOver, setDragOver] = useState(false);

  const dropHandlers: DropHandlers = {
    onDragOver: (e: DragEvent<HTMLElement>) => {
      if (!carriesSource(e.dataTransfer)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = addSource.disabled ? 'none' : 'copy';
      if (!dragOver) setDragOver(true);
    },
    onDragLeave: (e: DragEvent<HTMLElement>) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false);
    },
    onDrop: (e: DragEvent<HTMLElement>) => {
      e.preventDefault();
      setDragOver(false);
      if (!addSource.disabled) addSource.dropSources(e.dataTransfer);
    },
  };

  return { dragOver, dropHandlers };
}

// The next page loads as the end of the list scrolls into view: in the column's own scroll when wide, else the page's
function useInfiniteScrollSentinel(
  sentinelRef: RefObject<HTMLDivElement>,
  enabled: boolean,
  onLoadMore?: () => void
) {
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !enabled || !onLoadMore) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) onLoadMore();
      },
      { rootMargin: '120px' }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [sentinelRef, enabled, onLoadMore]);
}

function SourceKindIcon({
  kind,
  busy = false,
  large = false,
}: Readonly<{
  kind: SourceKind;
  busy?: boolean;
  large?: boolean;
}>) {
  const Icon = KIND_ICON[kind];
  const color = busy ? 'var(--ws-ingest)' : kindColor(kind);
  return (
    <span
      className={cn('grid shrink-0 place-items-center rounded-md', large ? 'h-8 w-8 rounded-lg' : 'h-5 w-5')}
      style={{ backgroundColor: `color-mix(in srgb, ${color} 18%, transparent)`, color }}
      aria-hidden
    >
      {busy ? <Loader2 size={12} className="animate-spin" /> : <Icon size={large ? 15 : 12} />}
    </span>
  );
}

function RowTitle({ title }: Readonly<{ title: string }>) {
  return (
    <span className="block truncate text-[12.5px] font-medium leading-tight text-[var(--ws-ink)]" title={title}>
      {title}
    </span>
  );
}

function CollapseIcon({ wide, collapsed }: Readonly<{ wide: boolean; collapsed: boolean }>) {
  if (wide) return <PanelLeftClose size={15} aria-hidden />;
  if (collapsed) return <ChevronDown size={16} aria-hidden />;
  return <ChevronUp size={16} aria-hidden />;
}

function CollapseToggleButton({
  wide,
  collapsed,
  onToggleCollapse,
}: Readonly<{
  wide: boolean;
  collapsed: boolean;
  onToggleCollapse: () => void;
}>) {
  return (
    <button
      id="sources-collapse-toggle"
      type="button"
      onClick={onToggleCollapse}
      aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
      aria-expanded={!collapsed}
      title={collapsed ? 'Expand sidebar (Ctrl/⌘ B)' : 'Collapse sidebar (Ctrl/⌘ B)'}
      className="ui-press grid h-8 w-8 shrink-0 place-items-center rounded-full text-[var(--ws-ink-soft)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] cursor-pointer"
    >
      <CollapseIcon wide={wide} collapsed={collapsed} />
    </button>
  );
}

function AddSourceMenu({
  addSource,
  onOpenLibrary,
  rail = false,
}: Readonly<{
  addSource: AddSourceApi;
  onOpenLibrary?: () => void;
  rail?: boolean;
}>) {
  // Picking "From your library…" hands focus to the library, so the menu mustn't take it back to its button (under it)
  const toLibrary = useRef(false);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          disabled={addSource.disabled}
          aria-label="Add a source to this session"
          title={addSource.disabled ? `Paused for ${addSource.cooldownSec}s` : 'Add a source'}
          className={cn(
            'ui-press grid shrink-0 place-items-center rounded-full bg-[var(--ws-card-hover)] text-[var(--ws-ink)] ring-1 ring-[var(--ws-line)] hover:ring-[var(--ws-line-strong)] data-[state=open]:ring-[var(--ws-line-strong)] disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer',
            rail ? 'h-9 w-9' : 'h-7 w-7'
          )}
        >
          <Plus size={rail ? 16 : 14} aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side={rail ? 'right' : 'bottom'}
        align={rail ? 'start' : 'end'}
        sideOffset={rail ? 10 : 6}
        className="font-ui min-w-[240px]"
        onCloseAutoFocus={(e) => {
          if (!toLibrary.current) return;
          toLibrary.current = false;
          e.preventDefault();
        }}
      >
        {ADD_SOURCE_OPTIONS.map((opt) => {
          const Icon = KIND_ICON[opt.kind];
          return (
            <DropdownMenuItem key={opt.action} onSelect={() => runAddSourceOption(addSource, opt.action)} className="gap-2.5 py-2 text-[13px]">
              <Icon size={15} style={{ color: kindColor(opt.kind) }} aria-hidden />
              {opt.label}
            </DropdownMenuItem>
          );
        })}
        {onOpenLibrary && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={() => {
                toLibrary.current = true;
                onOpenLibrary();
              }}
              className="gap-2.5 py-2 text-[13px]"
            >
              <Library size={15} aria-hidden />
              From your library…
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function AddSourceControl({
  addSource,
  showAddButton,
  onOpenLibrary,
}: Readonly<{
  addSource: AddSourceApi;
  showAddButton: boolean;
  onOpenLibrary?: () => void;
}>) {
  if (addSource.disabled) {
    return (
      <output className="block shrink-0 text-[12px] text-[var(--ws-danger)]">
        Paused for {addSource.cooldownSec}s
      </output>
    );
  }
  if (!showAddButton) return null;
  return <AddSourceMenu addSource={addSource} onOpenLibrary={onOpenLibrary} />;
}

function RailSourcesBadge({ ingesting, count }: Readonly<{ ingesting: boolean; count: number }>) {
  if (ingesting) {
    return <span aria-hidden className="absolute right-1 top-1 h-2 w-2 animate-pulse rounded-full bg-[var(--ws-accent)]" />;
  }
  if (count <= 0) return null;
  return (
    <span
      aria-hidden
      className="absolute -right-0.5 top-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-[var(--ws-card-hover)] px-1 text-[9.5px] font-semibold tabular-nums text-[var(--ws-ink)] ring-1 ring-[var(--ws-line)]"
    >
      {count > 99 ? '99+' : count}
    </span>
  );
}

function CollapsedRailSidebar({
  dragOver,
  dropHandlers,
  history,
  historyCountLabel,
  count,
  ingesting,
  addSource,
  onOpenLibrary,
  onToggleCollapse,
  onExpandToHistory,
  onExpandToSources,
}: Readonly<{
  dragOver: boolean;
  dropHandlers: DropHandlers;
  history?: SidebarHistoryProps;
  historyCountLabel: string | null;
  count: number;
  ingesting: boolean;
  addSource: AddSourceApi;
  onOpenLibrary?: () => void;
  onToggleCollapse?: () => void;
  onExpandToHistory?: () => void;
  onExpandToSources?: () => void;
}>) {
  return (
    <section
      aria-label="Workspace sidebar"
      className={cn(
        'ws-panel relative flex h-full min-h-0 w-full shrink-0 flex-col items-center overflow-hidden transition-colors',
        dragOver && 'outline-2 outline-offset-2 outline-dashed outline-[var(--ws-accent)]/60'
      )}
      {...dropHandlers}
    >
      <div className="flex h-12 w-full shrink-0 items-center justify-center border-b border-[var(--ws-line)]">
        <button
          id="sources-rail-toggle"
          type="button"
          onClick={onToggleCollapse}
          aria-expanded={false}
          aria-label="Expand sidebar"
          title="Expand sidebar (Ctrl/⌘ B)"
          className="ui-press grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[var(--ws-card-hover)] text-[var(--ws-ink)] ring-1 ring-[var(--ws-line)] hover:ring-[var(--ws-line-strong)] cursor-pointer"
        >
          <PanelLeftOpen size={16} aria-hidden />
        </button>
      </div>

      <div className="flex w-full flex-1 flex-col items-center gap-1.5 py-2.5">
        {history && (
          <>
            <button
              type="button"
              onClick={onExpandToHistory ?? onToggleCollapse}
              aria-label={formatHistoryAriaLabel(historyCountLabel)}
              title={historyCountLabel ? `History (${historyCountLabel})` : 'History'}
              className={RAIL_ICON_BTN}
            >
              <History size={16} aria-hidden />
            </button>
            <button
              type="button"
              onClick={history.onNew}
              aria-label="New research"
              title="New research (Ctrl/⌘ N)"
              className={RAIL_ICON_BTN}
            >
              <SquarePen size={15} aria-hidden />
            </button>
            <span className="my-1 h-px w-6 bg-[var(--ws-line)]" aria-hidden />
          </>
        )}

        <button
          type="button"
          onClick={onExpandToSources ?? onToggleCollapse}
          aria-label={formatSourcesAriaLabel(count, ingesting)}
          title={count > 0 ? `Sources (${count})` : 'Sources'}
          className={RAIL_ICON_BTN}
        >
          <Layers size={16} aria-hidden />
          <RailSourcesBadge ingesting={ingesting} count={count} />
        </button>

        <AddSourceMenu addSource={addSource} onOpenLibrary={onOpenLibrary} rail />

        {onOpenLibrary && (
          <button
            type="button"
            onClick={onOpenLibrary}
            aria-label="Open your library"
            title="Your library"
            className={RAIL_ICON_BTN}
          >
            <Library size={15} aria-hidden />
          </button>
        )}
      </div>
    </section>
  );
}

// Compact horizontal bar when the entire sidebar is folded on narrow screens (< 1024px)
function CompactCollapsedSidebar({
  dragOver,
  dropHandlers,
  history,
  empty,
  count,
  addSource,
  onOpenLibrary,
  onToggleCollapse,
  onExpandToHistory,
  onExpandToSources,
}: Readonly<{
  dragOver: boolean;
  dropHandlers: DropHandlers;
  history?: SidebarHistoryProps;
  empty: boolean;
  count: number;
  addSource: AddSourceApi;
  onOpenLibrary?: () => void;
  onToggleCollapse?: () => void;
  onExpandToHistory?: () => void;
  onExpandToSources?: () => void;
}>) {
  const hasSidebarChrome = Boolean(history);
  return (
    <section
      aria-label={hasSidebarChrome ? 'Workspace sidebar' : 'Sources in this session'}
      className={cn(
        'ws-panel relative flex min-h-0 shrink-0 flex-col overflow-hidden transition-colors',
        dragOver && 'outline-2 outline-offset-2 outline-dashed outline-[var(--ws-accent)]/60'
      )}
      {...dropHandlers}
    >
      <div className={cn(PANEL_HEADER, 'border-b-0')}>
        <h2 className={PANEL_TITLE}>{hasSidebarChrome ? 'Workspace' : 'Sources'}</h2>
        {!hasSidebarChrome && !empty && <span className={PANEL_COUNT}>{count}</span>}
        <span className="flex-1" />
        <div className="-mr-1 flex shrink-0 items-center gap-0.5">
          {history && (
            <>
              <button
                type="button"
                onClick={onExpandToHistory ?? onToggleCollapse}
                aria-label="History"
                title="History"
                className={COMPACT_BTN}
              >
                <History size={15} aria-hidden />
              </button>
              <button
                type="button"
                onClick={history.onNew}
                aria-label="New research"
                title="New research (Ctrl/⌘ N)"
                className={COMPACT_BTN}
              >
                <SquarePen size={14} aria-hidden />
              </button>
            </>
          )}
          <button
            type="button"
            onClick={onExpandToSources ?? onToggleCollapse}
            aria-label={formatSourcesAriaLabel(count)}
            title={count > 0 ? `Sources (${count})` : 'Sources'}
            className={COMPACT_BTN}
          >
            <Layers size={15} aria-hidden />
          </button>
          {!addSource.disabled && <AddSourceMenu addSource={addSource} onOpenLibrary={onOpenLibrary} />}
          {onOpenLibrary && (
            <button
              type="button"
              onClick={onOpenLibrary}
              aria-label="Open your library"
              title="Your library"
              className={COMPACT_BTN}
            >
              <Library size={14} aria-hidden />
            </button>
          )}
          {onToggleCollapse && <CollapseToggleButton wide={false} collapsed onToggleCollapse={onToggleCollapse} />}
        </div>
      </div>
    </section>
  );
}

function SidebarTopHeader({
  hasSidebarChrome,
  wide,
  empty,
  count,
  addControl,
  onToggleCollapse,
}: Readonly<{
  hasSidebarChrome: boolean;
  wide: boolean;
  empty: boolean;
  count: number;
  addControl: ReactNode;
  onToggleCollapse?: () => void;
}>) {
  if (hasSidebarChrome) {
    return (
      <div className={cn(PANEL_HEADER, 'justify-between')}>
        <h2 className={PANEL_TITLE}>Sources</h2>
        {onToggleCollapse && (
          <div className="-mr-1 flex shrink-0 items-center">
            <CollapseToggleButton wide={wide} collapsed={false} onToggleCollapse={onToggleCollapse} />
          </div>
        )}
      </div>
    );
  }
  return (
    <div className={PANEL_HEADER}>
      <div className="flex min-w-0 items-center gap-1.5">
        <h2 className={PANEL_TITLE}>Sources</h2>
        {!empty && <span className={PANEL_COUNT}>{count}</span>}
      </div>
      <span className="flex-1" />
      <div className="-mr-1 flex shrink-0 items-center gap-1">
        {addControl}
        {onToggleCollapse && <CollapseToggleButton wide={wide} collapsed={false} onToggleCollapse={onToggleCollapse} />}
      </div>
    </div>
  );
}

function HistorySection({
  history,
  wide,
  isHistoryOpen,
  historyPanelId,
  historyCountLabel,
  onToggleHistory,
}: Readonly<{
  history: SidebarHistoryProps;
  wide: boolean;
  isHistoryOpen: boolean;
  historyPanelId: string;
  historyCountLabel: string | null;
  onToggleHistory: () => void;
}>) {
  return (
    <div className={cn('flex min-h-0 flex-col', getHistorySectionLayoutClass(isHistoryOpen, wide))}>
      <div className="flex h-8 shrink-0 items-center gap-1 px-2 pt-0.5">
        <button
          type="button"
          onClick={onToggleHistory}
          aria-expanded={isHistoryOpen}
          aria-controls={historyPanelId}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-1.5 py-0.5 text-left text-[12px] font-medium tracking-tight text-[var(--ws-ink-soft)] transition-colors hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] cursor-pointer"
        >
          <ChevronDown
            size={13}
            aria-hidden
            className={cn('shrink-0 text-[var(--ws-ink-faint)] transition-transform duration-200', !isHistoryOpen && '-rotate-90')}
          />
          <History size={13} className="shrink-0 text-[var(--ws-ink-faint)]" aria-hidden />
          <span className="truncate">History</span>
          {historyCountLabel !== null && <span className={PANEL_COUNT}>{historyCountLabel}</span>}
        </button>
        <button
          type="button"
          onClick={history.onNew}
          aria-label="New research"
          title="New research (Ctrl/⌘ N)"
          className="ui-press grid h-6 w-6 shrink-0 place-items-center rounded-full text-[var(--ws-ink-soft)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] cursor-pointer"
        >
          <SquarePen size={13} aria-hidden />
        </button>
      </div>

      {isHistoryOpen && (
        <div id={historyPanelId} className={cn('flex min-h-0 flex-1 flex-col overflow-hidden', !wide && 'max-h-[220px]')}>
          <SessionsRail
            embedded
            list={history.list}
            activeId={history.activeId}
            onOpen={history.onOpen}
            onNew={history.onNew}
            onDeleted={history.onDeleted}
          />
        </div>
      )}
    </div>
  );
}

function SourcesSectionHeader({
  empty,
  count,
  addControl,
}: Readonly<{
  empty: boolean;
  count: number;
  addControl: ReactNode;
}>) {
  return (
    <div className="flex h-8 shrink-0 items-center gap-1 px-2 pt-0.5">
      <div className="flex min-w-0 flex-1 items-center gap-1.5 px-1.5 py-0.5 text-[12px] font-medium tracking-tight text-[var(--ws-ink-soft)]">
        <Layers size={13} className="shrink-0 text-[var(--ws-ink-faint)]" aria-hidden />
        <span className="truncate">Sources</span>
        {!empty && <span className={PANEL_COUNT}>{count}</span>}
      </div>
      {addControl}
    </div>
  );
}

function getPasteShortcut(): string {
  if (typeof navigator === 'undefined') return 'Ctrl+V';
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent) ? '⌘V' : 'Ctrl+V';
}

function PasteSourcePill({ addSource }: Readonly<{ addSource: AddSourceApi }>) {
  const shortcut = getPasteShortcut();

  const handleClick = async () => {
    if (addSource.disabled) return;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.readText && addSource.pasteLinks) {
      try {
        const text = await navigator.clipboard.readText();
        const links = linksIn(text);
        if (links.length > 0) {
          addSource.pasteLinks(links);
          return;
        }
      } catch {
        // Clipboard permission denied or unavailable; fall back to the link dialog
      }
    }
    addSource.openLink('web');
  };

  return (
    <button
      type="button"
      disabled={addSource.disabled}
      onClick={() => void handleClick()}
      title={`Paste any link from anywhere (${shortcut}) — or click to paste`}
      className="ui-press group flex w-full items-center gap-2.5 rounded-full border border-[var(--ws-accent)]/35 bg-[var(--ws-accent-wash)] px-3.5 py-2.5 text-left transition-[border-color,background-color] duration-150 hover:border-[var(--ws-accent)]/60 hover:bg-[var(--ws-accent)]/20 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
    >
      <ClipboardPaste size={15} className="shrink-0 text-[var(--ws-accent-ink)]" aria-hidden />
      <span className="min-w-0 flex-1 text-[12.5px] font-medium leading-snug text-[var(--ws-ink)]">
        Paste your favorite knowledge source
      </span>
      <kbd className="shrink-0 rounded-full border border-[var(--ws-accent)]/30 bg-[var(--ws-canvas)] px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--ws-accent-ink)]">
        {shortcut}
      </kbd>
    </button>
  );
}

function EmptySourcesGrid({
  wide,
  addSource,
  onOpenLibrary,
}: Readonly<{
  wide: boolean;
  addSource: AddSourceApi;
  onOpenLibrary?: () => void;
}>) {
  return (
    <ul className={cn('grid gap-2', wide ? 'grid-cols-2' : 'grid-cols-2 sm:grid-cols-3 md:grid-cols-4')}>
      <li className="col-span-full min-w-0">
        <PasteSourcePill addSource={addSource} />
      </li>
      {ADD_SOURCE_OPTIONS.map((opt) => (
        <li key={opt.action} className="min-w-0">
          <button
            type="button"
            disabled={addSource.disabled}
            onClick={() => runAddSourceOption(addSource, opt.action)}
            className="ui-press flex h-full min-h-[104px] w-full flex-col items-start justify-between gap-3 rounded-2xl border border-dashed border-[var(--ws-line-strong)] p-3 text-left text-[13px] font-medium leading-snug text-[var(--ws-ink-soft)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
          >
            <SourceKindIcon kind={opt.kind} large />
            {opt.label}
          </button>
        </li>
      ))}
      {onOpenLibrary && (
        <li className="col-span-full min-w-0">
          <button
            type="button"
            onClick={onOpenLibrary}
            className="ui-press flex h-10 w-full items-center justify-center gap-1.5 rounded-xl text-[13px] font-medium text-[var(--ws-ink-soft)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] cursor-pointer"
          >
            <Library size={14} aria-hidden />
            Or add from your library
          </button>
        </li>
      )}
    </ul>
  );
}

function PendingSourceRow({
  row,
  pending,
  onRetryPending,
  onDismissPending,
}: Readonly<{
  row: FlowRow;
  pending: PendingSource;
  onRetryPending: (tempId: string) => void;
  onDismissPending: (tempId: string) => void;
}>) {
  const failed = pending.status === 'failed';
  const status = getPendingStatusText(pending);
  const barWidthClass = pending.status === 'ready' ? 'w-full' : 'ws-ingest-bar w-2/5';

  return (
    <li className="ui-in-up min-w-0">
      <div
        className={cn(
          ROW_SHELL,
          'overflow-hidden',
          failed ? 'border-[var(--ws-danger)]/40' : 'border-dashed border-[var(--ws-ingest)]/50'
        )}
      >
        <SourceKindIcon kind={row.kind} busy={pending.status === 'ingesting'} />
        <span className="min-w-0 flex-1">
          <RowTitle title={row.title} />
          <span
            className={cn(
              'mt-0.5 flex items-start gap-1 text-[11.5px] font-medium leading-snug',
              failed ? 'text-[var(--ws-danger)]' : 'text-[var(--ws-ingest)]'
            )}
            title={failed ? pending.error : undefined}
          >
            {failed && <TriangleAlert size={12} className="mt-px shrink-0" aria-hidden />}
            <span className={failed ? 'line-clamp-2' : 'truncate'}>{status}</span>
          </span>
        </span>
        {failed ? (
          <span className="flex shrink-0 gap-0.5">
            <button
              type="button"
              onClick={() => onRetryPending(pending.tempId)}
              aria-label={`Retry adding ${row.title}`}
              title="Retry"
              className="ui-press grid h-7 w-7 place-items-center rounded-lg text-[var(--ws-ink-soft)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] cursor-pointer"
            >
              <RotateCw size={13} aria-hidden />
            </button>
            <button
              type="button"
              onClick={() => onDismissPending(pending.tempId)}
              aria-label={`Dismiss ${row.title}`}
              title="Dismiss"
              className="ui-press grid h-7 w-7 place-items-center rounded-lg text-[var(--ws-ink-faint)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] cursor-pointer"
            >
              <X size={13} aria-hidden />
            </button>
          </span>
        ) : (
          <span aria-hidden className="absolute inset-x-3 bottom-1 block h-[2px] overflow-hidden rounded-full bg-[var(--ws-line)]">
            <span className={cn('block h-full rounded-full bg-[var(--ws-ingest)]', barWidthClass)} />
          </span>
        )}
      </div>
    </li>
  );
}

function CitedBadge({
  cited,
  removable,
  confirming,
}: Readonly<{
  cited: number | undefined;
  removable: boolean;
  confirming: boolean;
}>) {
  if (cited === undefined) return null;
  return (
    <span
      title={`Cited as [${cited}] in the latest answer`}
      className={cn(
        'absolute right-2.5 top-1/2 grid h-5 min-w-5 -translate-y-1/2 place-items-center rounded-md bg-[var(--ws-accent)] px-1 font-mono text-[11px] font-semibold tabular-nums text-[var(--ws-on-accent)] transition-opacity',
        removable && 'group-focus-within:opacity-0 group-hover:opacity-0 [@media(hover:none)]:opacity-0',
        confirming && 'opacity-0'
      )}
    >
      <span className="sr-only">Cited as </span>
      {cited}
    </span>
  );
}

function RemoveSourceButton({
  sessionId,
  sourceId,
  title,
  confirming,
  onOpenChange,
  onRemoved,
}: Readonly<{
  sessionId: string;
  sourceId: string;
  title: string;
  confirming: boolean;
  onOpenChange: (open: boolean) => void;
  onRemoved: (sourceId: string) => void;
}>) {
  return (
    <RemoveSourcePopover
      sessionId={sessionId}
      sourceId={sourceId}
      title={title}
      open={confirming}
      onOpenChange={onOpenChange}
      onRemoved={onRemoved}
    >
      <button
        type="button"
        aria-label={`Remove ${title} from this session`}
        title="Remove from session"
        className={cn(
          'ui-press absolute right-1.5 top-1/2 grid h-7 w-7 -translate-y-1/2 place-items-center rounded-full text-[var(--ws-ink-faint)] transition-opacity hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-danger)] focus-visible:text-[var(--ws-danger)] cursor-pointer',
          'opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100',
          confirming && 'opacity-100 text-[var(--ws-danger)]'
        )}
      >
        <Trash2 size={13} />
      </button>
    </RemoveSourcePopover>
  );
}

function IndexedSourceRow({
  row,
  lit,
  picked,
  selected,
  cited,
  sessionId,
  confirming,
  onConfirmingChange,
  onHoverSource,
  onSelectSource,
  onToggleCompare,
  onSourceRemoved,
}: Readonly<{
  row: FlowRow;
  lit: boolean;
  picked: boolean;
  selected: boolean;
  cited: number | undefined;
  sessionId: string | null;
  confirming: boolean;
  onConfirmingChange: (open: boolean) => void;
  onHoverSource: (id: string | null) => void;
  onSelectSource: (id: string | null) => void;
  onToggleCompare: (id: string) => void;
  onSourceRemoved: (sourceId: string) => void;
}>) {
  const sourceId = row.sourceId ?? null;
  const removable = Boolean(sessionId && sourceId);
  const nextSelectedId = picked ? null : sourceId;
  const actionLabel = picked ? 'Show the whole session on the map' : 'Show this source on the map';

  const handleClick = (e: MouseEvent<HTMLButtonElement>) => {
    if (isCompareModifier(e) && sourceId) {
      onToggleCompare(sourceId);
      return;
    }
    onSelectSource(nextSelectedId);
  };

  return (
    <li className="group relative min-w-0">
      <button
        type="button"
        aria-pressed={selected}
        title={`${actionLabel} (Ctrl/⌘-click to compare sources)`}
        onMouseEnter={() => onHoverSource(sourceId)}
        onMouseLeave={() => onHoverSource(null)}
        onFocus={() => onHoverSource(sourceId)}
        onBlur={() => onHoverSource(null)}
        onClick={handleClick}
        className={cn(
          ROW_SHELL,
          'ui-press cursor-pointer',
          // Room on the right for the trash button that shows on hover
          removable && 'pr-10',
          getSourceRowHighlightClass(selected, lit)
        )}
      >
        <SourceKindIcon kind={row.kind} />
        <span className="min-w-0 flex-1 truncate">
          <RowTitle title={row.title} />
        </span>
        {row.origin && cited === undefined && (
          <span
            className={cn(
              'max-w-[78px] shrink-0 truncate text-[11px] text-[var(--ws-ink-faint)] transition-opacity',
              removable && 'group-focus-within:opacity-0 group-hover:opacity-0 [@media(hover:none)]:opacity-0',
              confirming && 'opacity-0'
            )}
            title={`${row.origin} · ${formatConceptCount(row.conceptCount)}`}
          >
            {row.origin}
          </span>
        )}
        {/* The same number the latest answer cites it by; the trash button takes its place on hover */}
        <CitedBadge cited={cited} removable={removable} confirming={confirming} />
      </button>
      {sessionId && sourceId && (
        <RemoveSourceButton
          sessionId={sessionId}
          sourceId={sourceId}
          title={row.title}
          confirming={confirming}
          onOpenChange={onConfirmingChange}
          onRemoved={onSourceRemoved}
        />
      )}
    </li>
  );
}

interface SourceRowItemProps {
  row: FlowRow;
  lit: boolean;
  selectedSourceId: string | null;
  comparedIds: Set<string>;
  citedIndex: ReadonlyMap<string, number>;
  sessionId: string | null;
  confirmingId: string | null;
  onSetConfirmingId: (id: string | null) => void;
  onHoverSource: (id: string | null) => void;
  onSelectSource: (id: string | null) => void;
  onToggleCompare: (id: string) => void;
  onRetryPending: (tempId: string) => void;
  onDismissPending: (tempId: string) => void;
  onSourceRemoved: (sourceId: string) => void;
}

function SourceRowItem({
  row,
  lit,
  selectedSourceId,
  comparedIds,
  citedIndex,
  sessionId,
  confirmingId,
  onSetConfirmingId,
  onHoverSource,
  onSelectSource,
  onToggleCompare,
  onRetryPending,
  onDismissPending,
  onSourceRemoved,
}: Readonly<SourceRowItemProps>) {
  if (row.pending) {
    return (
      <PendingSourceRow
        row={row}
        pending={row.pending}
        onRetryPending={onRetryPending}
        onDismissPending={onDismissPending}
      />
    );
  }
  const picked = Boolean(row.sourceId) && row.sourceId === selectedSourceId;
  const compared = row.sourceId !== undefined && comparedIds.has(row.sourceId);
  const cited = row.sourceId ? citedIndex.get(row.sourceId) : undefined;
  return (
    <IndexedSourceRow
      row={row}
      lit={lit}
      picked={picked}
      selected={picked || compared}
      cited={cited}
      sessionId={sessionId}
      confirming={confirmingId === row.id}
      onConfirmingChange={(open) => onSetConfirmingId(open ? row.id : null)}
      onHoverSource={onHoverSource}
      onSelectSource={onSelectSource}
      onToggleCompare={onToggleCompare}
      onSourceRemoved={onSourceRemoved}
    />
  );
}

interface SourcesListContentProps {
  wide: boolean;
  fillHeight?: boolean;
  isLoading: boolean;
  empty: boolean;
  rows: FlowRow[];
  litIds: Set<string>;
  selectedSourceId: string | null;
  comparedIds: Set<string>;
  citedIndex: ReadonlyMap<string, number>;
  sessionId: string | null;
  confirmingId: string | null;
  addSource: AddSourceApi;
  onOpenLibrary?: () => void;
  sentinelRef: RefObject<HTMLDivElement>;
  loadingMore: boolean;
  onSetConfirmingId: (id: string | null) => void;
  onHoverSource: (id: string | null) => void;
  onSelectSource: (id: string | null) => void;
  onToggleCompare: (id: string) => void;
  onRetryPending: (tempId: string) => void;
  onDismissPending: (tempId: string) => void;
  onSourceRemoved: (sourceId: string) => void;
}

function SourcesListContent({
  wide,
  fillHeight = false,
  isLoading,
  empty,
  rows,
  litIds,
  selectedSourceId,
  comparedIds,
  citedIndex,
  sessionId,
  confirmingId,
  addSource,
  onOpenLibrary,
  sentinelRef,
  loadingMore,
  onSetConfirmingId,
  onHoverSource,
  onSelectSource,
  onToggleCompare,
  onRetryPending,
  onDismissPending,
  onSourceRemoved,
}: Readonly<SourcesListContentProps>) {
  return (
    <div className={cn('min-h-0 px-1.5 py-1.5', (wide || fillHeight) && 'sidebar-scroll flex-1 overflow-y-auto', isLoading && empty && 'flex flex-col')}>
      {isLoading && empty ? (
        <output className="flex flex-1 items-center justify-center gap-2 py-8 text-[12.5px] text-[var(--ws-ink-soft)]">
          <Loader2 size={14} className="animate-spin text-[var(--ws-accent)]" aria-hidden />
          Loading sources
        </output>
      ) : empty ? (
        // An empty session offers each kind of source as a tile
        <EmptySourcesGrid wide={wide} addSource={addSource} onOpenLibrary={onOpenLibrary} />
      ) : (
        // Compact single-line rows beside the chat; on a small screen they wrap across its width
        <ul className={cn(wide ? 'flex flex-col gap-0.5' : 'grid grid-cols-1 gap-0.5 sm:grid-cols-2 lg:grid-cols-3')}>
          {rows.map((row) => (
            <SourceRowItem
              key={row.id}
              row={row}
              lit={litIds.has(row.id)}
              selectedSourceId={selectedSourceId}
              comparedIds={comparedIds}
              citedIndex={citedIndex}
              sessionId={sessionId}
              confirmingId={confirmingId}
              onSetConfirmingId={onSetConfirmingId}
              onHoverSource={onHoverSource}
              onSelectSource={onSelectSource}
              onToggleCompare={onToggleCompare}
              onRetryPending={onRetryPending}
              onDismissPending={onDismissPending}
              onSourceRemoved={onSourceRemoved}
            />
          ))}
        </ul>
      )}
      <div ref={sentinelRef} className="pointer-events-none h-px w-full" aria-hidden />
      {loadingMore && (
        <output className="flex items-center justify-center gap-1.5 py-2 text-[12px] text-[var(--ws-ink-faint)]">
          <Loader2 size={12} className="animate-spin" aria-hidden />
          Loading more sources
        </output>
      )}
    </div>
  );
}

interface ExpandedSidebarProps {
  rows: FlowRow[];
  isLoading: boolean;
  empty: boolean;
  count: number;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore?: () => void;
  litIds: Set<string>;
  citedIndex: ReadonlyMap<string, number>;
  selectedSourceId: string | null;
  comparedIds: Set<string>;
  onHoverSource: (id: string | null) => void;
  onSelectSource: (id: string | null) => void;
  onToggleCompare: (id: string) => void;
  addSource: AddSourceApi;
  onOpenLibrary?: () => void;
  onRetryPending: (tempId: string) => void;
  onDismissPending: (tempId: string) => void;
  sessionId: string | null;
  onSourceRemoved: (sourceId: string) => void;
  wide: boolean;
  fillHeight?: boolean;
  dragOver: boolean;
  dropHandlers: DropHandlers;
  history?: SidebarHistoryProps;
  historyCountLabel: string | null;
  isHistoryOpen: boolean;
  onToggleHistory: () => void;
  onToggleCollapse?: () => void;
}

function ExpandedSidebar({
  rows,
  isLoading,
  empty,
  count,
  hasMore,
  loadingMore,
  onLoadMore,
  litIds,
  citedIndex,
  selectedSourceId,
  comparedIds,
  onHoverSource,
  onSelectSource,
  onToggleCompare,
  addSource,
  onOpenLibrary,
  onRetryPending,
  onDismissPending,
  sessionId,
  onSourceRemoved,
  wide,
  fillHeight = false,
  dragOver,
  dropHandlers,
  history,
  historyCountLabel,
  isHistoryOpen,
  onToggleHistory,
  onToggleCollapse,
}: Readonly<ExpandedSidebarProps>) {
  // The row whose "remove" question is open; it keeps its trash button showing meanwhile
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const historyPanelId = useId();
  const sentinelRef = useRef<HTMLDivElement>(null);
  const sentinelEnabled = hasMore && !loadingMore;
  useInfiniteScrollSentinel(sentinelRef, sentinelEnabled, onLoadMore);

  const hasSidebarChrome = Boolean(history);
  const showAddButton = !addSource.disabled && !empty;
  const addControl = (
    <AddSourceControl
      addSource={addSource}
      showAddButton={showAddButton}
      onOpenLibrary={onOpenLibrary}
    />
  );

  const scrollVertically = wide || fillHeight;

  return (
    <section
      aria-label={hasSidebarChrome ? 'Workspace sidebar' : 'Sources in this session'}
      className={cn(
        // Its own panel, on the same ground as the map beside it, so nothing sits straight on the photo
        'ws-panel relative flex min-h-0 shrink-0 flex-col overflow-hidden transition-colors',
        scrollVertically && 'h-full',
        dragOver && 'outline-2 outline-offset-2 outline-dashed outline-[var(--ws-accent)]/60'
      )}
      {...dropHandlers}
    >
      {/* Top 48px panel header: sidebar title + horizontal collapse toggle (kept separate from the History section) */}
      <SidebarTopHeader
        hasSidebarChrome={hasSidebarChrome}
        wide={wide}
        empty={empty}
        count={count}
        addControl={addControl}
        onToggleCollapse={onToggleCollapse}
      />

      {/* 1. Collapsible History list (inline above Sources, never a separate overlay) */}
      {history && (
        <HistorySection
          history={history}
          wide={wide}
          isHistoryOpen={isHistoryOpen}
          historyPanelId={historyPanelId}
          historyCountLabel={historyCountLabel}
          onToggleHistory={onToggleHistory}
        />
      )}

      {/* 2. Sources list (always visible inside the sidebar) */}
      <div
        className={cn(
          'flex min-h-0 flex-col',
          hasSidebarChrome && 'border-t border-[var(--ws-line)]',
          getSourcesSectionLayoutClass(scrollVertically)
        )}
      >
        {hasSidebarChrome && (
          <SourcesSectionHeader
            empty={empty}
            count={count}
            addControl={addControl}
          />
        )}

        <SourcesListContent
          wide={wide}
          fillHeight={fillHeight}
          isLoading={isLoading}
          empty={empty}
          rows={rows}
          litIds={litIds}
          selectedSourceId={selectedSourceId}
          comparedIds={comparedIds}
          citedIndex={citedIndex}
          sessionId={sessionId}
          confirmingId={confirmingId}
          addSource={addSource}
          onOpenLibrary={onOpenLibrary}
          sentinelRef={sentinelRef}
          loadingMore={loadingMore}
          onSetConfirmingId={setConfirmingId}
          onHoverSource={onHoverSource}
          onSelectSource={onSelectSource}
          onToggleCompare={onToggleCompare}
          onRetryPending={onRetryPending}
          onDismissPending={onDismissPending}
          onSourceRemoved={onSourceRemoved}
        />

        {/* The panel takes pastes and drops anywhere; beside the chat it's full height, so the space below says so */}
        {wide && !empty && (
          <p className="shrink-0 border-t border-[var(--ws-line)] px-3 py-2 text-center text-[11px] text-[var(--ws-ink-faint)]">
            Paste (<kbd className="font-mono text-[10.5px] text-[var(--ws-ink-soft)]">{getPasteShortcut()}</kbd>) or drop files &amp; links
          </p>
        )}
      </div>
    </section>
  );
}

/**
 * The left of the session flow: the sources this session reads, in a panel beside the knowledge map.
 * Hovering one lights its concepts in the map; picking one narrows the map to it. Sources dropped here join the session.
 */
export default function FlowSources({
  rows,
  total,
  isLoading = false,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  litIds,
  citedIndex = NO_CITATIONS,
  selectedSourceId,
  comparedIds,
  onHoverSource,
  onSelectSource,
  onToggleCompare,
  addSource,
  onOpenLibrary,
  onRetryPending,
  onDismissPending,
  sessionId,
  onSourceRemoved,
  wide,
  fillHeight = false,
  collapsed = false,
  onToggleCollapse,
  history,
  historyExpanded,
  onToggleHistoryExpanded,
  onExpandToHistory,
  onExpandToSources,
}: Readonly<FlowSourcesProps>) {
  const { dragOver, dropHandlers } = useSourceDropHandlers(addSource);
  const [isHistoryOpen, toggleHistorySection] = useSectionToggle(historyExpanded, onToggleHistoryExpanded);
  const { empty, ingesting, count } = computeSourceSummary(rows, total);
  const historyCountLabel = formatHistoryCount(history);

  if (collapsed) {
    if (wide) {
      return (
        <CollapsedRailSidebar
          dragOver={dragOver}
          dropHandlers={dropHandlers}
          history={history}
          historyCountLabel={historyCountLabel}
          count={count}
          ingesting={ingesting}
          addSource={addSource}
          onOpenLibrary={onOpenLibrary}
          onToggleCollapse={onToggleCollapse}
          onExpandToHistory={onExpandToHistory}
          onExpandToSources={onExpandToSources}
        />
      );
    }
    return (
      <CompactCollapsedSidebar
        dragOver={dragOver}
        dropHandlers={dropHandlers}
        history={history}
        empty={empty}
        count={count}
        addSource={addSource}
        onOpenLibrary={onOpenLibrary}
        onToggleCollapse={onToggleCollapse}
        onExpandToHistory={onExpandToHistory}
        onExpandToSources={onExpandToSources}
      />
    );
  }

  return (
    <ExpandedSidebar
      rows={rows}
      isLoading={isLoading}
      empty={empty}
      count={count}
      hasMore={hasMore}
      loadingMore={loadingMore}
      onLoadMore={onLoadMore}
      litIds={litIds}
      citedIndex={citedIndex}
      selectedSourceId={selectedSourceId}
      comparedIds={comparedIds}
      onHoverSource={onHoverSource}
      onSelectSource={onSelectSource}
      onToggleCompare={onToggleCompare}
      addSource={addSource}
      onOpenLibrary={onOpenLibrary}
      onRetryPending={onRetryPending}
      onDismissPending={onDismissPending}
      sessionId={sessionId}
      onSourceRemoved={onSourceRemoved}
      wide={wide}
      fillHeight={fillHeight}
      dragOver={dragOver}
      dropHandlers={dropHandlers}
      history={history}
      historyCountLabel={historyCountLabel}
      isHistoryOpen={isHistoryOpen}
      onToggleHistory={toggleHistorySection}
      onToggleCollapse={onToggleCollapse}
    />
  );
}
