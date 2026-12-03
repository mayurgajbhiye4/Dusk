/**
 * Live research activity for the reply being generated: each library search, the evidence check
 * (with any off-topic sources it set aside), and any rewritten-query retry. Built from the
 * chat stream's progress events.
 */

import type { ResearchTrace } from '@/api/chat';

export type SearchSource = 'library';
export type ActivityState = 'active' | 'done' | 'warn';

export interface ResearchActivityItem {
  id: number;
  kind: 'search' | 'check' | 'retry' | 'write';
  source?: SearchSource;
  label: string;
  detail?: string;
  state: ActivityState;
}

/** The progress fields of one chat stream event. */
export interface ResearchProgressEvent {
  status?: string;
  stage?: string;
  source?: string;
  query?: string;
  found?: number;
  sufficient?: boolean | null;
  reason?: string;
  /** Off-topic sources the evidence check set aside */
  dropped?: number;
  /** The queries of the search the evidence check planned next */
  queries?: string[];
  retry?: { source: string; query: string; attempt: number; max_attempts: number };
}

const RETRY_LABEL: Record<SearchSource, string> = {
  library: 'Retrying your library',
};

function checkDetail(event: ResearchProgressEvent): string | undefined {
  let dropped = '';
  if (event.dropped) {
    const suffix = event.dropped === 1 ? '' : 's';
    dropped = `set aside ${event.dropped} off-topic source${suffix}`;
  }
  return [event.reason, dropped].filter(Boolean).join(' · ') || undefined;
}

export function foundLabel(_source: string, found?: number): string {
  if (found === undefined) return '';
  if (found === 0) return 'nothing relevant';
  return `${found} relevant passage${found === 1 ? '' : 's'}`;
}

let nextId = 0;

/** Marks whatever is still running as finished before a new stage starts. */
const settle = (items: ResearchActivityItem[]) =>
  items.map((item) => (item.state === 'active' ? { ...item, state: 'done' as const } : item));

const updateLast = (
  items: ResearchActivityItem[],
  kind: ResearchActivityItem['kind'],
  update: (item: ResearchActivityItem) => ResearchActivityItem | null
) => {
  const index = items.map((i) => i.kind).lastIndexOf(kind);
  const target = items[index];
  if (!target) return items;
  const updated = update(target);
  return updated ? items.map((item, i) => (i === index ? updated : item)) : items.filter((_, i) => i !== index);
};

function searchStepLabel(isRetry: boolean): string {
  return isRetry ? 'Searching your library again' : 'Searching your library and knowledge graph';
}

function applyStepEvent(items: ResearchActivityItem[], event: ResearchProgressEvent): ResearchActivityItem[] {
  if (event.stage === 'retrieve') {
    const isRetry = Boolean(event.query);
    return [
      ...settle(items),
      {
        id: nextId++,
        kind: 'search',
        source: 'library',
        label: searchStepLabel(isRetry),
        detail: isRetry ? `“${event.query}”` : undefined,
        state: 'active',
      },
    ];
  }
  if (event.stage === 'evaluate') {
    return [...settle(items), { id: nextId++, kind: 'check', label: 'Checking the evidence', state: 'active' }];
  }
  if (event.stage === 'generate') {
    return [...settle(items), { id: nextId++, kind: 'write', label: 'Writing the answer', state: 'active' }];
  }
  return items;
}

function applySearchEvent(items: ResearchActivityItem[], event: ResearchProgressEvent): ResearchActivityItem[] {
  return updateLast(items, 'search', (item) => {
    const found = foundLabel(item.source ?? 'library', event.found);
    return {
      ...item,
      detail: [item.detail, found].filter(Boolean).join(' · ') || undefined,
      state: event.found === 0 ? 'warn' : 'done',
    };
  });
}

function applyEvidenceEvent(items: ResearchActivityItem[], event: ResearchProgressEvent): ResearchActivityItem[] {
  // No verdict means nothing was graded (small talk or ungraded library hit): drop the row
  if (event.sufficient === null || event.sufficient === undefined) return updateLast(items, 'check', () => null);
  const checked = updateLast(items, 'check', (item) => ({
    ...item,
    label: event.sufficient ? 'Evidence is sufficient' : 'Evidence is insufficient',
    detail: checkDetail(event),
    state: event.sufficient ? 'done' : 'warn',
  }));
  if (!event.retry) return checked;

  const queryCount = event.queries?.length ?? 1;
  return [
    ...checked,
    {
      id: nextId++,
      kind: 'retry',
      source: 'library',
      label: RETRY_LABEL.library,
      detail: queryCount > 1 ? `Split into ${queryCount} queries` : 'Rewrote the query',
      state: 'done',
    },
  ];
}

export function applyResearchEvent(items: ResearchActivityItem[], event: ResearchProgressEvent): ResearchActivityItem[] {
  if (event.status === 'step') return applyStepEvent(items, event);
  if (event.status === 'search') return applySearchEvent(items, event);
  if (event.status === 'evidence') return applyEvidenceEvent(items, event);
  return items;
}

/**
 * Where a reply being generated is in the answer half of the pipeline: 0 retrieval, 1 the corrective agent,
 * 2 the cited answer. A retry sends it back to retrieval, which the pipeline draws as its loop.
 */
export function answerStage(items: ResearchActivityItem[], streaming: boolean): 0 | 1 | 2 {
  const last = items.at(-1);
  if (streaming || last?.kind === 'write') return 2;
  if (last?.kind === 'check' || last?.kind === 'retry') return 1;
  return 0;
}

/** Past-tense wording for a finished step, so a settled timeline reads as a record rather than live progress. */
const PAST_LABEL: Record<string, string> = {
  'Searching your library and knowledge graph': 'Searched your library and knowledge graph',
  'Searching your library again': 'Searched your library again',
  'Checking the evidence': 'Checked the evidence',
  'Writing the answer': 'Wrote the answer',
  'Retrying your library': 'Retried your library',
};

export function pastLabel(item: ResearchActivityItem): string {
  return item.state === 'active' ? item.label : PAST_LABEL[item.label] ?? item.label;
}

/** The research trace saved with a finished answer, as the same steps the live timeline showed. */
export function traceToActivity(trace: ResearchTrace | null | undefined): ResearchActivityItem[] {
  if (!trace?.searches.length) return [];
  const items: ResearchActivityItem[] = trace.searches.map((search, i) => {
    const label = i > 0 ? 'Searched your library again' : 'Searched your library and knowledge graph';
    const found = foundLabel('library', search.found);
    return {
      id: i,
      kind: 'search',
      source: 'library',
      label,
      detail: [i > 0 && search.query ? `“${search.query}”` : '', found].filter(Boolean).join(' · ') || undefined,
      state: search.found === 0 ? 'warn' : 'done',
    };
  });
  if (trace.verdict) {
    items.push({
      id: items.length,
      kind: 'check',
      label: trace.verdict.sufficient ? 'Evidence was sufficient' : 'Evidence fell short',
      detail: trace.verdict.reason || undefined,
      state: trace.verdict.sufficient ? 'done' : 'warn',
    });
  }
  items.push({ id: items.length, kind: 'write', label: 'Wrote the answer', state: 'done' });
  return items;
}

function formatTimes(count: number): string {
  if (count === 1) return 'once';
  if (count === 2) return 'twice';
  return `${count} times`;
}

/** One line for a collapsed timeline, e.g. "Searched your library twice · 9 results". */
export function traceSummary(trace: ResearchTrace | null | undefined): string {
  const searches = trace?.searches ?? [];
  if (searches.length === 0) return 'Research steps';
  const times = formatTimes(searches.length);
  const results = searches.reduce((sum, s) => sum + (s.found ?? 0), 0);
  return `Searched your library ${times} · ${results} result${results === 1 ? '' : 's'}`;
}
