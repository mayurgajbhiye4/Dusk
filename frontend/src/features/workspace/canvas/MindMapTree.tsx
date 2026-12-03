import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { ChevronLeft, ChevronRight, ChevronsUpDown, Download, FileText, Minus, Plus, RotateCcw } from 'lucide-react';
import { cn } from '@/lib/utils';
import { buildMindMapPrompt, collectExpandableIds, type MindMapTreeNode } from './mindMapBuilder';

interface MindMapTreeProps {
  root: MindMapTreeNode;
  selectedEntityId?: string | null;
  /** When true (e.g., opened in the zoomed-in window), starts comfortably zoomed in on the root & children. */
  initialZoomed?: boolean;
  onSelectConcept?: (entityId: string) => void;
  onSelectSource?: (sourceId: string) => void;
  /** Triggered when clicking any entity/root/source pill in the Mind Map. */
  onTriggerPrompt?: (prompt: string, node: MindMapTreeNode) => void;
  className?: string;
}

interface PlacedNode {
  node: MindMapTreeNode;
  x: number;
  y: number;
  width: number;
  height: number;
  hasChildren: boolean;
  expanded: boolean;
  depth: number;
}

interface PlacedEdge {
  id: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  tone?: 'agree' | 'oppose' | 'neutral';
}

const H_GAP = 76;
const V_GAP = 16;
const TOGGLE_OFFSET = 28;
const PAD_X = 72;
const PAD_Y = 56;
const MIN_ZOOM = 0.35;
const MAX_ZOOM = 2.4;

function clampZoom(value: number): number {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number(value.toFixed(3))));
}

function measureNodeBox(node: MindMapTreeNode, depth: number): { width: number; height: number } {
  const charPx = depth === 0 ? 7.8 : 7.2;
  const maxW = depth === 0 ? 310 : 260;
  const minW = depth === 0 ? 190 : 148;
  const extra = node.kind === 'source' ? 38 : 30;
  const raw = Math.round(node.label.length * charPx + extra);
  const width = Math.max(minW, Math.min(maxW, raw));
  const wraps = raw > maxW;
  const hasEdgeLabel = Boolean(node.edgeLabel && depth > 0);
  let height = wraps ? 54 : 40;
  if (hasEdgeLabel) height += 14;
  return { width, height };
}

function layoutTree(root: MindMapTreeNode, expandedIds: ReadonlySet<string>): {
  nodes: PlacedNode[];
  edges: PlacedEdge[];
  width: number;
  height: number;
} {
  const placedNodes: PlacedNode[] = [];
  const placedEdges: PlacedEdge[] = [];

  interface Measured {
    node: MindMapTreeNode;
    depth: number;
    width: number;
    height: number;
    hasChildren: boolean;
    expanded: boolean;
    children: Measured[];
    subtreeHeight: number;
  }

  const measure = (node: MindMapTreeNode, depth: number): Measured => {
    const { width, height } = measureNodeBox(node, depth);
    const hasChildren = node.children.length > 0;
    const expanded = hasChildren && expandedIds.has(node.id);
    const children = expanded ? node.children.map((c) => measure(c, depth + 1)) : [];
    const childrenSpan =
      children.length > 0
        ? children.reduce((acc, c) => acc + c.subtreeHeight, 0) + V_GAP * (children.length - 1)
        : 0;
    return {
      node,
      depth,
      width,
      height,
      hasChildren,
      expanded,
      children,
      subtreeHeight: Math.max(height, childrenSpan),
    };
  };

  const tree = measure(root, 0);
  let maxX = 0;
  let maxY = 0;

  const place = (m: Measured, x: number, topY: number): { centerY: number; rightAnchorX: number } => {
    const nodeY = topY + (m.subtreeHeight - m.height) / 2;
    placedNodes.push({
      node: m.node,
      x,
      y: nodeY,
      width: m.width,
      height: m.height,
      hasChildren: m.hasChildren,
      expanded: m.expanded,
      depth: m.depth,
    });
    const rightEdge = x + m.width + (m.hasChildren ? TOGGLE_OFFSET : 0);
    maxX = Math.max(maxX, rightEdge);
    maxY = Math.max(maxY, nodeY + m.height);

    const parentCenterY = nodeY + m.height / 2;
    const childX = x + m.width + H_GAP;

    if (m.children.length > 0) {
      const childrenTotal =
        m.children.reduce((acc, c) => acc + c.subtreeHeight, 0) + V_GAP * (m.children.length - 1);
      let cursorY = topY + (m.subtreeHeight - childrenTotal) / 2;
      for (const child of m.children) {
        const placedChild = place(child, childX, cursorY);
        placedEdges.push({
          id: `${m.node.id}->${child.node.id}`,
          x1: x + m.width + TOGGLE_OFFSET - 4,
          y1: parentCenterY,
          x2: childX,
          y2: placedChild.centerY,
          tone: child.node.tone,
        });
        cursorY += child.subtreeHeight + V_GAP;
      }
    }
    return { centerY: parentCenterY, rightAnchorX: rightEdge };
  };

  place(tree, PAD_X, PAD_Y);
  return {
    nodes: placedNodes,
    edges: placedEdges,
    width: maxX + PAD_X,
    height: maxY + PAD_Y,
  };
}

function edgeStroke(tone: PlacedEdge['tone']): string {
  if (tone === 'agree') return '#4ade80';
  if (tone === 'oppose') return '#f87171';
  return '#eba184';
}

function getNodeSurfaceClass(node: MindMapTreeNode, depth: number, selected: boolean): string {
  return cn(
    'mindmap-pill',
    depth === 0 && 'mindmap-pill-root',
    node.kind === 'source' && 'mindmap-pill-source',
    selected && 'mindmap-pill-selected'
  );
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function downloadMindMapSvg(
  layout: { nodes: PlacedNode[]; edges: PlacedEdge[]; width: number; height: number },
  title: string
) {
  const bg = '#111114';
  const textFill = '#fff7f2';
  const pillFill = 'rgba(217,119,87,0.22)';
  const pillStroke = 'rgba(235,161,132,0.48)';

  const edgeMarkup = layout.edges
    .map((e) => {
      const mx = (e.x1 + e.x2) / 2;
      const d = `M ${e.x1} ${e.y1} C ${mx} ${e.y1}, ${mx} ${e.y2}, ${e.x2} ${e.y2}`;
      return `<path d="${d}" fill="none" stroke="${edgeStroke(e.tone)}" stroke-width="1.8" stroke-opacity="0.82" />`;
    })
    .join('\n');

  const nodeMarkup = layout.nodes
    .map((p) => {
      const cy = p.y + p.height / 2 + 4;
      return [
        `<rect x="${p.x}" y="${p.y}" width="${p.width}" height="${p.height}" rx="14" fill="${pillFill}" stroke="${pillStroke}" stroke-width="1.2" />`,
        `<text x="${p.x + 14}" y="${cy}" fill="${textFill}" font-family="system-ui, -apple-system, sans-serif" font-size="${p.depth === 0 ? 13 : 12}" font-weight="${p.depth === 0 ? 600 : 500}">${escapeXml(p.node.label)}</text>`,
      ].join('\n');
    })
    .join('\n');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}">
<rect width="100%" height="100%" fill="${bg}" />
${edgeMarkup}
${nodeMarkup}
</svg>`;

  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'mind-map'}.svg`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export default function MindMapTree({
  root,
  selectedEntityId = null,
  initialZoomed = false,
  onSelectConcept,
  onSelectSource,
  onTriggerPrompt,
  className,
}: Readonly<MindMapTreeProps>) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set([root.id]));
  const [zoom, setZoom] = useState(initialZoomed ? 1.08 : 0.92);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [animateCamera, setAnimateCamera] = useState(true);
  const dragRef = useRef<{ startX: number; startY: number; originX: number; originY: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const focusNodeIdRef = useRef<string | null>(null);
  const userMovedRef = useRef(false);

  // Keep latest zoom/pan in a ref so the native wheel listener has zero stale closures
  const cameraRef = useRef({ zoom, pan });
  useEffect(() => {
    cameraRef.current = { zoom, pan };
  }, [zoom, pan]);

  const allExpandable = useMemo(() => collectExpandableIds(root), [root]);
  const allExpanded =
    allExpandable.size > 0 && Array.from(allExpandable).every((id) => expandedIds.has(id));
  const layout = useMemo(() => layoutTree(root, expandedIds), [root, expandedIds]);

  const computeFittedCamera = useCallback(
    (preferZoomed = false): { zoom: number; pan: { x: number; y: number } } | null => {
      const vp = viewportRef.current;
      if (!vp) return null;
      const vw = vp.clientWidth;
      const vh = vp.clientHeight;
      if (vw <= 0 || vh <= 0) return null;
      const scaleX = (vw - 44) / Math.max(layout.width, 1);
      const scaleY = (vh - 44) / Math.max(layout.height, 1);
      const fitScale = Math.min(scaleX, scaleY);
      const nextZoom = preferZoomed
        ? clampZoom(Math.max(0.76, Math.min(1.16, fitScale)))
        : clampZoom(Math.max(0.55, Math.min(1.08, fitScale)));
      const offsetX = Math.max(24, (vw - layout.width * nextZoom) / 2);
      const offsetY = Math.max(24, (vh - layout.height * nextZoom) / 2);
      return { zoom: nextZoom, pan: { x: offsetX, y: offsetY } };
    },
    [layout.height, layout.width]
  );

  const computeFittedCameraRef = useRef(computeFittedCamera);
  const initialZoomedRef = useRef(initialZoomed);
  useEffect(() => {
    computeFittedCameraRef.current = computeFittedCamera;
    initialZoomedRef.current = initialZoomed;
  }, [computeFittedCamera, initialZoomed]);

  const fitToView = useCallback(
    (preferZoomed = false) => {
      const fitted = computeFittedCamera(preferZoomed);
      if (!fitted) return;
      userMovedRef.current = false;
      cameraRef.current = fitted;
      setAnimateCamera(true);
      setZoom(fitted.zoom);
      setPan(fitted.pan);
    },
    [computeFittedCamera]
  );

  // Smooth centered zoom-in animation whenever a mind map is opened
  useEffect(() => {
    userMovedRef.current = false;
    let innerId = 0;
    const outerId = requestAnimationFrame(() => {
      const fitted = computeFittedCamera(initialZoomed);
      if (!fitted) return;
      const startZoom = clampZoom(fitted.zoom * 0.78);
      const startPan = {
        x: fitted.pan.x + (layout.width * (fitted.zoom - startZoom)) / 2,
        y: fitted.pan.y + (layout.height * (fitted.zoom - startZoom)) / 2,
      };
      cameraRef.current = { zoom: startZoom, pan: startPan };
      setAnimateCamera(false);
      setZoom(startZoom);
      setPan(startPan);

      innerId = requestAnimationFrame(() => {
        cameraRef.current = fitted;
        setAnimateCamera(true);
        setZoom(fitted.zoom);
        setPan(fitted.pan);
      });
    });
    return () => {
      cancelAnimationFrame(outerId);
      cancelAnimationFrame(innerId);
    };
    // Only replay the opening zoom animation when opening a different map or toggling initialZoomed
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root.id, initialZoomed]);

  // Keep the map cleanly framed as the Studio panel expands/resizes (until the user pans or zooms manually)
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp || typeof ResizeObserver === 'undefined') return;
    let frameId = 0;
    let lastWidth = vp.clientWidth;
    let lastHeight = vp.clientHeight;
    const ro = new ResizeObserver(() => {
      const nextWidth = vp.clientWidth;
      const nextHeight = vp.clientHeight;
      if (nextWidth === lastWidth && nextHeight === lastHeight) return;
      lastWidth = nextWidth;
      lastHeight = nextHeight;
      if (userMovedRef.current) return;
      cancelAnimationFrame(frameId);
      frameId = requestAnimationFrame(() => {
        const fitted = computeFittedCameraRef.current(initialZoomedRef.current);
        if (!fitted) return;
        cameraRef.current = fitted;
        setAnimateCamera(true);
        setZoom(fitted.zoom);
        setPan(fitted.pan);
      });
    });
    ro.observe(vp);
    return () => {
      cancelAnimationFrame(frameId);
      ro.disconnect();
    };
  }, []);

  // Smoothly pan to keep a newly expanded branch centered in the viewport (NotebookLM-style camera follow)
  useEffect(() => {
    const targetId = focusNodeIdRef.current;
    if (!targetId) return;
    focusNodeIdRef.current = null;
    const vp = viewportRef.current;
    if (!vp) return;
    const placed = layout.nodes.find((n) => n.node.id === targetId);
    if (!placed) return;
    const vw = vp.clientWidth;
    const vh = vp.clientHeight;
    if (vw <= 0 || vh <= 0) return;
    const curZoom = cameraRef.current.zoom;
    // Place the expanded parent slightly left-of-center so its newly revealed children sit cleanly in view
    const anchorX = placed.x + placed.width + (placed.expanded ? H_GAP * 0.85 : 0);
    const anchorY = placed.y + placed.height / 2;
    setAnimateCamera(true);
    setPan({
      x: vw * 0.42 - anchorX * curZoom,
      y: vh * 0.5 - anchorY * curZoom,
    });
  }, [layout]);

  // Native non-passive wheel listener: always zooms around cursor instead of scrolling up/down
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;

    const onNativeWheel = (e: globalThis.WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();

      const rect = vp.getBoundingClientRect();
      const mouseX = e.clientX - rect.left;
      const mouseY = e.clientY - rect.top;

      // Normalize delta across mouse wheel lines and smooth trackpad pixels
      let dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 28;
      else if (e.deltaMode === 2) dy *= 320;
      const clampedDy = Math.max(-240, Math.min(240, dy));

      const { zoom: prevZoom, pan: prevPan } = cameraRef.current;
      const factor = Math.exp(-clampedDy * 0.0022);
      const nextZoom = clampZoom(prevZoom * factor);
      if (nextZoom === prevZoom) return;

      const scaleRatio = nextZoom / prevZoom;
      const nextPan = {
        x: mouseX - (mouseX - prevPan.x) * scaleRatio,
        y: mouseY - (mouseY - prevPan.y) * scaleRatio,
      };

      userMovedRef.current = true;
      cameraRef.current = { zoom: nextZoom, pan: nextPan };
      setAnimateCamera(false);
      setZoom(nextZoom);
      setPan(nextPan);
    };

    vp.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => vp.removeEventListener('wheel', onNativeWheel);
  }, []);

  const toggleNode = (nodeId: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(nodeId)) {
        next.delete(nodeId);
      } else {
        next.add(nodeId);
        focusNodeIdRef.current = nodeId;
      }
      return next;
    });
  };

  const toggleExpandAll = () => {
    setAnimateCamera(true);
    if (allExpanded) setExpandedIds(new Set([root.id]));
    else setExpandedIds(new Set(allExpandable));
  };

  const adjustZoom = (delta: number) => {
    const vp = viewportRef.current;
    const { zoom: prevZoom, pan: prevPan } = cameraRef.current;
    const nextZoom = clampZoom(prevZoom + delta);
    if (nextZoom === prevZoom) return;
    userMovedRef.current = true;
    setAnimateCamera(true);
    if (vp && vp.clientWidth > 0 && vp.clientHeight > 0) {
      const cx = vp.clientWidth / 2;
      const cy = vp.clientHeight / 2;
      const ratio = nextZoom / prevZoom;
      const nextPan = {
        x: cx - (cx - prevPan.x) * ratio,
        y: cy - (cy - prevPan.y) * ratio,
      };
      cameraRef.current = { zoom: nextZoom, pan: nextPan };
      setPan(nextPan);
    } else {
      cameraRef.current = { zoom: nextZoom, pan: prevPan };
    }
    setZoom(nextZoom);
  };

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button')) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    userMovedRef.current = true;
    setAnimateCamera(false);
    dragRef.current = { startX: e.clientX, startY: e.clientY, originX: pan.x, originY: pan.y };
    setDragging(true);
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const nextPan = {
      x: drag.originX + (e.clientX - drag.startX),
      y: drag.originY + (e.clientY - drag.startY),
    };
    cameraRef.current = { zoom: cameraRef.current.zoom, pan: nextPan };
    setPan(nextPan);
  };

  const handlePointerUp = () => {
    dragRef.current = null;
    setDragging(false);
  };

  const handleNodeClick = (node: MindMapTreeNode) => {
    if (node.kind === 'concept' && node.entityId) {
      onSelectConcept?.(node.entityId);
    } else if (node.kind === 'source' && node.sourceId) {
      onSelectSource?.(node.sourceId);
    }
    const prompt = node.samplePrompt || buildMindMapPrompt(node.label, root.label);
    if (prompt) {
      onTriggerPrompt?.(prompt, node);
    }
  };

  return (
    <div
      ref={viewportRef}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      className={cn(
        'mindmap-canvas-glass relative h-full w-full overflow-hidden rounded-2xl select-none touch-none',
        dragging ? 'cursor-grabbing' : 'cursor-grab',
        className
      )}
    >
      {/* Left floating vertical glass toolbar (Expand/Collapse All, Zoom +/-, Fit, Download) */}
      <div className="pointer-events-auto absolute left-3 top-3 z-20 flex flex-col items-center gap-2">
        <button
          type="button"
          onClick={toggleExpandAll}
          aria-label={allExpanded ? 'Collapse branches' : 'Expand all branches'}
          title={allExpanded ? 'Collapse branches' : 'Expand all branches'}
          className="mindmap-toolbar-glass ui-press grid h-8 w-8 place-items-center rounded-full text-[var(--ws-ink-soft)] hover:text-[var(--ws-ink)] cursor-pointer"
        >
          <ChevronsUpDown size={14} aria-hidden />
        </button>

        <div className="mindmap-toolbar-glass flex flex-col overflow-hidden rounded-full">
          <button
            type="button"
            onClick={() => adjustZoom(0.18)}
            aria-label="Zoom in"
            title="Zoom in"
            className="ui-press grid h-8 w-8 place-items-center text-[var(--ws-ink-soft)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] cursor-pointer"
          >
            <Plus size={14} aria-hidden />
          </button>
          <span className="h-px w-full bg-[var(--ws-line)]" aria-hidden />
          <button
            type="button"
            onClick={() => adjustZoom(-0.18)}
            aria-label="Zoom out"
            title="Zoom out"
            className="ui-press grid h-8 w-8 place-items-center text-[var(--ws-ink-soft)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] cursor-pointer"
          >
            <Minus size={14} aria-hidden />
          </button>
        </div>

        <button
          type="button"
          onClick={() => fitToView(initialZoomed)}
          aria-label="Fit mind map to view"
          title="Fit to view"
          className="mindmap-toolbar-glass ui-press grid h-8 w-8 place-items-center rounded-full text-[var(--ws-ink-soft)] hover:text-[var(--ws-ink)] cursor-pointer"
        >
          <RotateCcw size={13} aria-hidden />
        </button>

        <button
          type="button"
          onClick={() => downloadMindMapSvg(layout, root.label)}
          aria-label="Download mind map"
          title="Download mind map (SVG)"
          className="mindmap-toolbar-glass ui-press grid h-8 w-8 place-items-center rounded-full text-[var(--ws-ink-soft)] hover:text-[var(--ws-ink)] cursor-pointer"
        >
          <Download size={13} aria-hidden />
        </button>
      </div>

      {/* Subtle zoom percentage badge */}
      <div className="mindmap-toolbar-glass pointer-events-none absolute bottom-3 right-3 z-20 rounded-full px-2.5 py-1 text-[11px] font-medium tabular-nums text-[var(--ws-ink-soft)]">
        {Math.round(zoom * 100)}%
      </div>

      {/* Pannable & zoomable tree layer */}
      <div
        className="origin-top-left will-change-transform"
        style={{
          width: layout.width,
          height: layout.height,
          transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
          transition: animateCamera ? 'transform 380ms cubic-bezier(0.16, 1, 0.3, 1)' : 'none',
        }}
      >
        {/* Curved Bezier branches */}
        <svg
          width={layout.width}
          height={layout.height}
          className="pointer-events-none absolute inset-0 overflow-visible"
          aria-hidden
        >
          {layout.edges.map((edge) => {
            const mx = (edge.x1 + edge.x2) / 2;
            const d = `M ${edge.x1} ${edge.y1} C ${mx} ${edge.y1}, ${mx} ${edge.y2}, ${edge.x2} ${edge.y2}`;
            return (
              <path
                key={edge.id}
                d={d}
                fill="none"
                stroke={edgeStroke(edge.tone)}
                strokeWidth={1.75}
                strokeOpacity={0.78}
                strokeLinecap="round"
              />
            );
          })}
        </svg>

        {/* Interactive Orange-Tinted Liquid Glass Node Pills */}
        {layout.nodes.map((placed) => {
          const { node, x, y, width, height, hasChildren, expanded, depth } = placed;
          const isSelected = Boolean(selectedEntityId && node.entityId === selectedEntityId);
          const promptTooltip = node.samplePrompt || buildMindMapPrompt(node.label, root.label);

          return (
            <div
              key={node.id}
              className="absolute flex items-center"
              style={{ left: x, top: y, height }}
            >
              <button
                type="button"
                title={promptTooltip || node.description || node.label}
                onClick={() => handleNodeClick(node)}
                style={{ width, height }}
                className={cn(
                  'flex flex-col justify-center rounded-2xl px-3.5 text-left cursor-pointer',
                  getNodeSurfaceClass(node, depth, isSelected)
                )}
              >
                {node.edgeLabel && depth > 0 && (
                  <span className="mb-0.5 block truncate text-[10px] font-medium uppercase tracking-[0.04em] opacity-75">
                    {node.edgeLabel}
                  </span>
                )}
                <span className="flex items-center gap-1.5">
                  {node.kind === 'source' && <FileText size={12} className="shrink-0 opacity-80" aria-hidden />}
                  <span
                    className={cn(
                      'line-clamp-2 leading-snug',
                      depth === 0 ? 'text-[12.5px] font-semibold' : 'text-[12px] font-medium'
                    )}
                  >
                    {node.label}
                  </span>
                </span>
              </button>

              {hasChildren && (
                <button
                  type="button"
                  onClick={() => toggleNode(node.id)}
                  aria-expanded={expanded}
                  aria-label={expanded ? `Collapse ${node.label}` : `Expand ${node.label}`}
                  title={expanded ? 'Collapse branch' : `Expand (${node.children.length})`}
                  className="mindmap-toggle-btn ui-press ml-1.5 grid h-5 w-5 shrink-0 place-items-center rounded-full cursor-pointer"
                >
                  {expanded ? <ChevronLeft size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
