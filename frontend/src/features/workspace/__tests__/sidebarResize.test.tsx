import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import SidebarResizeHandle from '../SidebarResizeHandle';
import { SOURCES_MAX_WIDTH, SOURCES_MIN_WIDTH, SOURCES_WIDTH, clampSourcesWidth } from '../workspaceLayout';

describe('clampSourcesWidth', () => {
  it('clamps widths to the allowed min and max bounds', () => {
    expect(clampSourcesWidth(120)).toBe(SOURCES_MIN_WIDTH);
    expect(clampSourcesWidth(900)).toBe(SOURCES_MAX_WIDTH);
    expect(clampSourcesWidth(355.6)).toBe(356);
    expect(clampSourcesWidth(Number.NaN)).toBe(SOURCES_WIDTH);
  });

  it('respects a custom upper bound', () => {
    expect(clampSourcesWidth(420, 360)).toBe(360);
  });
});

function pointerEvent(type: 'pointerdown' | 'pointermove' | 'pointerup', clientX: number, button = 0) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button });
  Object.defineProperty(event, 'pointerId', { value: 1 });
  return event;
}

describe('SidebarResizeHandle', () => {
  it('drags to resize within bounds and notifies resize state', () => {
    const onResize = vi.fn();
    const onResizeStateChange = vi.fn();
    render(
      <SidebarResizeHandle
        width={288}
        minWidth={240}
        maxWidth={480}
        label="Resize library sidebar"
        onResize={onResize}
        onResizeStateChange={onResizeStateChange}
      />
    );

    const handle = screen.getByRole('separator', { name: 'Resize library sidebar' });
    expect(handle).toHaveAttribute('aria-valuemin', '240');
    expect(handle).toHaveAttribute('aria-valuemax', '480');
    expect(handle).toHaveAttribute('aria-valuenow', '288');

    fireEvent(handle, pointerEvent('pointerdown', 300));
    expect(onResizeStateChange).toHaveBeenLastCalledWith(true);

    fireEvent(handle, pointerEvent('pointermove', 380));
    expect(onResize).toHaveBeenLastCalledWith(368);

    // Clamps to maxWidth when dragged past the upper limit
    fireEvent(handle, pointerEvent('pointermove', 900));
    expect(onResize).toHaveBeenLastCalledWith(480);

    // Clamps to minWidth when dragged below the lower limit
    fireEvent(handle, pointerEvent('pointermove', 100));
    expect(onResize).toHaveBeenLastCalledWith(240);

    fireEvent(handle, pointerEvent('pointerup', 100));
    expect(onResizeStateChange).toHaveBeenLastCalledWith(false);
  });

  it('supports keyboard nudging and double-click reset', () => {
    const onResize = vi.fn();
    render(
      <SidebarResizeHandle
        width={340}
        minWidth={240}
        maxWidth={480}
        defaultWidth={288}
        onResize={onResize}
      />
    );

    const handle = screen.getByRole('separator', { name: 'Resize sidebar' });
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(onResize).toHaveBeenLastCalledWith(356);

    fireEvent.keyDown(handle, { key: 'ArrowLeft', shiftKey: true });
    expect(onResize).toHaveBeenLastCalledWith(308);

    fireEvent.keyDown(handle, { key: 'End' });
    expect(onResize).toHaveBeenLastCalledWith(480);

    fireEvent.keyDown(handle, { key: 'Home' });
    expect(onResize).toHaveBeenLastCalledWith(240);

    fireEvent.doubleClick(handle);
    expect(onResize).toHaveBeenLastCalledWith(288);
  });
});
