import { describe, it, expect } from 'vitest';
import { useState } from 'react';
import { createPortal } from 'react-dom';
import { render, screen, fireEvent } from '@testing-library/react';
import { useMovableNode } from '../useMovableNode';

/** A box whose input moves between two layouts, like the copilot between its column and its window. */
function Swapping() {
  const [docked, setDocked] = useState(true);
  const { node, place } = useMovableNode();
  return (
    <>
      <button type="button" onClick={() => setDocked((d) => !d)}>
        Swap
      </button>
      {docked ? <section aria-label="Column" ref={place} /> : <aside aria-label="Window" ref={place} />}
      {createPortal(<Field />, node)}
    </>
  );
}

/** Its own state, which a remount would lose. */
function Field() {
  const [value, setValue] = useState('');
  return <textarea aria-label="Question" value={value} onChange={(e) => setValue(e.target.value)} />;
}

describe('useMovableNode', () => {
  it('moves its content to the new slot and back without remounting it, keeping what was typed', () => {
    render(<Swapping />);
    const field = screen.getByRole('textbox', { name: 'Question' }) as HTMLTextAreaElement;
    expect(screen.getByRole('region', { name: 'Column' })).toContainElement(field);
    fireEvent.change(field, { target: { value: 'How does sleep help memory?' } });

    fireEvent.click(screen.getByRole('button', { name: 'Swap' }));
    // The same element, so React never remounted it
    expect(screen.getByRole('textbox', { name: 'Question' })).toBe(field);
    expect(screen.getByRole('complementary', { name: 'Window' })).toContainElement(field);
    expect(field.value).toBe('How does sleep help memory?');

    fireEvent.click(screen.getByRole('button', { name: 'Swap' }));
    expect(screen.getByRole('region', { name: 'Column' })).toContainElement(field);
    expect(field.value).toBe('How does sleep help memory?');
  });

  it('puts scrolled areas back where they were, and one scrolled to its end back at its new end', () => {
    // jsdom has no layout, so each area reports the size and offset a browser would, and records what's written back
    function fakeScroll(el: HTMLElement, size: { top: number; height: number; client: number; newHeight: number }) {
      let top = size.top;
      let height = size.height;
      const writes: number[] = [];
      Object.defineProperty(el, 'scrollTop', { get: () => top, set: (v: number) => { writes.push(v); top = v; } });
      Object.defineProperty(el, 'scrollHeight', { get: () => height });
      Object.defineProperty(el, 'clientHeight', { get: () => size.client });
      // Moving resets the offset, and the new slot's width changes how tall the content is
      return { writes, moved: () => { top = 0; height = size.newHeight; } };
    }
    function Resizing({ wide }: { wide: boolean }) {
      const { node, place } = useMovableNode();
      return (
        <>
          {wide ? <section aria-label="Column" ref={place} /> : <aside aria-label="Window" ref={place} />}
          {createPortal(
            <>
              <div data-testid="thread" />
              <div data-testid="list" />
            </>,
            node
          )}
        </>
      );
    }
    const { rerender } = render(<Resizing wide />);
    // The thread is at its end; the list is partway down
    const thread = fakeScroll(screen.getByTestId('thread'), { top: 600, height: 1000, client: 400, newHeight: 1200 });
    const list = fakeScroll(screen.getByTestId('list'), { top: 150, height: 900, client: 300, newHeight: 900 });
    const realAppend = HTMLElement.prototype.appendChild;
    // Reset both as the node lands in its new slot, as a browser does, before the hook puts them back
    HTMLElement.prototype.appendChild = function <T extends Node>(this: HTMLElement, child: T): T {
      const result = realAppend.call(this, child) as T;
      thread.moved();
      list.moved();
      return result;
    };
    try {
      rerender(<Resizing wide={false} />);
    } finally {
      HTMLElement.prototype.appendChild = realAppend;
    }

    expect(thread.writes).toEqual([1200]);
    expect(list.writes).toEqual([150]);
  });

  it('hands focus and the caret back when the slot changes under a focused field', () => {
    function Resizing({ wide }: { wide: boolean }) {
      const { node, place } = useMovableNode();
      return (
        <>
          {wide ? <section aria-label="Column" ref={place} /> : <aside aria-label="Window" ref={place} />}
          {createPortal(<textarea aria-label="Question" defaultValue="Half-typed question" />, node)}
        </>
      );
    }
    const { rerender } = render(<Resizing wide />);
    const field = screen.getByRole('textbox', { name: 'Question' }) as HTMLTextAreaElement;
    field.focus();
    field.setSelectionRange(5, 10);

    rerender(<Resizing wide={false} />);

    expect(screen.getByRole('complementary', { name: 'Window' })).toContainElement(field);
    expect(document.activeElement).toBe(field);
    expect([field.selectionStart, field.selectionEnd]).toEqual([5, 10]);
    expect(field.value).toBe('Half-typed question');
  });
});
