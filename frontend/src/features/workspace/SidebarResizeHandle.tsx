import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { cn } from '@/lib/utils';
import { SOURCES_MAX_WIDTH, SOURCES_MIN_WIDTH, SOURCES_WIDTH, clampSourcesWidth } from './workspaceLayout';

interface SidebarResizeHandleProps {
  width: number;
  minWidth?: number;
  maxWidth?: number;
  defaultWidth?: number;
  label?: string;
  className?: string;
  onResize: (width: number) => void;
  onResizeStateChange?: (resizing: boolean) => void;
}

const KEY_STEP = 16;
const KEY_STEP_LARGE = 32;

/**
 * Right-edge drag handle for resizing the Sources and Library sidebars.
 * Supports pointer dragging, double-click to reset, and keyboard nudging.
 */
export default function SidebarResizeHandle({
  width,
  minWidth = SOURCES_MIN_WIDTH,
  maxWidth = SOURCES_MAX_WIDTH,
  defaultWidth = SOURCES_WIDTH,
  label = 'Resize sidebar',
  className,
  onResize,
  onResizeStateChange,
}: Readonly<SidebarResizeHandleProps>) {
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);

  useEffect(() => {
    if (!dragging) return;
    const prevCursor = document.body.style.cursor;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    return () => {
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevUserSelect;
    };
  }, [dragging]);

  useEffect(
    () => () => {
      onResizeStateChange?.(false);
    },
    [onResizeStateChange]
  );

  const clamp = (next: number) => {
    const safeMax = Math.max(minWidth, maxWidth);
    if (!Number.isFinite(next)) return clampSourcesWidth(defaultWidth, safeMax);
    return Math.min(safeMax, Math.max(minWidth, Math.round(next)));
  };

  const finishDrag = (el: HTMLDivElement, pointerId: number) => {
    if (!dragRef.current || dragRef.current.pointerId !== pointerId) return;
    dragRef.current = null;
    setDragging(false);
    onResizeStateChange?.(false);
    if (el.hasPointerCapture?.(pointerId)) {
      el.releasePointerCapture(pointerId);
    }
  };

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    dragRef.current = { pointerId: e.pointerId, startX: e.clientX, startWidth: width };
    setDragging(true);
    onResizeStateChange?.(true);
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const state = dragRef.current;
    if (!state || state.pointerId !== e.pointerId) return;
    const next = clamp(state.startWidth + (e.clientX - state.startX));
    if (next !== width) onResize(next);
  };

  const handlePointerUp = (e: PointerEvent<HTMLDivElement>) => {
    finishDrag(e.currentTarget, e.pointerId);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? KEY_STEP_LARGE : KEY_STEP;
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      onResize(clamp(width + step));
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      onResize(clamp(width - step));
    } else if (e.key === 'Home') {
      e.preventDefault();
      onResize(minWidth);
    } else if (e.key === 'End') {
      e.preventDefault();
      onResize(Math.max(minWidth, maxWidth));
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onResize(clamp(defaultWidth));
    }
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={minWidth}
      aria-valuemax={Math.max(minWidth, maxWidth)}
      aria-valuenow={Math.round(width)}
      tabIndex={0}
      title="Drag to resize · Double-click to reset"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onDoubleClick={() => onResize(clamp(defaultWidth))}
      onKeyDown={handleKeyDown}
      className={cn(
        'group absolute bottom-3 top-3 z-30 flex w-3.5 cursor-col-resize touch-none select-none items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-[var(--ws-accent)]',
        className
      )}
    >
      <span
        aria-hidden
        className={cn(
          'w-[3px] rounded-full transition-[height,background-color,opacity] duration-150',
          dragging
            ? 'h-16 bg-[var(--ws-accent)] opacity-100 shadow-[0_0_10px_var(--ws-accent)]'
            : 'h-10 bg-[var(--ws-line-strong)] opacity-0 group-hover:bg-[var(--ws-accent)]/80 group-hover:opacity-100 group-focus-visible:bg-[var(--ws-accent)] group-focus-visible:opacity-100'
        )}
      />
    </div>
  );
}
