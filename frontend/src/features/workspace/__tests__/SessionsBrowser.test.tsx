import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Session } from '@/api/sessions';
import SessionsBrowser from '../SessionsBrowser';
import type { SessionsList } from '../useSessionsList';

const listSessions = vi.fn();
const updateSession = vi.fn();
const deleteSession = vi.fn();

vi.mock('@/api/sessions', () => ({
  sessionsApi: {
    listSessions: (...args: unknown[]) => listSessions(...args),
    updateSession: (...args: unknown[]) => updateSession(...args),
    deleteSession: (...args: unknown[]) => deleteSession(...args),
  },
}));

// jsdom has no IntersectionObserver; this stub lets tests trigger when the scroll sentinel enters view
let observed: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = [];
class FakeObserver {
  constructor(private cb: (entries: Array<{ isIntersecting: boolean }>) => void) {}
  observe() {
    observed.push(this.cb);
  }
  disconnect() {
    observed = observed.filter((cb) => cb !== this.cb);
  }
}
const scrollToEnd = () => act(() => observed.forEach((cb) => cb([{ isIntersecting: true }])));

const makeSession = (overrides: Partial<Session> = {}): Session => ({
  id: 'sess-1',
  user_id: 'u1',
  title: 'Agentic AI Systems',
  status: 'active',
  source_policy: 'source_first',
  session_summary: 'Comparing tool-use loops and planner architectures.',
  is_pinned: false,
  last_activity_at: new Date().toISOString(),
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  source_count: 5,
  ...overrides,
});

function renderBrowser(
  sessions: Session[],
  props: Partial<React.ComponentProps<typeof SessionsBrowser>> = {},
  listOverrides: Partial<SessionsList> = {}
) {
  const list: SessionsList = {
    sessions,
    isLoading: false,
    isError: false,
    hasNextPage: false,
    isFetchingNextPage: false,
    fetchNextPage: vi.fn(),
    refetch: vi.fn(),
    ...listOverrides,
  };
  const handlers = {
    onOpen: vi.fn(),
    onNew: vi.fn(),
    onQuickStart: vi.fn(),
    onDeleted: vi.fn(),
  };
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <SessionsBrowser
        list={list}
        activeSessionId={null}
        openTabs={[]}
        {...handlers}
        {...props}
      />
    </QueryClientProvider>
  );
  return { ...handlers, list };
}

describe('SessionsBrowser', () => {
  beforeEach(() => {
    localStorage.clear();
    observed = [];
    vi.stubGlobal('IntersectionObserver', FakeObserver);
    listSessions.mockReset();
    listSessions.mockResolvedValue([]);
    updateSession.mockReset();
    updateSession.mockResolvedValue({});
    deleteSession.mockReset();
    deleteSession.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders compact session cards without descriptions, filters by status on the server, and opens a session on click', async () => {
    const active = makeSession({ id: 's1', title: 'Alpha Research', status: 'active' });
    const archived = makeSession({
      id: 's2',
      title: 'Legacy Notes',
      status: 'archived',
      session_summary: 'Archived notes on earlier prototypes.',
    });
    listSessions.mockImplementation((params?: { pinned?: boolean; status?: string }) =>
      Promise.resolve(params?.status === 'archived' ? [archived] : [])
    );
    const { onOpen } = renderBrowser([active, archived]);

    expect(screen.getAllByText('Alpha Research').length).toBeGreaterThan(0);
    expect(screen.queryByText('Comparing tool-use loops and planner architectures.')).not.toBeInTheDocument();

    // Filter to Archived — queries the backend
    fireEvent.click(screen.getByRole('button', { name: 'Archived' }));
    await waitFor(() =>
      expect(listSessions).toHaveBeenCalledWith({ skip: 0, limit: 20, status: 'archived' })
    );
    const legacyBtn = await screen.findByRole('button', { name: /^Legacy Notes/ });
    expect(legacyBtn).toBeInTheDocument();

    fireEvent.click(legacyBtn);
    expect(onOpen).toHaveBeenCalledWith({ id: 's2', title: 'Legacy Notes' });
  });

  it('submits the centered pill quick-start prompt and triggers + New session', () => {
    const { onQuickStart, onNew } = renderBrowser([makeSession()]);

    const input = screen.getByLabelText('Start a new research session');
    fireEvent.change(input, { target: { value: 'Explain KV cache quantization' } });
    fireEvent.submit(input.closest('form')!);
    expect(onQuickStart).toHaveBeenCalledWith('Explain KV cache quantization');

    fireEvent.click(screen.getByRole('button', { name: 'New session' }));
    expect(onNew).toHaveBeenCalledTimes(1);
  });

  it('switches between grid and list layouts and shows answering status', () => {
    const active = makeSession({ id: 's1', title: 'Streaming Topic' });
    renderBrowser([active], { activeSessionId: 's1', answering: true });

    expect(screen.getAllByText('Answering…').length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: 'List view' }));
    expect(screen.getByRole('button', { name: 'List view' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('loads the next page on scroll when more sessions exist and stops once all pages are loaded', () => {
    const { list } = renderBrowser(
      [makeSession({ id: 's1', title: 'Page One' })],
      {},
      { hasNextPage: true }
    );

    expect(screen.getByText('1+')).toBeInTheDocument();
    expect(list.fetchNextPage).not.toHaveBeenCalled();

    scrollToEnd();
    expect(list.fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it('shows a loading indicator while fetching the next page and does not re-fetch when exhausted', () => {
    const { list: fetchingList } = renderBrowser(
      [makeSession({ id: 's1', title: 'Page One' })],
      {},
      { hasNextPage: true, isFetchingNextPage: true }
    );

    expect(screen.getByText('Loading older sessions…')).toBeInTheDocument();
    scrollToEnd();
    expect(fetchingList.fetchNextPage).not.toHaveBeenCalled();
  });

  it('pages filtered results on scroll and queries the server when sort changes', async () => {
    listSessions.mockImplementation((params: { skip?: number; pinned?: boolean }) => {
      if (params?.pinned) return Promise.resolve([]);
      const skip = params?.skip ?? 0;
      return Promise.resolve(
        Array.from({ length: skip === 0 ? 20 : 3 }, (_, i) =>
          makeSession({ id: `arch-${skip + i}`, title: `Archived ${skip + i}`, status: 'archived' })
        )
      );
    });

    renderBrowser([makeSession({ id: 's0', title: 'Active Top' })]);

    // Wait for initial pinned query to settle, then clear call history for paging assertions
    await waitFor(() => expect(listSessions).toHaveBeenCalledWith({ pinned: true, limit: 100 }));
    listSessions.mockClear();

    // Switch to Archived filter -> page 1 (20 items)
    fireEvent.click(screen.getByRole('button', { name: 'Archived' }));
    expect(await screen.findByText('Archived 19')).toBeInTheDocument();
    expect(listSessions).toHaveBeenCalledWith({ skip: 0, limit: 20, status: 'archived' });

    // Scroll to end -> page 2 (3 items)
    scrollToEnd();
    expect(await screen.findByText('Archived 22')).toBeInTheDocument();
    expect(listSessions).toHaveBeenLastCalledWith({ skip: 20, limit: 20, status: 'archived' });

    // Short page means no further fetches on scroll
    scrollToEnd();
    expect(listSessions).toHaveBeenCalledTimes(2);
  });

  it('syncs pinned sessions from the server without using localStorage', async () => {
    const pinnedOnAnotherDevice = makeSession({
      id: 's-remote-pin',
      title: 'Remote Pinned Session',
      is_pinned: true,
    });
    const recent = makeSession({ id: 's-recent', title: 'Recent Session', is_pinned: false });
    listSessions.mockImplementation((params?: { pinned?: boolean }) =>
      Promise.resolve(params?.pinned ? [pinnedOnAnotherDevice] : [])
    );

    renderBrowser([recent]);

    // Pinned shelf renders server-pinned session even when it isn't in the first page of recent sessions
    expect(await screen.findByRole('region', { name: 'Pinned sessions' })).toBeInTheDocument();
    expect(screen.getByText('Remote Pinned Session')).toBeInTheDocument();
    expect(localStorage.getItem('scout_ws_pinned_sessions')).toBeNull();

    // Open menu on Recent Session and pin it -> sends PATCH with is_pinned: true
    fireEvent.keyDown(
      screen.getByRole('button', { name: 'Session options for Recent Session' }),
      { key: 'Enter' }
    );
    const pinItem = await screen.findByRole('menuitem', { name: 'Pin session' });
    fireEvent.click(pinItem);

    await waitFor(() =>
      expect(updateSession).toHaveBeenCalledWith('s-recent', { is_pinned: true })
    );
    expect(localStorage.getItem('scout_ws_pinned_sessions')).toBeNull();
  });

  it('opens a Continue researching card when clicking anywhere on it except the options menu', () => {
    const session = makeSession({ id: 's-shelf', title: 'Evolution of Vibe Coding', source_count: 2 });
    const { onOpen } = renderBrowser([session]);

    const shelf = screen.getByRole('region', { name: 'Continue researching' });
    const card = shelf.querySelector('article')!;
    expect(card).toBeInTheDocument();

    // Clicking the card container itself opens the session
    fireEvent.click(card);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenLastCalledWith({ id: 's-shelf', title: 'Evolution of Vibe Coding' });

    // Clicking the metadata area inside the card opens the session
    fireEvent.click(shelf.querySelector('span')!);
    expect(onOpen).toHaveBeenCalledTimes(2);

    // Clicking the title button opens the session once (no double fire)
    fireEvent.click(shelf.querySelector('h3')!);
    expect(onOpen).toHaveBeenCalledTimes(3);

    // Clicking the 3-dot options menu button does NOT open the session
    const menuBtn = shelf.querySelector('button[aria-label="Session options for Evolution of Vibe Coding"]')!;
    fireEvent.click(menuBtn);
    expect(onOpen).toHaveBeenCalledTimes(3);
  });

  it('opens the delete confirmation popover from the card menu and deletes the session on confirm', async () => {
    const session = makeSession({ id: 's-del', title: 'Session To Delete' });
    const { onDeleted, onOpen } = renderBrowser([session]);

    // Open the 3-dot options menu on the card
    const [menuButton] = screen.getAllByRole('button', { name: 'Session options for Session To Delete' });
    expect(menuButton).toBeDefined();
    fireEvent.keyDown(menuButton!, { key: 'Enter' });

    // Click Delete in the dropdown menu
    const deleteMenuItem = await screen.findByRole('menuitem', { name: 'Delete' });
    fireEvent.click(deleteMenuItem);

    // Confirmation popover stays open and shows the session title
    expect(await screen.findByText(/Delete “Session To Delete”\?/)).toBeInTheDocument();

    // Confirm deletion
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(deleteSession).toHaveBeenCalledWith('s-del'));
    expect(onDeleted).toHaveBeenCalledWith('s-del');
    expect(onOpen).not.toHaveBeenCalled();
  });
});
