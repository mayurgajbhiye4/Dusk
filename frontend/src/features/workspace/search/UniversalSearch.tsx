import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ArrowRightLeft, Loader2, MessageSquare, Search, X } from 'lucide-react';
import { searchApi } from '@/api/search';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { useDebouncedValue } from '@/lib/useDebouncedValue';
import { cn } from '@/lib/utils';
import { KIND_ICON } from '../canvas/addSourceOptions';
import { typeBucket } from '../canvas/entityTypes';
import ShapeSwatch from '../canvas/ShapeSwatch';
import { groupResults, splitMatches, type SearchGroup, type SearchRow } from './searchRows';

// Searching waits for this long a pause in typing, so a word is one request, not one per letter
export const SEARCH_DEBOUNCE_MS = 250;
const PER_GROUP = 5;

const SHORTCUT_LABEL =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)
    ? '⌘K'
    : 'Ctrl K';

interface UniversalSearchProps {
  /** Off while signed out: there is nothing of the user's to search. */
  enabled: boolean;
  onPick: (row: SearchRow) => void;
}

type SearchView = 'loading' | 'error' | 'empty' | 'results';

function useSearchShortcut(enabled: boolean, inputRef: RefObject<HTMLInputElement>, setOpen: (open: boolean) => void) {
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'k') return;
      e.preventDefault();
      if (document.activeElement === inputRef.current) {
        setOpen(false);
        inputRef.current?.blur();
      } else {
        inputRef.current?.focus();
        inputRef.current?.select();
        if (inputRef.current?.value.trim()) setOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [enabled, inputRef, setOpen]);
}

function nextActiveRow(key: string, ctrlKey: boolean, rows: SearchRow[], at: number): SearchRow | undefined {
  if (key === 'ArrowDown') return rows[Math.min(at + 1, rows.length - 1)];
  if (key === 'ArrowUp') return rows[Math.max(at - 1, 0)];
  if (key === 'Home' && ctrlKey) return rows[0];
  if (key === 'End' && ctrlKey) return rows.at(-1);
  return undefined;
}

function getSearchView(hasData: boolean, isError: boolean, total: number, showingStale: boolean): SearchView {
  if (isError && !hasData) return 'error';
  if (!hasData) return 'loading';
  if (total === 0 && !showingStale) return 'empty';
  return 'results';
}

function getSearchStatus(opts: {
  showDropdown: boolean;
  isError: boolean;
  searching: boolean;
  total: number;
  isSuccess: boolean;
  term: string;
}): string {
  if (opts.showDropdown && opts.isError) return 'Search failed';
  if (opts.searching) return 'Searching';
  if (opts.showDropdown && opts.total === 0 && opts.isSuccess) return `No results for ${opts.term}`;
  if (opts.showDropdown && opts.total > 0) return `${opts.total} ${opts.total === 1 ? 'result' : 'results'}`;
  return '';
}

function handleEscapeKey(opts: {
  showDropdown: boolean;
  query: string;
  setOpen: (open: boolean) => void;
  setQuery: (q: string) => void;
  setActiveKey: (key: string | null) => void;
  inputRef: RefObject<HTMLInputElement>;
}) {
  if (opts.showDropdown) {
    opts.setOpen(false);
  } else if (opts.query) {
    opts.setQuery('');
    opts.setActiveKey(null);
  } else {
    opts.inputRef.current?.blur();
  }
}

/**
 * The top bar's Search: an inline input over everything of the user's (sessions, sources, the knowledge map's
 * concepts, entities and relations). Typing is debounced and searched on the server; the dropdown only opens to show
 * results (or loading/error/empty matches), and picking a result opens it where it lives.
 */
export default function UniversalSearch({ enabled, onPick }: Readonly<UniversalSearchProps>) {
  const [open, setOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  const [query, setQuery] = useState('');
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const listId = useId();
  const optionId = (key: string) => `${listId}-${key.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const trimmed = query.trim();
  const term = useDebouncedValue(trimmed, SEARCH_DEBOUNCE_MS);
  const showDropdown = open && trimmed.length > 0 && term.length > 0;

  const results = useQuery({
    queryKey: ['search', term],
    queryFn: ({ signal }) => searchApi.search(term, { limit: PER_GROUP, signal }),
    enabled: enabled && showDropdown,
    staleTime: 30_000,
    // The last results stay up while the next ones load, so the list doesn't blank out between keystrokes
    placeholderData: keepPreviousData,
  });

  const groups = useMemo(() => (term ? groupResults(results.data) : []), [results.data, term]);
  const rows = useMemo(() => groups.flatMap((g) => g.rows), [groups]);
  // The highlighted row: the one pointed or arrowed at while it's still listed, else the first
  const active = rows.find((r) => r.key === activeKey) ?? rows[0] ?? null;

  const typing = trimmed !== term;
  const searching = Boolean(trimmed) && (typing || results.isFetching);
  const showingStale = results.isPlaceholderData || typing;

  // The highlighted row stays in view as the arrow keys move it through a list longer than the panel
  const activeDomId = showDropdown && active ? optionId(active.key) : null;
  useEffect(() => {
    if (activeDomId) document.getElementById(activeDomId)?.scrollIntoView({ block: 'nearest' });
  }, [activeDomId]);

  useSearchShortcut(enabled, inputRef, setOpen);

  const pick = (row: SearchRow) => {
    setOpen(false);
    setQuery('');
    setActiveKey(null);
    inputRef.current?.blur();
    onPick(row);
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      handleEscapeKey({ showDropdown, query, setOpen, setQuery, setActiveKey, inputRef });
      return;
    }
    if (!showDropdown || !rows.length || !active) return;
    if (e.key === 'Enter' && !showingStale) {
      e.preventDefault();
      pick(active);
      return;
    }
    const next = nextActiveRow(e.key, e.ctrlKey, rows, rows.indexOf(active));
    if (!next) return;
    e.preventDefault();
    setActiveKey(next.key);
  };

  const total = rows.length;
  const view = getSearchView(Boolean(results.data), results.isError, total, showingStale);

  const clearQuery = () => {
    setQuery('');
    setActiveKey(null);
    setOpen(false);
    inputRef.current?.focus();
  };

  const status = getSearchStatus({
    showDropdown,
    isError: results.isError,
    searching,
    total,
    isSuccess: results.isSuccess,
    term,
  });

  return (
    <Popover
      open={showDropdown}
      onOpenChange={(next) => {
        if (!next) setOpen(false);
      }}
    >
      <PopoverAnchor asChild>
        <div
          ref={containerRef}
          className={cn(
            'group flex h-9 min-w-0 flex-1 items-center gap-2 rounded-full border pl-3 pr-1.5 transition-[border-color,background-color,box-shadow] duration-200',
            focused || showDropdown
              ? 'border-[var(--ws-accent)]/60 bg-[var(--ws-card-hover)] ring-2 ring-[var(--ws-accent-wash)]'
              : 'border-[var(--ws-line)] bg-[var(--ws-canvas)] hover:border-[var(--ws-line-strong)] hover:bg-[var(--ws-card-hover)]'
          )}
        >
          {searching ? (
            <Loader2 size={14} className="shrink-0 animate-spin text-[var(--ws-ink-faint)]" aria-hidden />
          ) : (
            <Search size={14} className="shrink-0 text-[var(--ws-ink-faint)] group-focus-within:text-[var(--ws-ink-soft)]" aria-hidden />
          )}
          <input
            ref={inputRef}
            type="search"
            role="combobox"
            aria-label="Search everything"
            aria-expanded={showDropdown}
            aria-controls={showDropdown ? listId : undefined}
            aria-autocomplete="list"
            aria-activedescendant={activeDomId ?? undefined}
            autoComplete="off"
            spellCheck={false}
            value={query}
            onFocus={() => {
              setFocused(true);
              if (query.trim()) setOpen(true);
            }}
            onBlur={() => setFocused(false)}
            onChange={(e) => {
              const next = e.target.value;
              setQuery(next);
              setOpen(Boolean(next.trim()));
            }}
            onKeyDown={onKeyDown}
            placeholder="Search…"
            title="Search sessions, sources, concepts and relations (Ctrl/⌘ K)"
            className="min-w-0 flex-1 bg-transparent text-base text-[var(--ws-ink)] outline-none placeholder:text-[var(--ws-ink-faint)] sm:text-[13.5px] [&::-webkit-search-cancel-button]:hidden"
          />
          <SearchInputTrailing query={query} focused={focused} onClear={clearQuery} />
        </div>
      </PopoverAnchor>

      <output className="sr-only" aria-live="polite">
        {status}
      </output>

      <PopoverContent
        align="start"
        sideOffset={14}
        collisionPadding={12}
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
        onInteractOutside={(e) => {
          if (containerRef.current?.contains(e.target as Node)) e.preventDefault();
        }}
        onFocusOutside={(e) => {
          if (containerRef.current?.contains(e.target as Node)) e.preventDefault();
        }}
        className="font-ui flex max-h-[min(520px,calc(100vh-96px))] w-[min(520px,calc(100vw-24px))] flex-col overflow-hidden p-0 text-[var(--ws-ink)]"
      >
        <div className={cn('min-h-0 flex-1 overflow-y-auto p-2 sidebar-scroll transition-opacity duration-150', showingStale && rows.length > 0 && 'opacity-60')}>
          {view === 'loading' && <LoadingRows />}
          {view === 'error' && (
            <Message title="Search didn't go through" body="Check your connection, then try again.">
              <button type="button" onClick={() => void results.refetch()} className={SECONDARY_BUTTON}>
                Try again
              </button>
            </Message>
          )}
          {view === 'empty' && (
            <Message title={`Nothing matches “${term}”`} body="Try another word, or a shorter one.">
              <button type="button" onClick={clearQuery} className={SECONDARY_BUTTON}>
                Clear search
              </button>
            </Message>
          )}
          {view === 'results' && (
            <SearchResultsList
              listId={listId}
              groups={groups}
              term={term}
              activeKey={active?.key ?? null}
              optionId={optionId}
              onPoint={setActiveKey}
              onPick={pick}
            />
          )}
          {results.data && !results.data.graph_available && (
            <p className="px-3 pb-1 pt-3 text-[12px] text-[var(--ws-ink-faint)]">
              Concepts and relations can't be searched right now: the knowledge map is unavailable.
            </p>
          )}
          {results.isError && results.data && (
            <p className="px-3 pb-1 pt-3 text-[12px] text-[var(--ws-danger)]" role="alert">
              The latest search didn't go through; these results are for an earlier one.
            </p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

const SECONDARY_BUTTON =
  'ui-press mt-4 h-9 rounded-lg border border-[var(--ws-line)] px-4 text-[13px] font-medium hover:border-[var(--ws-line-strong)] hover:bg-[var(--ws-card-hover)] cursor-pointer';

function SearchInputTrailing({ query, focused, onClear }: Readonly<{ query: string; focused: boolean; onClear: () => void }>) {
  if (query) {
    return (
      <button
        type="button"
        onClick={onClear}
        aria-label="Clear search"
        title="Clear search"
        className="ui-press grid h-6 w-6 shrink-0 place-items-center rounded-full text-[var(--ws-ink-faint)] hover:bg-[var(--ws-card)] hover:text-[var(--ws-ink)] cursor-pointer"
      >
        <X size={13} aria-hidden />
      </button>
    );
  }
  if (focused) return null;
  return (
    <kbd
      aria-hidden
      className="mr-0.5 hidden shrink-0 rounded-full border border-[var(--ws-line)] bg-[var(--ws-card)] px-1.5 py-0.5 font-mono text-[10.5px] leading-none text-[var(--ws-ink-faint)] sm:inline-block"
    >
      {SHORTCUT_LABEL}
    </kbd>
  );
}

function SearchResultsList({
  listId,
  groups,
  term,
  activeKey,
  optionId,
  onPoint,
  onPick,
}: Readonly<{
  listId: string;
  groups: SearchGroup[];
  term: string;
  activeKey: string | null;
  optionId: (key: string) => string;
  onPoint: (key: string) => void;
  onPick: (row: SearchRow) => void;
}>) {
  return (
    <div id={listId} role="listbox" tabIndex={-1} aria-label="Search results" className="flex flex-col gap-2">
      {groups.map((group) => (
        <div key={group.kind} role="group" aria-labelledby={`${listId}-${group.kind}`}>
          <p id={`${listId}-${group.kind}`} className="px-3 pb-1 pt-1.5 text-[11.5px] font-medium text-[var(--ws-ink-faint)]">
            {group.label}
          </p>
          {group.rows.map((row) => {
            const isActive = activeKey === row.key;
            return (
              <div
                key={row.key}
                id={optionId(row.key)}
                role="option"
                tabIndex={-1}
                aria-selected={isActive}
                onMouseMove={() => onPoint(row.key)}
                onClick={() => onPick(row)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onPick(row);
                  }
                }}
                className={cn(
                  'flex cursor-pointer select-none items-center gap-3 rounded-xl px-3 py-2',
                  isActive ? 'bg-[var(--ws-card-hover)]' : 'hover:bg-[var(--ws-card-hover)]'
                )}
              >
                <ResultRowContent row={row} query={term} />
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

function Message({ title, body, children }: Readonly<{ title: string; body: string; children?: ReactNode }>) {
  return (
    <div className="px-4 py-9 text-center">
      <p className="text-[14px] font-semibold [overflow-wrap:anywhere]">{title}</p>
      <p className="mt-1 text-[13px] text-[var(--ws-ink-soft)]">{body}</p>
      {children}
    </div>
  );
}

function LoadingRows() {
  return (
    <div className="flex flex-col gap-1" aria-busy="true" aria-label="Loading results">
      {['skeleton-a', 'skeleton-b', 'skeleton-c'].map((id) => (
        <div key={id} className="flex animate-pulse items-center gap-3 rounded-xl px-3 py-2.5">
          <div className="h-8 w-8 shrink-0 rounded-lg bg-[var(--ws-card-hover)]" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="h-3 w-3/5 rounded-full bg-[var(--ws-card-hover)]" />
            <div className="h-2.5 w-2/5 rounded-full bg-[var(--ws-card-hover)]" />
          </div>
        </div>
      ))}
    </div>
  );
}

function keyMatchParts(text: string, query: string) {
  const parts = splitMatches(text, query);
  const out: Array<{ text: string; match: boolean; key: string }> = [];
  let offset = 0;
  for (const part of parts) {
    out.push({ ...part, key: `${offset}-${part.text}` });
    offset += part.text.length;
  }
  return out;
}

function Highlight({ text, query }: Readonly<{ text: string; query: string }>) {
  const keyedParts = keyMatchParts(text, query);
  return (
    <>
      {keyedParts.map((part) =>
        part.match ? (
          <mark key={part.key} className="rounded-[3px] bg-[var(--ws-accent-wash)] text-inherit">
            {part.text}
          </mark>
        ) : (
          <span key={part.key}>{part.text}</span>
        )
      )}
    </>
  );
}

/** The row's identifier tile: the session bubble, the source's kind, the entity's map figure, or the relation arrows. */
function KindIcon({ row }: Readonly<{ row: SearchRow }>) {
  let icon: ReactNode;
  if (row.kind === 'session') icon = <MessageSquare size={14} aria-hidden />;
  else if (row.kind === 'source') {
    const Icon = KIND_ICON[row.sourceKind];
    icon = <Icon size={14} aria-hidden />;
  } else if (row.kind === 'relation') icon = <ArrowRightLeft size={14} aria-hidden />;
  else {
    const bucket = typeBucket(row.entity.type);
    icon = <ShapeSwatch shape={bucket.shape} color={bucket.color} size={13} />;
  }
  return (
    <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-[var(--ws-canvas)] text-[var(--ws-ink-soft)] ring-1 ring-[var(--ws-line)]">
      {icon}
    </span>
  );
}

function ResultRowContent({ row, query }: Readonly<{ row: SearchRow; query: string }>) {
  return (
    <>
      <KindIcon row={row} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-[14px] font-medium" title={row.title}>
          <Highlight text={row.title} query={query} />
        </p>
        <p className="truncate text-[12px] text-[var(--ws-ink-faint)]" title={row.detail}>
          {row.detail}
        </p>
      </div>
      <span className="max-w-[40%] shrink-0 truncate rounded-full border border-[var(--ws-line)] px-2 py-0.5 text-[11px] text-[var(--ws-ink-soft)]">
        {row.tag}
      </span>
    </>
  );
}
