import type { ReactNode } from 'react';
import { Maximize2, Minimize2, Network, PanelRightClose, PanelRightOpen } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { AddSourceApi } from '../canvas/addSourceOptions';
import { useMediaQuery, type PagedSources } from '../useWorkspaceData';
import {
  CONTENT_TOP,
  DOCKED_QUERY,
  EDGE,
  GAP,
  PANEL_HEADER,
  PANEL_HEADER_HEIGHT,
  PANEL_TITLE,
  SOURCES_RAIL_WIDTH,
  SOURCES_WIDTH,
  STUDIO_EXPANDED_WIDTH,
  STUDIO_RAIL_WIDTH,
  STUDIO_WIDTH,
} from '../workspaceLayout';
import FlowSources, { type FlowRow, type SidebarHistoryProps } from './FlowSources';

export type StudioMode = 'normal' | 'collapsed' | 'expanded';

interface SessionFlowProps {
  rows: FlowRow[];
  /** How many sources the session holds, loaded or not. */
  totalSources: number;
  /** The session's source list, for loading its older pages as the column is scrolled. */
  moreSources: Pick<PagedSources, 'hasNextPage' | 'isFetchingNextPage' | 'fetchNextPage'>;
  /** Row ids lit: the hovered or selected source, and the sources of the picked concept. */
  litIds: Set<string>;
  /** The number the latest answer cites each source by, e.g. 2 for "[2]". */
  citedIndex: Map<string, number>;
  /** The center Chat window. */
  chat: ReactNode;
  /** The knowledge map (MapView), rendered inside the right-hand Studio panel. */
  map: ReactNode;
  /** Where the map puts its title, concept count, and scope reset: inside the Studio header. */
  headerSlot: (el: HTMLDivElement | null) => void;
  /** Where the map puts its controls and relationship filter: along the Studio panel's bottom edge. */
  dockSlot: (el: HTMLDivElement | null) => void;
  /** Where the map puts the picked concept's card: over the Studio panel's top left, under its header. */
  inspectorSlot: (el: HTMLDivElement | null) => void;
  /** Layout state of the right Studio panel: standard width, folded to its icon rail, or widened. */
  studioMode?: StudioMode;
  /** Toggles the right Studio panel between open and folded to its icon rail. */
  onToggleStudioCollapse?: () => void;
  /** Toggles the right Studio panel between standard and wide width. */
  onToggleStudioExpand?: () => void;
  /** Whether the left sidebar is folded to its icon rail. */
  sourcesCollapsed?: boolean;
  /** Toggles the left sidebar between expanded and folded. */
  onToggleSourcesCollapse?: () => void;
  /** Inline session history shown above Sources in the left sidebar. */
  history?: SidebarHistoryProps;
  /** Whether the inline History list is expanded vertically. */
  historyExpanded?: boolean;
  /** Toggles the inline History list vertically. */
  onToggleHistoryExpanded?: () => void;
  /** Expands a collapsed sidebar directly to History. */
  onExpandToHistory?: () => void;
  /** Expands a collapsed sidebar directly to Sources. */
  onExpandToSources?: () => void;
  selectedSourceId: string | null;
  comparedIds: Set<string>;
  onHoverSource: (id: string | null) => void;
  onSelectSource: (id: string | null) => void;
  onToggleCompare: (id: string) => void;
  addSource: AddSourceApi;
  /** Opens your library over the sources column, to add sources already in it. */
  onOpenLibrary?: () => void;
  onRetryPending: (tempId: string) => void;
  onDismissPending: (tempId: string) => void;
  sessionId: string | null;
  onSourceRemoved: (sourceId: string) => void;
}

function StudioCollapsedRail({ onExpand }: Readonly<{ onExpand: () => void }>) {
  return (
    <section
      aria-label="Studio"
      className="mindmap-panel-glass flex h-full w-full flex-col items-center overflow-hidden rounded-[20px]"
    >
      <div className="flex h-12 w-full shrink-0 items-center justify-center border-b border-[var(--ws-line)]">
        <button
          id="studio-rail-toggle"
          type="button"
          onClick={onExpand}
          aria-expanded={false}
          aria-label="Expand Studio"
          title="Expand Studio"
          className="ui-press grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[var(--ws-card-hover)] text-[var(--ws-ink)] ring-1 ring-[var(--ws-line)] hover:ring-[var(--ws-line-strong)] cursor-pointer"
        >
          <PanelRightOpen size={16} aria-hidden />
        </button>
      </div>
      <button
        type="button"
        onClick={onExpand}
        aria-label="Open Studio MapView"
        title="Open Studio"
        className="group flex min-h-0 w-full flex-1 flex-col items-center gap-3 py-3 hover:bg-[var(--ws-card-hover)] cursor-pointer"
      >
        <span
          aria-hidden
          className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-[var(--ws-ink-soft)] group-hover:text-[var(--ws-ink)]"
        >
          <Network size={16} />
        </span>
        <span
          aria-hidden
          className="min-h-0 overflow-hidden text-ellipsis whitespace-nowrap text-[12px] font-medium text-[var(--ws-ink-soft)] [writing-mode:vertical-rl] group-hover:text-[var(--ws-ink)]"
        >
          Studio · Map
        </span>
      </button>
    </section>
  );
}

/**
 * Three-column NotebookLM-inspired workspace layout:
 * - Left: compact Sources & History panel (collapsible to icon rail)
 * - Center: Chat window (primary focus)
 * - Right: Studio / Workspace panel showing the interactive MapView (expandable & collapsible to icon rail)
 */
export default function SessionFlow(props: Readonly<SessionFlowProps>) {
  const {
    rows,
    litIds,
    chat,
    map,
    headerSlot,
    dockSlot,
    inspectorSlot,
    studioMode = 'normal',
    onToggleStudioCollapse,
    onToggleStudioExpand,
  } = props;
  const studioCollapsed = studioMode === 'collapsed';
  const studioExpanded = studioMode === 'expanded';
  const wide = useMediaQuery('(min-width: 1024px)');
  const roomy = useMediaQuery(DOCKED_QUERY);

  const studio = (
    <div className={cn('relative min-h-0', wide ? 'h-full w-full' : 'h-[520px] shrink-0')}>
      {wide && studioCollapsed && onToggleStudioCollapse && (
        <StudioCollapsedRail onExpand={onToggleStudioCollapse} />
      )}
      <section
        aria-label="Studio"
        className={cn(
          'mindmap-panel-glass relative flex h-full min-h-0 flex-col overflow-hidden rounded-[20px]',
          wide && studioCollapsed && 'hidden'
        )}
      >
        <header className={cn(PANEL_HEADER, 'justify-between gap-2')}>
          <div className="flex min-w-0 items-center gap-2">
            <h2 className={PANEL_TITLE}>Studio</h2>
            <span className="shrink-0 rounded-full border border-[var(--ws-line)] bg-[var(--ws-card)] px-2 py-0.5 text-[11px] font-medium text-[var(--ws-ink-soft)]">
              Mind Maps
            </span>
          </div>
          <div
            ref={headerSlot}
            className="flex min-w-0 flex-1 items-center justify-end gap-1.5 overflow-hidden text-[12px]"
          />
          {wide && (
            <div className="-mr-1 flex shrink-0 items-center gap-0.5">
              {onToggleStudioExpand && (
                <button
                  type="button"
                  onClick={onToggleStudioExpand}
                  aria-label={studioExpanded ? 'Restore Studio width' : 'Expand Studio'}
                  title={studioExpanded ? 'Restore width' : 'Expand Studio'}
                  className="ui-press grid h-8 w-8 shrink-0 place-items-center rounded-full text-[var(--ws-ink-soft)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] cursor-pointer"
                >
                  {studioExpanded ? <Minimize2 size={14} aria-hidden /> : <Maximize2 size={14} aria-hidden />}
                </button>
              )}
              {onToggleStudioCollapse && (
                <button
                  id="studio-collapse-toggle"
                  type="button"
                  onClick={onToggleStudioCollapse}
                  aria-expanded={!studioCollapsed}
                  aria-label="Collapse Studio"
                  title="Collapse Studio"
                  className="ui-press grid h-8 w-8 shrink-0 place-items-center rounded-full text-[var(--ws-ink-soft)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] cursor-pointer"
                >
                  <PanelRightClose size={15} aria-hidden />
                </button>
              )}
            </div>
          )}
        </header>
        <div className="relative mx-2 mt-1 min-h-0 flex-1">{map}</div>
        <div
          ref={dockSlot}
          className="ws-motion shrink-0 px-3 pb-3 pt-2 empty:hidden"
        />
      </section>
      <div
        ref={inspectorSlot}
        className={cn(
          'glass absolute left-3 z-10 rounded-2xl border border-[var(--ws-line)] p-3 empty:hidden',
          wide && studioCollapsed && 'hidden'
        )}
        style={{
          top: PANEL_HEADER_HEIGHT + 12,
          width: `min(320px, calc(100% - ${GAP * 1.5}px))`,
        }}
      />
    </div>
  );

  const centerChat = (
    <section
      id="ws-window-copilot"
      aria-label="Research Chat"
      className={cn(
        'ws-panel-center relative flex min-h-0 flex-col overflow-hidden',
        wide ? 'h-full w-full' : 'min-h-[540px] flex-1'
      )}
    >
      {chat}
    </section>
  );

  const sources = (
    <FlowSources
      rows={rows}
      total={props.totalSources}
      hasMore={props.moreSources.hasNextPage}
      loadingMore={props.moreSources.isFetchingNextPage}
      onLoadMore={props.moreSources.fetchNextPage}
      litIds={litIds}
      citedIndex={props.citedIndex}
      selectedSourceId={props.selectedSourceId}
      comparedIds={props.comparedIds}
      onHoverSource={props.onHoverSource}
      onSelectSource={props.onSelectSource}
      onToggleCompare={props.onToggleCompare}
      addSource={props.addSource}
      onOpenLibrary={props.onOpenLibrary}
      onRetryPending={props.onRetryPending}
      onDismissPending={props.onDismissPending}
      sessionId={props.sessionId}
      onSourceRemoved={props.onSourceRemoved}
      wide={wide}
      collapsed={props.sourcesCollapsed}
      onToggleCollapse={props.onToggleSourcesCollapse}
      history={props.history}
      historyExpanded={props.historyExpanded}
      onToggleHistoryExpanded={props.onToggleHistoryExpanded}
      onExpandToHistory={props.onExpandToHistory}
      onExpandToSources={props.onExpandToSources}
    />
  );

  const inset = { padding: `${CONTENT_TOP}px ${EDGE}px ${EDGE}px` };

  if (!wide) {
    return (
      <div className="sidebar-scroll absolute inset-0 overflow-y-auto" style={inset}>
        <div className="relative flex min-h-full flex-col" style={{ gap: GAP }}>
          {sources}
          {centerChat}
          {studio}
        </div>
      </div>
    );
  }

  const sourcesWidth = props.sourcesCollapsed ? SOURCES_RAIL_WIDTH : roomy ? SOURCES_WIDTH : 252;
  let studioWidth = roomy ? STUDIO_WIDTH : 320;
  if (studioCollapsed) studioWidth = STUDIO_RAIL_WIDTH;
  else if (studioExpanded) studioWidth = roomy ? STUDIO_EXPANDED_WIDTH : 500;

  const columns = `${sourcesWidth}px minmax(0, 1fr) ${studioWidth}px`;
  return (
    <div className="absolute inset-0" style={inset}>
      <div
        className="ws-motion relative grid h-full transition-[grid-template-columns] duration-250 ease-[cubic-bezier(0.4,0,0.2,1)]"
        style={{ gap: GAP, gridTemplateColumns: columns }}
      >
        <div className="flex min-h-0 min-w-0 flex-col">{sources}</div>
        <div className="min-h-0 min-w-0">{centerChat}</div>
        <div className="min-h-0 min-w-0">{studio}</div>
      </div>
    </div>
  );
}
