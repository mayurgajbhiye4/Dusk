/**
 * The workspace's one set of measurements. The panels and every window floating over them take their edges from
 * here, so the top bar, the sources, the map and the chat all line up.
 */

/** Margin at every screen edge. */
export const EDGE = 16;
/** Space between panels, and between a panel's edge and a window floating inside it. */
export const GAP = 16;
/** The top bar sits this far down and is this tall; the panels start one gap below it. */
export const BAR_TOP = 12;
export const BAR_HEIGHT = 48;
export const CONTENT_TOP = BAR_TOP + BAR_HEIGHT + GAP;
/** Height of every panel's header. */
export const PANEL_HEADER_HEIGHT = 48;

export const SOURCES_WIDTH = 288;
/** Adjustable bounds for the left Sources & Library sidebar on desktop. */
export const SOURCES_MIN_WIDTH = 240;
export const SOURCES_MAX_WIDTH = 480;
/** Tighter upper bound on medium desktop viewports (1024px–1199px) so center chat stays roomy. */
export const SOURCES_COMPACT_MAX_WIDTH = 360;
/** The sources column folded to a rail, matching the studio rail. */
export const SOURCES_RAIL_WIDTH = 56;

export function clampSourcesWidth(width: number, maxWidth = SOURCES_MAX_WIDTH): number {
  const safeMax = Math.max(SOURCES_MIN_WIDTH, maxWidth);
  if (!Number.isFinite(width)) return SOURCES_WIDTH;
  return Math.min(safeMax, Math.max(SOURCES_MIN_WIDTH, Math.round(width)));
}
/** The Studio (MapView) column on the right: its usual width, expanded, and folded to a rail. */
export const STUDIO_WIDTH = 380;
export const STUDIO_EXPANDED_WIDTH = 660;
export const STUDIO_RAIL_WIDTH = 56;
/** Legacy chat width constants kept for responsive/narrow view calculations. */
export const CHAT_WIDTH = 400;
export const CHAT_EXPANDED_WIDTH = 560;
export const CHAT_RAIL_WIDTH = 56;
/** From 1024 to 1279px the chat floats inside the map's bottom-right corner at this width. */
export const FLOATING_CHAT_WIDTH = 420;
/** Below 1024px the chat floats over the stacked flow at the screen's corner. */
export const CORNER_CHAT_WIDTH = 560;

/** Wide enough for all three columns (Sources, Chat, Studio) side by side. */
export const DOCKED_QUERY = '(min-width: 1200px)';

/** The header every panel shares: sources, chat and studio. */
export const PANEL_HEADER = 'flex h-12 shrink-0 items-center gap-2 border-b border-[var(--ws-line)] pl-4 pr-3';
export const PANEL_TITLE = 'min-w-0 truncate text-[14px] font-semibold tracking-[-0.01em]';
export const PANEL_COUNT = 'shrink-0 text-[12px] tabular-nums text-[var(--ws-ink-faint)]';
