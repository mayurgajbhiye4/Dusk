import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, ArrowRight, ChevronLeft, ChevronRight, ListTree, Loader2, MessageSquare, X } from 'lucide-react';
import type { Source } from '@/api/sources';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { introDelay } from '@/lib/motion';
import { cn } from '@/lib/utils';
import { KIND_META, getSourceKind, getSourceTitle, type SourceKind } from '../sourceMeta';
import { useMediaQuery, type WorkspaceGraph, type WorkspaceNode } from '../useWorkspaceData';
import { PANEL_COUNT } from '../workspaceLayout';
import { linksIn, type DropResult } from './addSourceOptions';
import {
  ALL_RELATIONS,
  SHARED_VIEW,
  buildView,
  countRelations,
  countShared,
  groupEntities,
  isConceptRelation,
  isSharedIn,
  prettyRelation,
  relationColor,
  scopeGraph,
  type RelationFilter,
  type MapScope,
  type NodeMark,
  type NodeShape,
} from './graphView';
import EntityNavigator from './EntityNavigator';
import { GROUP_ORDER, OTHER_TYPE, TYPE_PALETTE, groupOf, typeBucket } from './entityTypes';
import ConceptMap, { type MapNode } from './ConceptMap';
import { conceptCapacity, pickConcepts } from './conceptMapLayout';
import { buildMindMaps } from './mindMapBuilder';
import MindMapStudio from './MindMapStudio';
import RelationshipChips from './RelationshipChips';
import ShapeSwatch from './ShapeSwatch';
import type { EntityFocus } from './SourcesDock';

interface GraphCanvasProps {
  graph: WorkspaceGraph;
  sourcesById: Map<string, Source>;
  isAuthenticated: boolean;
  isLoading: boolean;
  isError: boolean;
  isFetching: boolean;
  onRetry: () => void;
  hoveredSourceId: string | null;
  selectedSourceId: string | null;
  selectedEntity: EntityFocus | null;
  onHoverSource: (id: string | null) => void;
  onSelectSource: (id: string | null) => void;
  onSelectEntity: (entity: EntityFocus | null) => void;
  onAsk: (prompt: string) => void;
  /** Triggered when clicking an entity pill in the Mind Map (sends/triggers sample prompt in Chat). */
  onTriggerMindMapPrompt?: (prompt: string) => void;
  /** Triggered when a Mind Map is opened from the Studio list (e.g., to expand the Studio panel). */
  onOpenMindMap?: () => void;
  /** A concept was picked on the map (not unpicked): the chat drafts a question about it. */
  onPickConcept?: (name: string) => void;
  onAddSource: () => void;
  /** What the map is about: the selected source, else the open session. Without one the map asks for one. */
  scope: MapScope | null;
  onOpenSources: () => void;
  onOpenSessions: () => void;
  /** Set while a source narrows an open session's map: widens it back to the session. */
  onBackToSession?: () => void;
  /** What the map shows: '*', Shared, or the relation types picked. */
  relationFilter: RelationFilter;
  onRelationFilterChange: (filter: RelationFilter) => void;
  /** Re-extracts typed, described relations from every source. */
  onRebuildRelations?: () => void;
  isRebuildingRelations?: boolean;
  rebuildError?: string | null;
  /** Rendered at the start of the header, e.g. a toggle for the sources drawer on small screens. */
  headerStart?: ReactNode;
  /** Shown in place of the map while it has nothing on it; defaults to a short note with an add-source button. */
  emptyState?: ReactNode;
  /** Board only: where the scope's caption and the bar of map controls and relationship chips go, under the board. */
  dockContainer?: HTMLElement | null;
  /** Makes the map a drop target for sources: links, text files or selected text. */
  onDropSources?: (data: DataTransfer) => DropResult;
  /** Ctrl/⌘ V outside a text field, or with the pointer over the map: adds the clipboard's links. */
  onPasteLinks?: (links: string[]) => void;
  /** Seconds until sources can be added again, while adding them is rate limited; 0 otherwise. */
  dropPausedFor?: number;
  /** The heading over the empty map while it takes drops. */
  dropHeading?: ReactNode;
  /**
   * Distance in px from each canvas edge to the part that windows floating over the map leave clear. The map
   * fills it, and the header, controls, inspector and empty state stay inside it.
   */
  safeArea?: SafeArea;
  /**
   * 'board' is the map in the middle of the session flow: just the cards in a box, still a drop target. Its
   * caption, controls and chips go to dockContainer, and the picked concept's card to inspectorContainer.
   */
  variant?: 'full' | 'board';
  /** Board only: the board's header, after its title: the concept count, and what the map is narrowed to with the way back. */
  headerContainer?: HTMLElement | null;
  /** Board only: where the picked concept's card goes. */
  inspectorContainer?: HTMLElement | null;
  /** Board only: shown in place of the cards while there's nothing to map. */
  boardEmpty?: ReactNode;
  /** Board only: shown along the top of a drawn map while something is being added to it. */
  boardActivity?: ReactNode;
  /** Board only: width at the map's right edge a window covers; the concepts fit into what's left in view. */
  insetRight?: number;
}

export interface SafeArea {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

const DEFAULT_SAFE_AREA: SafeArea = { top: 16, right: 16, bottom: 16, left: 16 };

type CanvasPalette = { accent: string; source: string };
type LegendShape = { label: string; shape: NodeShape; color: string };
type DropHandlers = {
  onDragEnter?: (e: DragEvent<HTMLDivElement>) => void;
  onDragOver?: (e: DragEvent<HTMLDivElement>) => void;
  onDragLeave?: (e: DragEvent<HTMLDivElement>) => void;
  onDrop?: (e: DragEvent<HTMLDivElement>) => void;
};

const CANVAS_PALETTE: CanvasPalette = { accent: '#d97757', source: '#f4f4f5' };

function useContainerSize(containerRef: RefObject<HTMLDivElement | null>) {
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const measure = () => {
      const width = Math.floor(el.clientWidth);
      const height = Math.floor(el.clientHeight);
      setSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
    };
    measure();
    const ro = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => requestAnimationFrame(measure), 90);
    });
    ro.observe(el);
    return () => {
      clearTimeout(timer);
      ro.disconnect();
    };
  }, [containerRef]);
  return size;
}

type DropFeedback =
  | { kind: 'idle' }
  | { kind: 'dragging' }
  | { kind: 'pasted'; note: string }
  | { kind: 'note'; note: string; durationMs: number };

const IDLE_DROP_FEEDBACK: DropFeedback = { kind: 'idle' };
const PASTE_RING_MS = 700;
const DROP_NOTE_MS = 4000;

function getDropStatus(feedback: DropFeedback, dropPausedFor: number): string | null {
  if (feedback.kind === 'dragging') {
    return dropPausedFor > 0 ? `Adding sources is paused for ${dropPausedFor}s` : 'Release to add it';
  }
  if (feedback.kind === 'pasted' || feedback.kind === 'note') return feedback.note;
  return null;
}

function handlePasteClipboard(
  e: ClipboardEvent,
  containerEl: HTMLDivElement | null,
  dropPausedFor: number,
  onPasteLinks: (links: string[]) => void,
  setFeedback: (next: DropFeedback) => void
) {
  if (document.querySelector('[role="dialog"]')) return;
  // A field keeps its own paste, unless the pointer is on the map: that's where the link is being aimed
  const typing = isTextField(e.target);
  if (typing && !containerEl?.matches(':hover')) return;
  const links = linksIn(e.clipboardData?.getData('text/plain') ?? '');
  if (links.length === 0) {
    if (!typing) setFeedback({ kind: 'note', note: 'Paste a link to add a source', durationMs: DROP_NOTE_MS });
    return;
  }
  e.preventDefault();
  if (dropPausedFor > 0) {
    setFeedback({ kind: 'note', note: `Adding sources is paused for ${dropPausedFor}s`, durationMs: DROP_NOTE_MS });
    return;
  }
  onPasteLinks(links);
  setFeedback({ kind: 'pasted', note: links.length === 1 ? 'Adding your link' : `Adding ${links.length} links` });
}

function handleDropEvent(
  e: DragEvent<HTMLDivElement>,
  dropPausedFor: number,
  onDropSources: ((data: DataTransfer) => DropResult) | undefined,
  setFeedback: (next: DropFeedback) => void
) {
  e.preventDefault();
  if (dropPausedFor > 0 || !onDropSources) {
    setFeedback(IDLE_DROP_FEEDBACK);
    return;
  }
  const { added, skipped } = onDropSources(e.dataTransfer);
  if (skipped <= 0) {
    setFeedback(IDLE_DROP_FEEDBACK);
    return;
  }
  setFeedback({
    kind: 'note',
    note:
      added > 0
        ? `Added ${added}, skipped ${skipped} that can't be read`
        : 'Drop a link, or a PDF, Word, text or Markdown file',
    durationMs: DROP_NOTE_MS,
  });
}

function handleDragOverEvent(
  e: DragEvent<HTMLDivElement>,
  dragOver: boolean,
  dropPausedFor: number,
  setFeedback: (next: DropFeedback) => void
) {
  if (!carriesSource(e.dataTransfer)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = dropPausedFor > 0 ? 'none' : 'copy';
  if (!dragOver) setFeedback({ kind: 'dragging' });
}

function createDropHandlers(
  canDrop: boolean,
  dragOver: boolean,
  dropPausedFor: number,
  onDropSources: ((data: DataTransfer) => DropResult) | undefined,
  setFeedback: (next: DropFeedback) => void
): DropHandlers {
  if (!canDrop) return {};
  return {
    onDragEnter: (e: DragEvent<HTMLDivElement>) => {
      if (!carriesSource(e.dataTransfer)) return;
      e.preventDefault();
      setFeedback({ kind: 'dragging' });
    },
    onDragOver: (e: DragEvent<HTMLDivElement>) => handleDragOverEvent(e, dragOver, dropPausedFor, setFeedback),
    onDragLeave: (e: DragEvent<HTMLDivElement>) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFeedback(IDLE_DROP_FEEDBACK);
    },
    onDrop: (e: DragEvent<HTMLDivElement>) => handleDropEvent(e, dropPausedFor, onDropSources, setFeedback),
  };
}

function useCanvasDropAndPaste(
  canDrop: boolean,
  containerRef: RefObject<HTMLDivElement | null>,
  dropPausedFor: number,
  onDropSources?: (data: DataTransfer) => DropResult,
  onPasteLinks?: (links: string[]) => void
) {
  const [feedback, setFeedback] = useState<DropFeedback>(IDLE_DROP_FEEDBACK);

  useEffect(() => {
    if (feedback.kind === 'pasted') {
      const t = setTimeout(
        () => setFeedback({ kind: 'note', note: feedback.note, durationMs: DROP_NOTE_MS - PASTE_RING_MS }),
        PASTE_RING_MS
      );
      return () => clearTimeout(t);
    }
    if (feedback.kind === 'note') {
      const t = setTimeout(() => setFeedback(IDLE_DROP_FEEDBACK), feedback.durationMs);
      return () => clearTimeout(t);
    }
  }, [feedback]);

  useEffect(() => {
    if (!canDrop || !onPasteLinks) return;
    const onPaste = (e: ClipboardEvent) =>
      handlePasteClipboard(e, containerRef.current, dropPausedFor, onPasteLinks, setFeedback);
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [canDrop, containerRef, dropPausedFor, onPasteLinks]);

  const dragOver = feedback.kind === 'dragging';
  const pasted = feedback.kind === 'pasted';
  const dropNote = feedback.kind === 'pasted' || feedback.kind === 'note' ? feedback.note : null;
  const dropStatus = getDropStatus(feedback, dropPausedFor);
  const dropHandlers = createDropHandlers(canDrop, dragOver, dropPausedFor, onDropSources, setFeedback);
  return { dragOver, pasted, dropNote, dropStatus, dropHandlers };
}

function resolveActiveFilter(
  relationFilter: RelationFilter,
  relationCounts: ReturnType<typeof countRelations>,
  sharedCount: number
): RelationFilter {
  if (relationFilter instanceof Set) {
    const available = new Set(relationCounts.types.map((t) => t.relationship));
    const kept = new Set([...relationFilter].filter((r) => available.has(r)));
    return kept.size > 0 ? kept : ALL_RELATIONS;
  }
  if (typeof relationFilter !== 'string') return ALL_RELATIONS;
  if (relationFilter === ALL_RELATIONS) return relationFilter;
  const chipAvailable =
    relationFilter === SHARED_VIEW ? sharedCount > 0 : relationCounts.types.some((t) => t.relationship === relationFilter);
  return chipAvailable ? relationFilter : ALL_RELATIONS;
}

function buildMapConcepts(nodes: WorkspaceNode[], scopeSourceIds?: ReadonlySet<string>): MapNode[] {
  return nodes
    .filter((n) => !n.isSource && !n.isUser)
    .map((n) => ({ ...n, shared: scopeSourceIds ? isSharedIn(n, scopeSourceIds) : false }));
}

function resolveSourceKind(sourcesById: Map<string, Source>, sourceId: string | undefined): SourceKind {
  const s = sourceId ? sourcesById.get(sourceId) : undefined;
  return s ? getSourceKind(s) : 'web';
}

function getNodeMark(n: WorkspaceNode): NodeMark {
  if (n.isUser) return { shape: 'circle', color: CANVAS_PALETTE.accent };
  if (n.isSource) return { shape: 'square', color: CANVAS_PALETTE.source };
  const bucket = typeBucket(n.type);
  return { shape: bucket.shape, color: bucket.color };
}

function getNodeTypeLabel(n: WorkspaceNode, kindOfSource: (id: string | undefined) => SourceKind): string {
  if (n.isUser) return 'You';
  if (n.isSource) return KIND_META[kindOfSource(n.id)].label;
  const label = typeBucket(n.type).label;
  return label === 'Other' ? n.type : label;
}

function computeFocusRoot(
  hoveredSourceId: string | null,
  selectedSourceId: string | null,
  selectedEntity: EntityFocus | null,
  hoverNodeId: string | null,
  shownIds: ReadonlySet<string>
): string | null {
  if (hoveredSourceId && shownIds.has(hoveredSourceId) && hoveredSourceId !== selectedSourceId) {
    return hoveredSourceId;
  }
  if (hoverNodeId) return hoverNodeId;
  if (selectedEntity && shownIds.has(selectedEntity.id)) return selectedEntity.id;
  return null;
}

function computeHighlight(focusRoot: string | null, links: ReadonlyArray<{ source: string; target: string }>): Set<string> | null {
  if (!focusRoot) return null;
  const set = new Set<string>([focusRoot]);
  for (const l of links) {
    if (l.source === focusRoot) set.add(l.target);
    else if (l.target === focusRoot) set.add(l.source);
  }
  return set;
}

function computeNextStepIndex(stepIndex: number, dir: 1 | -1, length: number): number {
  if (stepIndex < 0) return dir > 0 ? 0 : length - 1;
  return (stepIndex + dir + length) % length;
}

function applyNodeSelection(
  node: WorkspaceNode,
  toggle: boolean,
  selectedSourceId: string | null,
  selectedEntity: EntityFocus | null,
  onSelectSource: (id: string | null) => void,
  onSelectEntity: (entity: EntityFocus | null) => void
) {
  if (node.isUser) return;
  if (node.isSource) {
    onSelectEntity(null);
    onSelectSource(toggle && selectedSourceId === node.id ? null : node.id);
    return;
  }
  onSelectEntity(toggle && selectedEntity?.id === node.id ? null : { id: node.id, name: node.label, type: node.type });
}

function buildLegendShapes(nodes: WorkspaceNode[]): LegendShape[] {
  const presentTypes = new Set(nodes.filter((n) => !n.isSource && !n.isUser).map((n) => typeBucket(n.type).label));
  const hasSources = nodes.some((n) => n.isSource);
  return [
    ...(hasSources ? [{ label: 'Source', shape: 'square' as const, color: CANVAS_PALETTE.source }] : []),
    ...[...TYPE_PALETTE, OTHER_TYPE]
      .filter((t) => presentTypes.has(t.label))
      .map((t) => ({ label: t.label, shape: t.shape, color: t.color })),
  ];
}

function buildEntityRelations(
  entityNode: WorkspaceNode | undefined,
  links: WorkspaceGraph['links'],
  nodesById: Map<string, WorkspaceNode>
): EntityRelation[] {
  if (!entityNode) return [];
  return links
    .filter((l) => isConceptRelation(l.relationship) && (l.source === entityNode.id || l.target === entityNode.id))
    .map((l) => {
      const outgoing = l.source === entityNode.id;
      const other = nodesById.get(outgoing ? l.target : l.source);
      return other ? { outgoing, relationship: l.relationship, description: l.description, other } : null;
    })
    .filter((r): r is NonNullable<typeof r> => r !== null);
}

function resolveOverlay(
  params: Readonly<{
    isAuthenticated: boolean;
    isLoading: boolean;
    isError: boolean;
    graph: WorkspaceGraph;
    scope: MapScope | null;
    emptyState?: ReactNode;
    onRetry: () => void;
    onAddSource: () => void;
    onOpenSources: () => void;
    onOpenSessions: () => void;
  }>
): ReactNode {
  if (!params.isAuthenticated) {
    return (
      <CanvasMessage
        title="Sign in to build your knowledge map"
        body="Dusk maps the concepts in every source you add, and links the ones they share."
      />
    );
  }
  if (params.isLoading) return <LoadingNote label="Loading knowledge map" />;
  if (params.isError) {
    return (
      <CanvasMessage
        title="The knowledge map didn't load"
        body="The graph service may be offline. Your sources and chat still work."
        action={{ label: 'Try again', onClick: params.onRetry }}
      />
    );
  }
  if (params.graph.nodes.every((n) => n.isUser)) {
    return (
      params.emptyState ?? (
        <CanvasMessage
          title="Nothing mapped yet"
          body="Add a source and Dusk extracts the concepts it covers, and how they relate."
          action={{ label: 'Add a source', onClick: params.onAddSource }}
        />
      )
    );
  }
  if (!params.scope) {
    return (
      <CanvasMessage
        title="Pick a source or open a session"
        body="The map shows what one source, or one research session, covers: its concepts and how they relate."
        action={{ label: 'Browse sources', onClick: params.onOpenSources }}
        secondary={{ label: 'Open sessions', onClick: params.onOpenSessions }}
      />
    );
  }
  return null;
}

function resolveViewEmpty(
  params: Readonly<{
    overlay: ReactNode;
    scope: MapScope | null;
    boardNodesLength: number;
    activeFilter: RelationFilter;
    onAddSource: () => void;
    onRebuildRelations?: () => void;
    isRebuildingRelations: boolean;
  }>
): ReactNode {
  if (params.overlay || !params.scope || params.boardNodesLength > 0) return null;
  if (params.activeFilter !== ALL_RELATIONS) {
    return <CanvasMessage title="Nothing to show here" body="Pick another relationship." />;
  }
  if (params.scope.kind === 'session' && params.scope.sourceIds.size === 0) {
    return (
      <CanvasMessage
        title="No sources in this session yet"
        body="Add a source to this session and Dusk maps its concepts here."
        action={{ label: 'Add a source', onClick: params.onAddSource }}
      />
    );
  }
  if (params.isRebuildingRelations) {
    return <LoadingNote label="Building mind map…" />;
  }
  const rebuildAction = params.onRebuildRelations
    ? { label: 'Rebuild map', onClick: params.onRebuildRelations }
    : undefined;
  const unmapped = {
    source: "This source isn't mapped yet",
    compare: "These sources aren't mapped yet",
    session: "This session's sources aren't mapped yet",
  };
  return (
    <CanvasMessage
      title={unmapped[params.scope.kind]}
      body="Dusk may still be reading them, or they were added before concepts were extracted. Rebuild to re-read them."
      action={rebuildAction}
    />
  );
}

function resolveBoardNote(
  isLoading: boolean,
  isError: boolean,
  overlay: ReactNode,
  viewEmpty: ReactNode,
  boardEmpty: ReactNode,
  onRetry: () => void
): ReactNode {
  if (isLoading) return <LoadingNote label="Loading map" />;
  if (isError) {
    return (
      <CanvasMessage
        title="The map didn't load"
        body="Sources and chat still work."
        action={{ label: 'Try again', onClick: onRetry }}
      />
    );
  }
  if (overlay || viewEmpty) return boardEmpty ?? null;
  return null;
}

function shouldShowDropHeading(
  canDrop: boolean,
  dropStatus: string | null,
  overlay: ReactNode,
  isLoading: boolean,
  isError: boolean
): boolean {
  if (!canDrop) return false;
  if (dropStatus !== null) return true;
  return overlay !== null && !isLoading && !isError;
}

function getScopedGraph(graph: WorkspaceGraph, scope: MapScope | null) {
  return scope ? scopeGraph(graph, scope.sourceIds) : { nodes: [], links: [] };
}

function getSharedCount(nodes: WorkspaceNode[], scopeSourceIds?: ReadonlySet<string>): number {
  return scopeSourceIds ? countShared(nodes, scopeSourceIds) : 0;
}

function filterLinksByNodeIds<T extends { source: string; target: string }>(
  links: ReadonlyArray<T>,
  nodes: ReadonlyArray<{ id: string }>
): T[] {
  const ids = new Set(nodes.map((n) => n.id));
  return links.filter((l) => ids.has(l.source) && ids.has(l.target));
}

function computeVisibleWidth(variant: 'full' | 'board', width: number, insetRight: number): number {
  return variant === 'board' ? Math.max(Math.min(width, 320), width - insetRight) : width;
}

function getById<T>(map: Map<string, T>, id: string | null | undefined): T | undefined {
  return id ? map.get(id) : undefined;
}

function isSceneReady(overlay: ReactNode, size: { width: number; height: number }, boardNodesLength: number): boolean {
  return !overlay && size.width > 0 && size.height > 0 && boardNodesLength > 0;
}

function canShowRelationChips(overlay: ReactNode, scope: MapScope | null, scopedLinksLength: number): boolean {
  return Boolean(!overlay && scope && scopedLinksLength > 0);
}

function isConceptNode(node: WorkspaceNode): boolean {
  return !node.isSource && !node.isUser;
}

function resolveHoveredSourceId(node: MapNode | null): string | null {
  return node?.isSource ? node.id : null;
}

function findStepIndex(stepOrder: ReadonlyArray<WorkspaceNode>, selectedEntity: EntityFocus | null): number {
  return selectedEntity ? stepOrder.findIndex((n) => n.id === selectedEntity.id) : -1;
}

function useScopedGraphView(params: {
  graph: WorkspaceGraph;
  scope: MapScope | null;
  relationFilter: RelationFilter;
  variant: 'full' | 'board';
  size: { width: number; height: number };
  insetRight: number;
}) {
  const { graph, scope, relationFilter, variant, size, insetRight } = params;
  const nodesById = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph]);
  const scoped = useMemo(() => getScopedGraph(graph, scope), [graph, scope]);
  const relationCounts = useMemo(() => countRelations(scoped.links), [scoped]);
  const scopeSourceIds = scope?.sourceIds;
  const sharedCount = useMemo(() => getSharedCount(scoped.nodes, scopeSourceIds), [scoped, scopeSourceIds]);
  // A chip that has nothing to show in this scope (or lost it on refetch) falls back to '*'
  const activeFilter = useMemo<RelationFilter>(
    () => resolveActiveFilter(relationFilter, relationCounts, sharedCount),
    [relationFilter, relationCounts, sharedCount]
  );
  const shown = useMemo(() => buildView(scoped, activeFilter, scopeSourceIds), [scoped, activeFilter, scopeSourceIds]);
  // Sources are listed beside the map, with their concept counts, so the map holds only what they cover: every
  // source's concepts together. Their mentions go with them; hovering a source still lights its concepts through `highlight`.
  const concepts = useMemo<MapNode[]>(() => buildMapConcepts(shown.nodes, scopeSourceIds), [shown, scopeSourceIds]);
  const conceptLinks = useMemo(() => filterLinksByNodeIds(shown.links, concepts), [concepts, shown]);
  // A map only stays readable up to so many concepts for its size; past that it keeps the ones that matter most
  // and the entity list has the rest
  const visibleWidth = computeVisibleWidth(variant, size.width, insetRight);
  const capacity = conceptCapacity(visibleWidth, size.height);
  const boardNodes = useMemo(() => pickConcepts(concepts, conceptLinks, capacity), [concepts, conceptLinks, capacity]);
  const boardLinks = useMemo(() => filterLinksByNodeIds(conceptLinks, boardNodes), [boardNodes, conceptLinks]);
  const hiddenCount = concepts.length - boardNodes.length;
  const shownIds = useMemo(() => new Set(shown.nodes.map((n) => n.id)), [shown]);
  const entityCount = shown.nodes.filter((n) => !n.isUser).length;

  return {
    nodesById,
    scoped,
    relationCounts,
    sharedCount,
    activeFilter,
    shown,
    concepts,
    boardNodes,
    boardLinks,
    hiddenCount,
    shownIds,
    entityCount,
  };
}

function useGraphInteraction(params: {
  shownNodes: WorkspaceNode[];
  selectedSourceId: string | null;
  selectedEntity: EntityFocus | null;
  onHoverSource: (id: string | null) => void;
  onSelectSource: (id: string | null) => void;
  onSelectEntity: (entity: EntityFocus | null) => void;
  onPickConcept?: (name: string) => void;
}) {
  const { shownNodes, selectedSourceId, selectedEntity, onHoverSource, onSelectSource, onSelectEntity, onPickConcept } = params;
  const [hoverNodeId, setHoverNodeId] = useState<string | null>(null);
  const [entitiesOpen, setEntitiesOpen] = useState(false);

  const handleNodeHover = useCallback(
    (node: MapNode | null) => {
      setHoverNodeId(node?.id ?? null);
      onHoverSource(resolveHoveredSourceId(node));
    },
    [onHoverSource]
  );

  // Picking a source narrows the map to it; picking a concept opens it in the inspector
  const selectNode = useCallback(
    (node: WorkspaceNode, toggle: boolean) =>
      applyNodeSelection(node, toggle, selectedSourceId, selectedEntity, onSelectSource, onSelectEntity),
    [onSelectEntity, onSelectSource, selectedEntity, selectedSourceId]
  );

  // Picking a concept on the map also drafts a question about it in the chat; clicking it again just lets go
  const handleNodeClick = useCallback(
    (node: MapNode) => {
      const picking = isConceptNode(node) && selectedEntity?.id !== node.id;
      selectNode(node, true);
      if (picking) onPickConcept?.(node.label);
    },
    [onPickConcept, selectNode, selectedEntity]
  );

  // Picking a concept from the list drafts a question about it too, as on the map; a source just narrows the map
  const selectFromList = useCallback(
    (node: WorkspaceNode) => {
      selectNode(node, false);
      if (isConceptNode(node)) onPickConcept?.(node.label);
    },
    [onPickConcept, selectNode]
  );

  const stepOrder = useMemo(
    () => groupEntities(shownNodes.filter((n) => !n.isSource), '', null, groupOf, GROUP_ORDER).flatMap((g) => g.nodes),
    [shownNodes]
  );
  const stepIndex = findStepIndex(stepOrder, selectedEntity);
  const step = useCallback(
    (dir: 1 | -1) => {
      if (stepOrder.length === 0) return;
      const next = computeNextStepIndex(stepIndex, dir, stepOrder.length);
      selectNode(stepOrder[next]!, false);
    },
    [selectNode, stepIndex, stepOrder]
  );

  // The list unmounts when it closes, so its last hovered row has to let go of the map here
  const toggleEntities = (open: boolean) => {
    setEntitiesOpen(open);
    if (!open) setHoverNodeId(null);
  };

  // Clicking empty space lets go of the concept, never of the scope
  const clearEntity = useCallback(() => onSelectEntity(null), [onSelectEntity]);

  return {
    hoverNodeId,
    setHoverNodeId,
    entitiesOpen,
    toggleEntities,
    handleNodeHover,
    selectNode,
    handleNodeClick,
    selectFromList,
    stepOrder,
    stepIndex,
    step,
    clearEntity,
  };
}

export default function GraphCanvas({
  graph,
  sourcesById,
  isAuthenticated,
  isLoading,
  isError,
  isFetching,
  onRetry,
  hoveredSourceId,
  selectedSourceId,
  selectedEntity,
  onHoverSource,
  onSelectSource,
  onSelectEntity,
  onAsk,
  onTriggerMindMapPrompt,
  onOpenMindMap,
  onPickConcept,
  onAddSource,
  scope,
  onOpenSources,
  onOpenSessions,
  onBackToSession,
  relationFilter,
  onRelationFilterChange,
  onRebuildRelations,
  isRebuildingRelations = false,
  rebuildError = null,
  headerStart,
  emptyState,
  safeArea = DEFAULT_SAFE_AREA,
  dockContainer = null,
  headerContainer = null,
  inspectorContainer = null,
  onDropSources,
  onPasteLinks,
  dropPausedFor = 0,
  dropHeading = 'Drop your source here',
  variant = 'full',
  boardEmpty,
  boardActivity,
  insetRight = 0,
}: Readonly<GraphCanvasProps>) {
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');

  // ── Sizing (debounced so window resizes don't thrash the renderer) ──
  const containerRef = useRef<HTMLDivElement | null>(null);
  const size = useContainerSize(containerRef);

  // Something being dragged over the map, a note after a drop or paste, and the ring that answers a paste
  const canDrop = isAuthenticated && Boolean(onDropSources);
  const { dragOver, pasted, dropNote, dropStatus, dropHandlers } = useCanvasDropAndPaste(
    canDrop,
    containerRef,
    dropPausedFor,
    onDropSources,
    onPasteLinks
  );

  // ── What's on the map: the scope's part of the graph, filtered by the picked relationship ──
  const {
    nodesById,
    scoped,
    relationCounts,
    sharedCount,
    activeFilter,
    shown,
    concepts,
    boardNodes,
    boardLinks,
    shownIds,
    entityCount,
  } = useScopedGraphView({ graph, scope, relationFilter, variant, size, insetRight });

  const kindOfSource = useCallback((sourceId: string | undefined): SourceKind => resolveSourceKind(sourcesById, sourceId), [sourcesById]);
  // Sources are squares in ink, you are a orange circle, and concepts take their type's figure and color
  const nodeStyle = useCallback((n: WorkspaceNode): NodeMark => getNodeMark(n), []);
  const typeLabel = useCallback((n: WorkspaceNode) => getNodeTypeLabel(n, kindOfSource), [kindOfSource]);

  const {
    hoverNodeId,
    setHoverNodeId,
    entitiesOpen,
    toggleEntities,
    handleNodeHover,
    selectNode,
    handleNodeClick,
    selectFromList,
    stepOrder,
    stepIndex,
    step,
    clearEntity,
  } = useGraphInteraction({
    shownNodes: shown.nodes,
    selectedSourceId,
    selectedEntity,
    onHoverSource,
    onSelectSource,
    onSelectEntity,
    onPickConcept,
  });

  // ── Highlight: dock/chat hover beats map hover beats the selected concept. The selected source is the scope
  // itself, so it frames the map rather than highlighting within it. ──
  const focusRoot = computeFocusRoot(hoveredSourceId, selectedSourceId, selectedEntity, hoverNodeId, shownIds);
  // Neighbours along what's on screen, so a relationship chip highlights its own edges
  const highlight = useMemo(() => computeHighlight(focusRoot, shown.links), [focusRoot, shown]);
  const selectionId = selectedEntity?.id ?? null;

  // Each type's shape in its color
  const legendShapes = useMemo(() => buildLegendShapes(shown.nodes), [shown]);

  const selectedSourceNode = getById(nodesById, selectedSourceId);
  const selectedSource = getById(sourcesById, selectedSourceId);
  const entityNode = getById(nodesById, selectedEntity?.id);
  const entityRelations = useMemo(() => buildEntityRelations(entityNode, graph.links, nodesById), [entityNode, graph, nodesById]);

  const overlay = resolveOverlay({
    isAuthenticated,
    isLoading,
    isError,
    graph,
    scope,
    emptyState,
    onRetry,
    onAddSource,
    onOpenSources,
    onOpenSessions,
  });
  const viewEmpty = resolveViewEmpty({
    overlay,
    scope,
    boardNodesLength: boardNodes.length,
    activeFilter,
    onAddSource,
    onRebuildRelations,
    isRebuildingRelations,
  });

  const showDropHeading = shouldShowDropHeading(canDrop, dropStatus, overlay, isLoading, isError);
  const hasScene = isSceneReady(overlay, size, boardNodes.length);

  const relationChipsProps = {
    visible: canShowRelationChips(overlay, scope, scoped.links.length),
    counts: relationCounts,
    sharedCount,
    value: activeFilter,
    onChange: onRelationFilterChange,
    onRebuild: onRebuildRelations,
    isRebuilding: isRebuildingRelations,
    rebuildError,
  };

  // The picked concept's card: over the full map, or in inspectorContainer, a card over the board's corner
  const entityInspector = buildEntityInspector({
    overlay,
    entityNode,
    selectedEntity,
    nodeStyle,
    typeLabel,
    sourcesById,
    entityRelations,
    stepIndex,
    stepOrderLength: stepOrder.length,
    step,
    selectNode,
    onSelectEntity,
    onSelectSource,
  });

  const mindMaps = useMemo(
    () => (variant === 'board' ? buildMindMaps(scoped.nodes, shown.links, scoped.links, sourcesById) : []),
    [variant, scoped.nodes, shown.links, scoped.links, sourcesById]
  );

  const selectConceptById = useCallback(
    (entityId: string) => {
      const node = nodesById.get(entityId);
      if (node) selectNode(node, false);
    },
    [nodesById, selectNode]
  );

  const mapInsetRight = variant === 'board' ? insetRight : 0;
  const scene =
    variant === 'board'
      ? !overlay && mindMaps.length > 0 && (
          <MindMapStudio
            mindMaps={mindMaps}
            selectedEntityId={selectionId}
            onSelectConcept={selectConceptById}
            onSelectSource={(id) => onSelectSource(id)}
            onAskAboutMap={onAsk}
            onTriggerPrompt={onTriggerMindMapPrompt ?? onAsk}
            onOpenMap={onOpenMindMap}
          />
        )
      : hasScene && (
          <ConceptMap
            width={size.width}
            height={size.height}
            nodes={boardNodes}
            links={boardLinks}
            nodeMark={nodeStyle}
            typeLabel={typeLabel}
            highlight={highlight}
            focusRoot={focusRoot}
            selectionId={selectionId}
            reducedMotion={reducedMotion}
            insetRight={mapInsetRight}
            onNodeHover={handleNodeHover}
            onNodeClick={handleNodeClick}
            onBackgroundClick={clearEntity}
          />
        );

  if (variant === 'board') {
    const boardNote =
      !overlay && mindMaps.length === 0 && concepts.length > 0
        ? isRebuildingRelations
          ? <LoadingNote label="Building mind map…" />
          : (
              <CanvasMessage
                title="No mind maps for this filter"
                body="Try selecting All relations below, or rebuild relations to extract connections between concepts."
                action={
                  onRebuildRelations
                    ? { label: 'Rebuild relations', onClick: onRebuildRelations }
                    : undefined
                }
              />
            )
        : resolveBoardNote(isLoading, isError, overlay, viewEmpty, boardEmpty, onRetry);
    return (
      <BoardVariantView
        containerRef={containerRef}
        dropHandlers={dropHandlers}
        scene={scene}
        hasScene={!overlay && (mindMaps.length > 0 || concepts.length > 0)}
        conceptsLength={concepts.length}
        boardNote={boardNote}
        boardActivity={boardActivity}
        dragOver={dragOver}
        pasted={pasted}
        dropNote={dropNote}
        canDrop={canDrop}
        dropStatus={dropStatus}
        headerContainer={headerContainer}
        dockContainer={dockContainer}
        inspectorContainer={inspectorContainer}
        overlay={overlay}
        scope={scope}
        isFetching={isFetching}
        isLoading={isLoading}
        onBackToSession={onBackToSession}
        onSelectSource={onSelectSource}
        entityCount={entityCount}
        entitiesOpen={entitiesOpen}
        toggleEntities={toggleEntities}
        shownNodes={shown.nodes}
        nodeStyle={nodeStyle}
        selectionId={selectionId}
        selectedSourceId={selectedSourceId}
        setHoverNodeId={setHoverNodeId}
        selectFromList={selectFromList}
        relationChipsProps={relationChipsProps}
        entityInspector={entityInspector}
        entityNodeId={entityNode?.id}
      />
    );
  }

  return (
    <FullVariantView
      containerRef={containerRef}
      safeArea={safeArea}
      dropHandlers={dropHandlers}
      scene={scene}
      showDropHeading={showDropHeading}
      dropStatus={dropStatus}
      dropHeading={dropHeading}
      canDrop={canDrop}
      overlay={overlay}
      viewEmpty={viewEmpty}
      dragOver={dragOver}
      headerStart={headerStart}
      scope={scope}
      isFetching={isFetching}
      isLoading={isLoading}
      onBackToSession={onBackToSession}
      onSelectSource={onSelectSource}
      relationChipsProps={relationChipsProps}
      entityInspector={entityInspector}
      entityNode={entityNode}
      selectedSourceNode={selectedSourceNode}
      selectedSource={selectedSource}
      kindOfSource={kindOfSource}
      nodeStyle={nodeStyle}
      entitiesBySource={graph.entitiesBySource}
      onAsk={onAsk}
      legendShapes={legendShapes}
      hasScene={hasScene}
    />
  );
}

function buildEntityInspector(
  params: Readonly<{
    overlay: ReactNode;
    entityNode: WorkspaceNode | undefined;
    selectedEntity: EntityFocus | null;
    nodeStyle: (n: WorkspaceNode) => NodeMark;
    typeLabel: (n: WorkspaceNode) => string;
    sourcesById: Map<string, Source>;
    entityRelations: EntityRelation[];
    stepIndex: number;
    stepOrderLength: number;
    step: (dir: 1 | -1) => void;
    selectNode: (node: WorkspaceNode, toggle: boolean) => void;
    onSelectEntity: (entity: EntityFocus | null) => void;
    onSelectSource: (id: string | null) => void;
  }>
): ReactNode {
  if (params.overlay || !params.entityNode || !params.selectedEntity) return null;
  const node = params.entityNode;
  const stepProp =
    params.stepIndex >= 0 && params.stepOrderLength > 1
      ? { index: params.stepIndex, total: params.stepOrderLength, go: params.step }
      : undefined;
  return (
    <EntityInspector
      node={node}
      mark={params.nodeStyle(node)}
      typeLabel={params.typeLabel(node)}
      sources={node.sourceIds.map((id) => params.sourcesById.get(id)).filter((s): s is Source => Boolean(s))}
      relations={params.entityRelations}
      step={stepProp}
      onSelectNode={(n) => params.selectNode(n, false)}
      onSelectSource={(id) => {
        params.onSelectEntity(null);
        params.onSelectSource(id);
      }}
      onClose={() => params.onSelectEntity(null)}
    />
  );
}

interface ScopedRelationChipsProps {
  visible: boolean;
  className: string;
  leading?: ReactNode;
  counts: ReturnType<typeof countRelations>;
  sharedCount: number;
  value: RelationFilter;
  onChange: (filter: RelationFilter) => void;
  onRebuild?: () => void;
  isRebuilding: boolean;
  rebuildError: string | null;
}

function ScopedRelationChips({ visible, ...rest }: Readonly<ScopedRelationChipsProps>) {
  if (!visible) return null;
  return <RelationshipChips {...rest} />;
}

// Shape and color are the entity type; it sits in the safe area's corner, or in legendContainer
function MapLegend({ shapes, className }: Readonly<{ shapes: LegendShape[]; className: string }>) {
  return (
    <fieldset
      aria-label="Map legend"
      className={cn(
        'pointer-events-auto m-0 hidden flex-col gap-1.5 rounded-4xl border border-[var(--ws-line)] glass px-3.5 py-2 sm:flex',
        className
      )}
    >
      <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1">
        {shapes.map((item) => (
          <span key={item.label} className="flex items-center gap-1.5 text-[12px] text-[var(--ws-ink-soft)]">
            <ShapeSwatch shape={item.shape} color={item.color} />
            {item.label}
          </span>
        ))}
        <span className="flex items-center gap-1.5 text-[12px] text-[var(--ws-ink-soft)]" title="Concepts mentioned by more than one source">
          <span className="h-2.5 w-2.5 rounded-full border border-dashed border-[var(--ws-ink-soft)]" />
          <span>Shared</span>
        </span>
      </div>
    </fieldset>
  );
}

// What the map is about, and the way back out of a source to its session
function ScopeTitle({
  scope,
  overlay,
  isFetching,
  isLoading,
  className,
}: Readonly<{
  scope: MapScope | null;
  overlay: ReactNode;
  isFetching: boolean;
  isLoading: boolean;
  className?: string;
}>) {
  return (
    <div className={cn('min-w-0', className)}>
      <h2 className="flex min-w-0 items-center gap-2 text-[15px] font-semibold tracking-tight">
        {scope && !overlay ? (
          <span className="truncate" title={scope.title}>{scope.title}</span>
        ) : (
          'Knowledge map'
        )}
        {isFetching && !isLoading && <Loader2 size={13} className="shrink-0 animate-spin text-[var(--ws-ink-faint)]" aria-label="Refreshing" />}
      </h2>
    </div>
  );
}

function ScopeBackButton({
  overlay,
  scope,
  onBackToSession,
  onSelectSource,
  className,
}: Readonly<{
  overlay: ReactNode;
  scope: MapScope | null;
  onBackToSession?: () => void;
  onSelectSource: (id: string | null) => void;
  className: string;
}>) {
  if (overlay || !scope || scope.kind === 'session') return null;
  return (
    <button
      type="button"
      onClick={onBackToSession ?? (() => onSelectSource(null))}
      className={cn(
        'ui-press pointer-events-auto flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--ws-line)] font-medium text-[var(--ws-ink)] hover:border-[var(--ws-line-strong)] cursor-pointer glass',
        className
      )}
    >
      {onBackToSession ? (
        <>
          <ArrowLeft size={14} /> Back to session
        </>
      ) : (
        <>
          <X size={14} /> Close
        </>
      )}
    </button>
  );
}

function BoardMapControls({
  hasScene,
  entityCount,
  entitiesOpen,
  toggleEntities,
  shownNodes,
  nodeStyle,
  selectedId,
  setHoverNodeId,
  selectFromList,
}: Readonly<{
  hasScene: boolean;
  entityCount: number;
  entitiesOpen: boolean;
  toggleEntities: (open: boolean) => void;
  shownNodes: WorkspaceNode[];
  nodeStyle: (n: WorkspaceNode) => NodeMark;
  selectedId: string | null;
  setHoverNodeId: (id: string | null) => void;
  selectFromList: (node: WorkspaceNode) => void;
}>) {
  if (!hasScene) return null;
  // The entity list leads the bar of chips; its type pills, each with its figure, double as the legend
  return (
    <>
      {entityCount > 0 && (
        <Popover open={entitiesOpen} onOpenChange={toggleEntities}>
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label="List of concepts"
              title="Every concept on the map"
              className="ui-press flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[12.5px] font-normal text-[var(--ws-ink-soft)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] data-[state=open]:bg-[var(--ws-card-hover)] data-[state=open]:text-[var(--ws-ink)] cursor-pointer"
            >
              <ListTree size={14} aria-hidden />
              {/* The count is in the board's header; this just opens the list */}
              <span className="hidden xl:inline">Concepts</span>
            </button>
          </PopoverTrigger>
          <PopoverContent side="top" align="start" sideOffset={12} className="font-ui flex h-[min(440px,60vh)] w-80 flex-col p-3 text-[var(--ws-ink)]">
            <EntityNavigator
              nodes={shownNodes}
              markOf={nodeStyle}
              selectedId={selectedId}
              onHover={setHoverNodeId}
              onSelect={(n) => {
                selectFromList(n);
                toggleEntities(false);
              }}
              bare
            />
          </PopoverContent>
        </Popover>
      )}
      <span className="mx-0.5 hidden h-5 w-px shrink-0 bg-[var(--ws-line)] lg:block" aria-hidden />
    </>
  );
}

function BoardHeaderPortal({
  headerContainer,
  overlay,
  scope,
  conceptsLength,
  isFetching,
  isLoading,
  onBackToSession,
  onSelectSource,
}: Readonly<{
  headerContainer: HTMLElement | null;
  overlay: ReactNode;
  scope: MapScope | null;
  conceptsLength: number;
  isFetching: boolean;
  isLoading: boolean;
  onBackToSession?: () => void;
  onSelectSource: (id: string | null) => void;
}>) {
  if (!headerContainer || overlay || !scope) return null;
  const conceptWord = conceptsLength === 1 ? 'concept' : 'concepts';
  const resetLabel = onBackToSession ? 'All session' : 'Clear';
  const resetAriaLabel = onBackToSession ? 'Back to the whole session' : 'Close';
  const onReset = onBackToSession ?? (() => onSelectSource(null));
  return createPortal(
    <>
      {conceptsLength > 0 && (
        <span className={PANEL_COUNT}>
          {conceptsLength} {conceptWord}
        </span>
      )}
      {isFetching && !isLoading && (
        <Loader2 size={13} className="shrink-0 animate-spin text-[var(--ws-ink-faint)]" aria-label="Refreshing" />
      )}
      {scope.kind !== 'session' && <ScopeReset label={resetLabel} ariaLabel={resetAriaLabel} onBack={onReset} />}
    </>,
    headerContainer
  );
}

function BoardStatusOverlays({
  boardNote,
  dragOver,
  pasted,
  dropNote,
  canDrop,
  dropStatus,
}: Readonly<{
  boardNote: ReactNode;
  dragOver: boolean;
  pasted: boolean;
  dropNote: string | null;
  canDrop: boolean;
  dropStatus: string | null;
}>) {
  return (
    <>
      {boardNote && <div className="absolute inset-0 grid place-items-center p-10 text-center">{boardNote}</div>}
      {(dragOver || pasted) && (
        <div
          className="pointer-events-none absolute inset-2 z-10 rounded-4xl border-2 border-dashed border-[var(--ws-accent)] bg-[var(--ws-accent-wash)] opacity-80 animate-in fade-in-0 duration-200"
          aria-hidden
        />
      )}
      {dropNote && (
        <div className="pointer-events-none absolute inset-x-[12%] bottom-[10%] z-10 flex justify-center" aria-hidden>
          <p className="ui-in-up rounded-lg border border-[var(--ws-line)] glass px-3 py-1.5 text-center text-[12.5px] leading-snug text-[var(--ws-ink)]">
            {dropNote}
          </p>
        </div>
      )}
      {canDrop && <p className="sr-only" aria-live="polite">{dropStatus}</p>}
    </>
  );
}

interface BoardVariantViewProps {
  containerRef: RefObject<HTMLDivElement>;
  dropHandlers: DropHandlers;
  scene: ReactNode;
  hasScene: boolean;
  conceptsLength: number;
  boardNote: ReactNode;
  boardActivity?: ReactNode;
  dragOver: boolean;
  pasted: boolean;
  dropNote: string | null;
  canDrop: boolean;
  dropStatus: string | null;
  headerContainer: HTMLElement | null;
  dockContainer: HTMLElement | null;
  inspectorContainer: HTMLElement | null;
  overlay: ReactNode;
  scope: MapScope | null;
  isFetching: boolean;
  isLoading: boolean;
  onBackToSession?: () => void;
  onSelectSource: (id: string | null) => void;
  entityCount: number;
  entitiesOpen: boolean;
  toggleEntities: (open: boolean) => void;
  shownNodes: WorkspaceNode[];
  nodeStyle: (n: WorkspaceNode) => NodeMark;
  selectionId: string | null;
  selectedSourceId: string | null;
  setHoverNodeId: (id: string | null) => void;
  selectFromList: (node: WorkspaceNode) => void;
  relationChipsProps: Omit<ScopedRelationChipsProps, 'className' | 'leading'>;
  entityInspector: ReactNode;
  entityNodeId?: string;
}

function BoardVariantView({
  containerRef,
  dropHandlers,
  scene,
  hasScene,
  conceptsLength,
  boardNote,
  boardActivity,
  dragOver,
  pasted,
  dropNote,
  canDrop,
  dropStatus,
  headerContainer,
  dockContainer,
  inspectorContainer,
  overlay,
  scope,
  isFetching,
  isLoading,
  onBackToSession,
  onSelectSource,
  entityCount,
  entitiesOpen,
  toggleEntities,
  shownNodes,
  nodeStyle,
  selectionId,
  selectedSourceId,
  setHoverNodeId,
  selectFromList,
  relationChipsProps,
  entityInspector,
  entityNodeId,
}: Readonly<BoardVariantViewProps>) {
  const mapControls = (
    <BoardMapControls
      hasScene={hasScene}
      entityCount={entityCount}
      entitiesOpen={entitiesOpen}
      toggleEntities={toggleEntities}
      shownNodes={shownNodes}
      nodeStyle={nodeStyle}
      selectedId={selectionId ?? selectedSourceId}
      setHoverNodeId={setHoverNodeId}
      selectFromList={selectFromList}
    />
  );

  return (
    <section aria-label="Knowledge map" className="font-ui relative h-full w-full overflow-hidden text-[var(--ws-ink)]">
      <div ref={containerRef} className="absolute inset-0 flex flex-col" {...dropHandlers}>
        {!boardNote && boardActivity && (
          <div className="pointer-events-none flex shrink-0 justify-center px-1.5 pb-1 pt-1.5 empty:hidden">
            {boardActivity}
          </div>
        )}
        <div className="relative min-h-0 flex-1">{scene}</div>
        <BoardStatusOverlays
          boardNote={boardNote}
          dragOver={dragOver}
          pasted={pasted}
          dropNote={dropNote}
          canDrop={canDrop}
          dropStatus={dropStatus}
        />
      </div>
      {/* Centered serif title and concept count in the board's top bar, with a reset pill on the right when narrowed */}
      <BoardHeaderPortal
        headerContainer={headerContainer}
        overlay={overlay}
        scope={scope}
        conceptsLength={conceptsLength}
        isFetching={isFetching}
        isLoading={isLoading}
        onBackToSession={onBackToSession}
        onSelectSource={onSelectSource}
      />
      {dockContainer &&
        !overlay &&
        scope &&
        createPortal(<ScopedRelationChips {...relationChipsProps} className="w-full" leading={mapControls} />, dockContainer)}
      {inspectorContainer &&
        entityInspector &&
        createPortal(
          // Keyed by concept, so stepping to another one arrives like a fresh pick
          <section
            key={entityNodeId}
            aria-label="Selected concept"
            // Grows with its text, but leaves most of the map in view however long that gets
            className="ui-in-up sidebar-scroll @container max-h-[40vh] overflow-y-auto overflow-x-hidden"
          >
            {entityInspector}
          </section>,
          inspectorContainer
        )}
    </section>
  );
}

function FullInspectorPanel({
  overlay,
  entityInspector,
  entityNode,
  selectedSourceNode,
  selectedSource,
  kindOfSource,
  nodeStyle,
  entitiesBySource,
  onAsk,
  onSelectSource,
}: Readonly<{
  overlay: ReactNode;
  entityInspector: ReactNode;
  entityNode: WorkspaceNode | undefined;
  selectedSourceNode: WorkspaceNode | undefined;
  selectedSource: Source | undefined;
  kindOfSource: (id: string | undefined) => SourceKind;
  nodeStyle: (n: WorkspaceNode) => NodeMark;
  entitiesBySource: WorkspaceGraph['entitiesBySource'];
  onAsk: (prompt: string) => void;
  onSelectSource: (id: string | null) => void;
}>) {
  if (overlay || (!entityNode && !selectedSourceNode)) return null;
  const fallbackTitle = selectedSourceNode?.label ?? '';
  const sourceTitle = selectedSource ? getSourceTitle(selectedSource) : fallbackTitle;
  let content: ReactNode = entityInspector;
  if (!content && selectedSourceNode) {
    content = (
      <SourceInspector
        title={sourceTitle}
        kind={kindOfSource(selectedSourceNode.id)}
        mark={nodeStyle(selectedSourceNode)}
        conceptCount={entitiesBySource.get(selectedSourceNode.id)?.size ?? 0}
        onAsk={() => onAsk(`Summarize the key ideas in "${sourceTitle}" and how they relate to my other sources.`)}
        onClose={() => onSelectSource(null)}
      />
    );
  }
  return (
    <div className="pointer-events-auto absolute right-0 top-14 max-h-[calc(100%-8.5rem)] w-[min(320px,100%)] overflow-y-auto rounded-4xl border border-[var(--ws-line)] glass p-4">
      {content}
    </div>
  );
}

interface FullVariantViewProps {
  containerRef: RefObject<HTMLDivElement>;
  safeArea: SafeArea;
  dropHandlers: DropHandlers;
  scene: ReactNode;
  showDropHeading: boolean;
  dropStatus: string | null;
  dropHeading: ReactNode;
  canDrop: boolean;
  overlay: ReactNode;
  viewEmpty: ReactNode;
  dragOver: boolean;
  headerStart?: ReactNode;
  scope: MapScope | null;
  isFetching: boolean;
  isLoading: boolean;
  onBackToSession?: () => void;
  onSelectSource: (id: string | null) => void;
  relationChipsProps: Omit<ScopedRelationChipsProps, 'className' | 'leading'>;
  entityInspector: ReactNode;
  entityNode: WorkspaceNode | undefined;
  selectedSourceNode: WorkspaceNode | undefined;
  selectedSource: Source | undefined;
  kindOfSource: (id: string | undefined) => SourceKind;
  nodeStyle: (n: WorkspaceNode) => NodeMark;
  entitiesBySource: WorkspaceGraph['entitiesBySource'];
  onAsk: (prompt: string) => void;
  legendShapes: LegendShape[];
  hasScene: boolean;
}

function FullVariantView({
  containerRef,
  safeArea,
  dropHandlers,
  scene,
  showDropHeading,
  dropStatus,
  dropHeading,
  canDrop,
  overlay,
  viewEmpty,
  dragOver,
  headerStart,
  scope,
  isFetching,
  isLoading,
  onBackToSession,
  onSelectSource,
  relationChipsProps,
  entityInspector,
  entityNode,
  selectedSourceNode,
  selectedSource,
  kindOfSource,
  nodeStyle,
  entitiesBySource,
  onAsk,
  legendShapes,
  hasScene,
}: Readonly<FullVariantViewProps>) {
  return (
    <section aria-label="Knowledge map" className="font-ui relative h-full min-h-0 overflow-hidden text-[var(--ws-ink)]">
      {/* The map fills the part of the screen the floating windows leave clear */}
      <div
        ref={containerRef}
        className="absolute overflow-hidden rounded-4xl transition-[top,right,bottom,left] duration-300 ease-[var(--ui-ease)] motion-reduce:transition-none"
        style={safeArea}
        {...dropHandlers}
      >
        {scene}
        {showDropHeading && <DropHeading>{dropStatus ?? dropHeading}</DropHeading>}
        {canDrop && <p className="sr-only" aria-live="polite">{dropStatus}</p>}
        {(overlay || viewEmpty) && (
          <div className="@container pointer-events-none absolute inset-0 grid place-items-center px-6 pb-6 pt-24 text-center">
            <div className="pointer-events-auto flex w-full justify-center">{overlay ?? viewEmpty}</div>
          </div>
        )}
        {dragOver && (
          <div
            className="pointer-events-none absolute inset-2 rounded-4xl border-2 border-dashed border-[var(--ws-accent)] bg-[var(--ws-accent-wash)] opacity-70 animate-in fade-in-0 duration-200"
            aria-hidden
          />
        )}
      </div>

      {/* Everything drawn over the map keeps to the safe area, and follows it as windows open and close */}
      <div
        className="pointer-events-none absolute z-10 transition-[top,right,bottom,left] duration-300 ease-[var(--ui-ease)] motion-reduce:transition-none"
        style={safeArea}
      >
        {/* Header: what the map is about, and the way back out of a source to its session */}
        <div className="absolute inset-x-0 top-0 flex items-start justify-between gap-3">
          <div className="pointer-events-auto flex min-w-0 items-start gap-2.5">
            {headerStart}
            <ScopeTitle scope={scope} overlay={overlay} isFetching={isFetching} isLoading={isLoading} />
          </div>
          <ScopeBackButton
            overlay={overlay}
            scope={scope}
            onBackToSession={onBackToSession}
            onSelectSource={onSelectSource}
            className="h-9 px-3 text-[13px]"
          />
        </div>

        <ScopedRelationChips {...relationChipsProps} className="absolute left-0 top-14 w-[min(340px,100%)]" />

        {/* Inspector */}
        <FullInspectorPanel
          overlay={overlay}
          entityInspector={entityInspector}
          entityNode={entityNode}
          selectedSourceNode={selectedSourceNode}
          selectedSource={selectedSource}
          kindOfSource={kindOfSource}
          nodeStyle={nodeStyle}
          entitiesBySource={entitiesBySource}
          onAsk={onAsk}
          onSelectSource={onSelectSource}
        />

        {legendShapes.length > 0 && hasScene && <MapLegend shapes={legendShapes} className="absolute bottom-0 right-0 max-w-[62%]" />}
      </div>
    </section>
  );
}

// Whether a drag carries something the map can take: files, links or text
function isTextField(target: EventTarget | null) {
  return target instanceof HTMLElement && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
}

function carriesSource(data: DataTransfer) {
  return Array.from(data.types).some((t) => t === 'Files' || t === 'text/uri-list' || t === 'text/plain');
}

// The heading at the top of the map while it takes drops, in orange
function DropHeading({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <h2
      className="ui-in-up pointer-events-none absolute left-1/2 top-16 w-max max-w-[calc(100%-2rem)] -translate-x-1/2 text-balance text-center font-reading text-[clamp(20px,2.6vw,30px)] font-semibold leading-tight tracking-[-0.01em] text-[var(--ws-accent-ink)]"
      style={introDelay(200)}
    >
      {children}
    </h2>
  );
}

function LoadingNote({ label }: Readonly<{ label: string }>) {
  return (
    <div className="flex items-center gap-2 text-[13px] text-[var(--ws-ink-soft)]">
      <Loader2 size={16} className="animate-spin text-[var(--ws-accent)]" /> {label}
    </div>
  );
}

type MessageAction = { label: string; onClick: () => void; disabled?: boolean };

function CanvasMessage({
  title,
  body,
  action,
  secondary,
}: Readonly<{ title: string; body: string; action?: MessageAction; secondary?: MessageAction }>) {
  return (
    <div className="max-w-sm text-center">
      <p className="text-[15px] font-semibold">{title}</p>
      <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--ws-ink-soft)]">{body}</p>
      {(action || secondary) && (
        <div className="mt-4 flex flex-wrap justify-center gap-2">
          {action && (
            <button
              type="button"
              onClick={action.onClick}
              disabled={action.disabled}
              className="ui-press h-9 rounded-lg glass-accent bg-[var(--ws-accent)] px-4 text-[13px] font-semibold text-[var(--ws-on-accent)] hover:brightness-110 cursor-pointer disabled:cursor-default disabled:opacity-60"
            >
              {action.label}
            </button>
          )}
          {secondary && (
            <button
              type="button"
              onClick={secondary.onClick}
              className="ui-press h-9 rounded-lg border border-[var(--ws-line)] glass px-4 text-[13px] font-medium text-[var(--ws-ink)] hover:border-[var(--ws-line-strong)] cursor-pointer"
            >
              {secondary.label}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Where the selected concept sits in the navigator's order, and a way to move along it */
interface InspectorStep {
  index: number;
  total: number;
  go: (dir: 1 | -1) => void;
}

const ICON_BUTTON =
  'ui-press grid h-7 w-7 shrink-0 place-items-center rounded-full text-[var(--ws-ink-faint)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] cursor-pointer';

function InspectorControls({ step, className, onClose }: Readonly<{ step?: InspectorStep; className?: string; onClose: () => void }>) {
  return (
    <div className={cn('-mr-1.5 flex shrink-0 items-center', className)}>
      {step && (
        <>
          <button type="button" onClick={() => step.go(-1)} aria-label="Previous concept" title="Previous concept ( [ )" className={ICON_BUTTON}>
            <ChevronLeft size={15} />
          </button>
          <span className="px-0.5 text-[11px] tabular-nums text-[var(--ws-ink-faint)]" aria-label={`Concept ${step.index + 1} of ${step.total}`}>
            {step.index + 1}/{step.total}
          </span>
          <button type="button" onClick={() => step.go(1)} aria-label="Next concept" title="Next concept ( ] )" className={ICON_BUTTON}>
            <ChevronRight size={15} />
          </button>
        </>
      )}
      <button type="button" onClick={onClose} aria-label="Clear selection" className={ICON_BUTTON}>
        <X size={15} />
      </button>
    </div>
  );
}

function InspectorHeader({ chip, mark, title, onClose }: Readonly<{ chip: string; mark: NodeMark; title: string; onClose: () => void }>) {
  return (
    <div className="flex items-start justify-between gap-2">
      <div className="min-w-0">
        <span className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--ws-ink-soft)]">
          <ShapeSwatch shape={mark.shape} color={mark.color} />
          {chip}
        </span>
        <h3 className="mt-0.5 text-[15px] font-semibold leading-snug [overflow-wrap:anywhere]">{title}</h3>
      </div>
      <InspectorControls className="-mt-1" onClose={onClose} />
    </div>
  );
}

function AskButton({ label, onClick }: Readonly<{ label: string; onClick: () => void }>) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="ui-press mt-3 flex h-8 w-full items-center justify-center gap-1.5 rounded-lg glass-accent bg-[var(--ws-accent)] text-[12.5px] font-semibold text-[var(--ws-on-accent)] hover:brightness-110 cursor-pointer"
    >
      <MessageSquare size={13} /> {label}
    </button>
  );
}

/** What didn't fit on the concept card's one line; the full list is in its tooltip, and lit on the map. */
function MoreCount({ names }: Readonly<{ names: string[] }>) {
  if (names.length === 0) return null;
  return (
    <span className="shrink-0 tabular-nums text-[var(--ws-ink-faint)]" title={names.join(', ')}>
      +{names.length}
    </span>
  );
}

interface EntityRelation {
  outgoing: boolean;
  relationship: string;
  description?: string;
  other: WorkspaceNode;
}

/** Way back to the whole session when the board is narrowed to a source or comparison. */
function ScopeReset({ label, ariaLabel, onBack }: Readonly<{ label: string; ariaLabel: string; onBack: () => void }>) {
  return (
    <button
      type="button"
      onClick={onBack}
      aria-label={ariaLabel}
      title={ariaLabel}
      className="ui-press flex h-7 shrink-0 items-center gap-1 rounded-full border border-[var(--ws-accent)]/40 bg-[var(--ws-accent-wash)] pl-2.5 pr-1.5 text-[12px] font-medium text-[var(--ws-ink)] hover:border-[var(--ws-accent)]/60 cursor-pointer"
    >
      <span>{label}</span>
      <X size={13} className="text-[var(--ws-ink-soft)]" aria-hidden />
    </button>
  );
}

/** The picked concept in three lines: its name and controls, what it is, and where it comes from and connects to. */
function EntityInspector({
  node,
  mark,
  typeLabel,
  sources,
  relations,
  step,
  onSelectNode,
  onSelectSource,
  onClose,
}: Readonly<{
  node: WorkspaceNode;
  mark: NodeMark;
  typeLabel: string;
  sources: Source[];
  relations: EntityRelation[];
  step?: InspectorStep;
  onSelectNode: (node: WorkspaceNode) => void;
  onSelectSource: (id: string) => void;
  onClose: () => void;
}>) {
  const [firstSource, ...otherSources] = sources;
  const [firstRelation, ...otherRelations] = relations;
  return (
    <>
      <div className="flex items-start justify-between gap-2">
        <h3 className="flex min-w-0 items-start gap-2 text-[15px] font-semibold leading-snug">
          <span className="mt-[3px] shrink-0" title={typeLabel}>
            <ShapeSwatch shape={mark.shape} color={mark.color} size={14} />
            <span className="sr-only">{typeLabel}: </span>
          </span>
          <span className="min-w-0 [overflow-wrap:anywhere]">{node.label}</span>
        </h3>
        {/* mr-0: this card scrolls, so the controls can't hang past its edge */}
        <InspectorControls className="-mt-1 mr-0" step={step} onClose={onClose} />
      </div>

      {node.description && <p className="mt-1 text-[13px] leading-relaxed text-[var(--ws-ink)] [overflow-wrap:anywhere]">{node.description}</p>}

      {/* Labels keep their place on the left; a long name wraps in its own column beside them */}
      <div className="mt-1.5 space-y-1 text-[12.5px] leading-snug text-[var(--ws-ink-soft)] [overflow-wrap:anywhere]">
        <p className="flex min-w-0 items-baseline gap-1.5">
          <span className="shrink-0">
            Mentioned in {sources.length} {sources.length === 1 ? 'source' : 'sources'}
          </span>
          {firstSource && (
            <>
              <span className="shrink-0 text-[var(--ws-ink-faint)]" aria-hidden>·</span>
              <button
                type="button"
                onClick={() => onSelectSource(firstSource.id)}
                className="min-w-0 text-left font-medium text-[var(--ws-ink)] hover:underline cursor-pointer"
              >
                {getSourceTitle(firstSource)}
              </button>
              <MoreCount names={otherSources.map(getSourceTitle)} />
            </>
          )}
        </p>

        {firstRelation && (
          <p className="flex min-w-0 items-baseline gap-1.5">
            <span className="shrink-0">Relationships</span>
            {firstRelation.outgoing ? (
              <ArrowRight size={12} className="shrink-0 translate-y-px text-[var(--ws-ink-faint)]" aria-label="to" />
            ) : (
              <ArrowLeft size={12} className="shrink-0 translate-y-px text-[var(--ws-ink-faint)]" aria-label="from" />
            )}
            <button
              type="button"
              onClick={() => onSelectNode(firstRelation.other)}
              title={firstRelation.description}
              className="min-w-0 text-left hover:underline cursor-pointer"
            >
              <span className="font-semibold" style={{ color: relationColor(firstRelation.relationship) }}>
                {prettyRelation(firstRelation.relationship)}
              </span>{' '}
              <span className="font-medium text-[var(--ws-ink)]">{firstRelation.other.label}</span>
            </button>
            <MoreCount names={otherRelations.map((r) => `${prettyRelation(r.relationship)} ${r.other.label}`)} />
          </p>
        )}
      </div>
    </>
  );
}

function SourceInspector({
  title,
  kind,
  mark,
  conceptCount,
  onAsk,
  onClose,
}: Readonly<{
  title: string;
  kind: SourceKind;
  mark: NodeMark;
  conceptCount: number;
  onAsk: () => void;
  onClose: () => void;
}>) {
  return (
    <>
      <InspectorHeader chip={KIND_META[kind].label} mark={mark} title={title} onClose={onClose} />
      <p className="mt-2 text-[12.5px] text-[var(--ws-ink-soft)]">
        {conceptCount > 0 ? `${conceptCount} concepts mapped from this source` : 'No concepts were extracted from this source yet'}
      </p>
      <AskButton label="Summarize with Copilot" onClick={onAsk} />
    </>
  );
}
