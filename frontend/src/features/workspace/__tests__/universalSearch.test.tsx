import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { SearchResults } from '@/api/search';
import UniversalSearch, { SEARCH_DEBOUNCE_MS } from '../search/UniversalSearch';
import { groupResults, pickScopeSource, splitMatches } from '../search/searchRows';

const search = vi.fn();
vi.mock('@/api/search', () => ({
  searchApi: { search: (...a: unknown[]) => search(...a) },
}));

const RESULTS: SearchResults = {
  query: 'cod',
  graph_available: true,
  sessions: [
    {
      id: 'sess1',
      user_id: 'u',
      title: 'Evolution of Vibe Coding',
      status: 'active',
      source_policy: 'source_first',
      last_activity_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      source_count: 2,
    },
  ],
  sources: [
    {
      id: 'src1',
      source_type: 'website',
      title: 'Claude Code docs',
      canonical_uri: 'https://www.youtube.com/watch?v=1',
      status: 'indexed',
      chunk_count: 3,
    },
  ],
  entities: [
    { id: 'e1', label: 'Vibe Coding', type: 'Concept', description: 'Coding by prompting.', source_ids: ['src1'] },
    { id: 'e2', label: 'Codex Plugin', type: 'Technology', source_ids: ['src2'] },
    { id: 'e3', label: 'John Ousterhout', type: 'Person', description: null, source_ids: [] },
    { id: 'e4', label: 'Cody', type: 'Mascot', source_ids: ['src1'] },
  ],
  relations: [
    {
      relationship: 'DEPENDS_ON',
      description: null,
      source: { id: 'e1', label: 'Vibe Coding', type: 'Concept' },
      target: { id: 'e2', label: 'Codex Plugin', type: 'Technology' },
      source_ids: ['src1'],
    },
  ],
};

// ── Pure helpers ────────────────────────────────────────────────────────────

describe('groupResults', () => {
  it('groups in a fixed order and tags each result with what it is', () => {
    const groups = groupResults(RESULTS);
    expect(groups.map((g) => g.label)).toEqual(['Sessions', 'Sources', 'Concepts', 'Entities', 'Relations']);
    const tags = Object.fromEntries(groups.flatMap((g) => g.rows).map((r) => [r.title, r.tag]));
    expect(tags).toEqual({
      'Evolution of Vibe Coding': 'Session',
      'Claude Code docs': 'YouTube source',
      'Vibe Coding': 'Concept',
      'Codex Plugin': 'Technology',
      'John Ousterhout': 'Person',
      Cody: 'Mascot', // a type outside the legend keeps its own name
      'Vibe Coding depends on Codex Plugin': 'Relation',
    });
  });

  it('describes each result in one line, falling back when there is no description', () => {
    const rows = groupResults(RESULTS).flatMap((g) => g.rows);
    const detail = (title: string) => rows.find((r) => r.title === title)!.detail;
    expect(detail('Evolution of Vibe Coding')).toMatch(/· 2 sources$/);
    expect(detail('Vibe Coding')).toBe('Coding by prompting.');
    expect(detail('Codex Plugin')).toBe('In 1 source');
    expect(detail('John Ousterhout')).toBe('On your knowledge map');
    expect(detail('Vibe Coding depends on Codex Plugin')).toBe('Vibe Coding → Codex Plugin');
  });

  it('leaves empty groups out', () => {
    const groups = groupResults({ ...RESULTS, sessions: [], relations: [] });
    expect(groups.map((g) => g.kind)).toEqual(['source', 'concept', 'entity']);
    expect(groupResults(undefined)).toEqual([]);
  });
});

describe('pickScopeSource', () => {
  it('keeps the map where it is when a source on it holds the result', () => {
    expect(pickScopeSource(['a', 'b'], new Set(['b']), new Set(['a']))).toEqual({ sourceId: 'b', alreadyShown: true });
  });
  it("otherwise prefers the open session's source, then any", () => {
    expect(pickScopeSource(['a', 'b'], new Set(), new Set(['b']))).toEqual({ sourceId: 'b', alreadyShown: false });
    expect(pickScopeSource(['a', 'b'], new Set(), new Set())).toEqual({ sourceId: 'a', alreadyShown: false });
    expect(pickScopeSource([], new Set(), new Set())).toBeNull();
  });
});

describe('splitMatches', () => {
  it('splits around every case-insensitive match', () => {
    expect(splitMatches('Vibe coding, Coding', 'COD')).toEqual([
      { text: 'Vibe ', match: false },
      { text: 'cod', match: true },
      { text: 'ing, ', match: false },
      { text: 'Cod', match: true },
      { text: 'ing', match: false },
    ]);
    expect(splitMatches('abc', '  ')).toEqual([{ text: 'abc', match: false }]);
  });
});

// ── The search box ──────────────────────────────────────────────────────────

function renderSearch(onPick = vi.fn()) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <UniversalSearch enabled onPick={onPick} />
    </QueryClientProvider>
  );
  const input = screen.getByRole('combobox', { name: 'Search everything' });
  act(() => {
    input.focus();
  });
  return { onPick, input };
}

async function settle() {
  await act(async () => {
    vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS);
  });
  // Let the query's promise resolve and React render it
  await act(async () => {
    await Promise.resolve();
  });
}

describe('UniversalSearch', () => {
  beforeEach(() => {
    // jsdom lays nothing out, so it has no scrollIntoView
    Element.prototype.scrollIntoView = vi.fn();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    search.mockReset();
    search.mockResolvedValue(RESULTS);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders an inline input in the bar with no dropdown until the user types', () => {
    const { input } = renderSearch();
    expect(input).toHaveFocus();
    expect(input).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(screen.queryByText('Search everything in your workspace')).not.toBeInTheDocument();
  });

  it('waits for a pause in typing, then sends one request for the whole word', async () => {
    const { input } = renderSearch();
    for (const value of ['c', 'co', 'cod']) {
      fireEvent.change(input, { target: { value } });
      await act(async () => {
        vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS - 50);
      });
    }
    expect(search).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    await settle();
    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls[0]![0]).toBe('cod');
  });

  it('labels every result with what it is', async () => {
    const { input } = renderSearch();
    fireEvent.change(input, { target: { value: 'cod' } });
    await settle();
    const options = await screen.findAllByRole('option');
    expect(options).toHaveLength(7);
    expect(options[0]).toHaveTextContent('Session');
    expect(options[1]).toHaveTextContent('YouTube source');
    expect(options[6]).toHaveTextContent('Relation');
    expect(screen.getByRole('group', { name: 'Entities' })).toBeInTheDocument();
  });

  it('moves through results with the arrow keys and opens the highlighted one with Enter', async () => {
    const { input, onPick } = renderSearch();
    fireEvent.change(input, { target: { value: 'cod' } });
    await settle();
    const options = await screen.findAllByRole('option');
    expect(options[0]).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input).toHaveAttribute('aria-activedescendant', options[2]!.id);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ kind: 'concept', title: 'Vibe Coding' }));
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument(); // dropdown closed
    expect(input).toHaveValue('');
  });

  it('says so when nothing matches, and offers to clear', async () => {
    search.mockResolvedValue({ ...RESULTS, sessions: [], sources: [], entities: [], relations: [] });
    const { input } = renderSearch();
    fireEvent.change(input, { target: { value: 'zzz' } });
    await settle();
    expect(await screen.findByText('Nothing matches “zzz”')).toBeInTheDocument();
    // The empty state's own button (the box's × has the same name)
    fireEvent.click(screen.getByText('Clear search', { selector: 'button' }));
    expect(input).toHaveValue('');
    expect(input).toHaveFocus();
    expect(screen.queryByText('Nothing matches “zzz”')).not.toBeInTheDocument();
  });

  it('shows a way out when the search fails', async () => {
    search.mockRejectedValue(new Error('offline'));
    const { input } = renderSearch();
    fireEvent.change(input, { target: { value: 'cod' } });
    await settle();
    expect(await screen.findByText("Search didn't go through")).toBeInTheDocument();
    search.mockResolvedValue(RESULTS);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findAllByRole('option')).toHaveLength(7);
  });

  it("notes when the knowledge map couldn't be searched", async () => {
    search.mockResolvedValue({ ...RESULTS, entities: [], relations: [], graph_available: false });
    const { input } = renderSearch();
    fireEvent.change(input, { target: { value: 'cod' } });
    await settle();
    expect(await screen.findByText(/the knowledge map is unavailable/)).toBeInTheDocument();
  });

  it('focuses and blurs the inline input with Ctrl/⌘ K', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <UniversalSearch enabled onPick={vi.fn()} />
      </QueryClientProvider>
    );
    const input = screen.getByRole('combobox', { name: 'Search everything' });
    expect(input).not.toHaveFocus();
    act(() => {
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    });
    expect(input).toHaveFocus();
    act(() => {
      fireEvent.keyDown(window, { key: 'k', metaKey: true });
    });
    expect(input).not.toHaveFocus();
  });
});
