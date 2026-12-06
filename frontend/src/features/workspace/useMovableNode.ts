import { useCallback, useRef, useState } from 'react';

interface Refocus {
  el: HTMLElement;
  selection: [number, number] | null;
}

/**
 * Where a scrolling area inside the node was. Its new width can rewrap its content, so a pixel offset alone would drift:
 * at the end it goes back to the end, and otherwise the first thing in view goes back to the same spot.
 */
interface Scrolled {
  el: Element;
  top: number;
  left: number;
  atBottom: boolean;
  /** The first element starting in view, and how far below the area's top edge it was. */
  anchor: { el: Element; offset: number } | null;
}

/** Within this many px of the end counts as at the end. */
const BOTTOM_SLACK = 4;

function hasSelection(el: Element): el is HTMLInputElement | HTMLTextAreaElement {
  return el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement;
}

/** The first element inside `area` that starts at or below its top edge, and how far below; null if none does. */
function firstInView(area: Element): Scrolled['anchor'] {
  const edge = area.getBoundingClientRect().top;
  for (const el of area.querySelectorAll('*')) {
    const offset = el.getBoundingClientRect().top - edge;
    if (offset >= 0) return { el, offset };
  }
  return null;
}

/** The scrolled areas in `root` (itself included), with where each one is. A detached element loses its scroll. */
function scrollPositions(root: Element): Scrolled[] {
  return [root, ...root.querySelectorAll('*')]
    .filter((el) => el.scrollTop > 0 || el.scrollLeft > 0)
    .map((el) => {
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_SLACK;
      return { el, top: el.scrollTop, left: el.scrollLeft, atBottom, anchor: atBottom ? null : firstInView(el) };
    });
}

/** Puts each scrolled area still in `root` back: at its end if it was there, else with the same thing first in view. */
function restoreScroll(root: Element, positions: Scrolled[]) {
  for (const { el, top, left, atBottom, anchor } of positions) {
    if (!root.contains(el)) continue;
    el.scrollLeft = left;
    if (atBottom) {
      el.scrollTop = el.scrollHeight;
    } else if (anchor && el.contains(anchor.el)) {
      // Start from the old offset (the browser may clamp it if the content got shorter), then nudge by however far
      // the rewrapped content moved the anchor from where it was
      el.scrollTop = top;
      el.scrollTop += anchor.el.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.offset;
    } else {
      el.scrollTop = top;
    }
  }
}

/**
 * One DOM node that can move between places in the page without React remounting what's in it. Render the content
 * into `node` with `createPortal`, and pass `place` as the ref of whichever slot should show it: when the slot changes
 * (say a layout swaps at a breakpoint), the node moves over with its state intact. Focus, the caret of a text field
 * that had it, and how far each part is scrolled go along with it.
 */
export function useMovableNode() {
  const [node] = useState(() => {
    const el = document.createElement('div');
    el.style.height = '100%';
    return el;
  });
  const refocus = useRef<Refocus | null>(null);
  const scrolled = useRef<Scrolled[]>([]);

  const place = useCallback(
    (slot: HTMLElement | null) => {
      if (!slot) {
        // The slot is going (React detaches its ref before removing it from the page): note what had focus and how
        // far things were scrolled, to hand them back in the next slot
        const active = document.activeElement;
        let selection: [number, number] | null = null;
        if (active instanceof HTMLElement && hasSelection(active)) {
          try {
            if (active.selectionStart !== null && active.selectionEnd !== null) {
              selection = [active.selectionStart, active.selectionEnd];
            }
          } catch {
            selection = null;
          }
        }
        refocus.current =
          active instanceof HTMLElement && node.contains(active) ? { el: active, selection } : null;
        scrolled.current = scrollPositions(node);
        return;
      }
      if (node.parentElement !== slot) slot.appendChild(node);

      restoreScroll(node, scrolled.current);
      scrolled.current = [];

      const back = refocus.current;
      refocus.current = null;
      if (!back || !node.contains(back.el)) return;
      back.el.focus({ preventScroll: true });
      if (back.selection && hasSelection(back.el)) {
        try {
          back.el.setSelectionRange(...back.selection);
        } catch {
          // Non-selectable input types (e.g. checkbox, email, number) throw InvalidStateError
        }
      }
    },
    [node]
  );

  return { node, place };
}
