import type { EntityHit, RelationHit, SearchResults } from '@/api/search';
import type { Session } from '@/api/sessions';
import type { Source } from '@/api/sources';
import { formatRelativeTime, formatSessionTitle } from '@/lib/formatters';
import { OTHER_TYPE, typeBucket } from '../canvas/entityTypes';
import { prettyRelation } from '../canvas/graphView';
import { getSourceKind, getSourceSubtitle, getSourceTitle, KIND_META, type SourceKind } from '../sourceMeta';

/** What a result is. Concepts are ideas and methods; entities are the people, tools, organizations and papers. */
export type SearchKind = 'session' | 'source' | 'concept' | 'entity' | 'relation';

interface RowBase {
  /** Unique across all rows, for React keys and the option's DOM id. */
  key: string;
  title: string;
  /** One quiet line under the title. */
  detail: string;
  /** The identifier shown on the row: "Session", "YouTube source", "Person", "Relation", … */
  tag: string;
}

export type SearchRow =
  | (RowBase & { kind: 'session'; session: Session })
  | (RowBase & { kind: 'source'; source: Source; sourceKind: SourceKind })
  | (RowBase & { kind: 'concept' | 'entity'; entity: EntityHit })
  | (RowBase & { kind: 'relation'; relation: RelationHit });

export interface SearchGroup {
  kind: SearchKind;
  label: string;
  rows: SearchRow[];
}

// The order groups are listed in, and their headings
export const GROUP_LABELS: Record<SearchKind, string> = {
  session: 'Sessions',
  source: 'Sources',
  concept: 'Concepts',
  entity: 'Entities',
  relation: 'Relations',
};
const ORDER: SearchKind[] = ['session', 'source', 'concept', 'entity', 'relation'];

function plural(n: number, one: string) {
  return `${n} ${one}${n === 1 ? '' : 's'}`;
}

function sessionRow(session: Session): SearchRow {
  const when = formatRelativeTime(session.last_activity_at || session.created_at);
  const count = session.source_count ?? 0;
  return {
    kind: 'session',
    key: `session:${session.id}`,
    title: formatSessionTitle(session.title) || 'Research session',
    detail: count > 0 ? `${when} · ${plural(count, 'source')}` : when,
    tag: 'Session',
    session,
  };
}

function sourceRow(source: Source): SearchRow {
  const sourceKind = getSourceKind(source);
  return {
    kind: 'source',
    key: `source:${source.id}`,
    title: getSourceTitle(source),
    detail: getSourceSubtitle(source),
    tag: `${KIND_META[sourceKind].label} source`,
    source,
    sourceKind,
  };
}

function entityRow(entity: EntityHit): SearchRow {
  const bucket = typeBucket(entity.type);
  const isConcept = bucket.label === 'Concept';
  const mentions = entity.source_ids.length;
  // An entity's tag is its type, so a person reads "Person"; types outside the legend keep their own name
  let tag = bucket.label;
  if (bucket === OTHER_TYPE) tag = entity.type || 'Entity';
  return {
    kind: isConcept ? 'concept' : 'entity',
    key: `entity:${entity.id}`,
    title: entity.label,
    detail: entity.description?.trim() || (mentions > 0 ? `In ${plural(mentions, 'source')}` : 'On your knowledge map'),
    tag,
    entity,
  };
}

function relationRow(relation: RelationHit): SearchRow {
  return {
    kind: 'relation',
    key: `relation:${relation.source.id}:${relation.relationship}:${relation.target.id}`,
    title: `${relation.source.label} ${prettyRelation(relation.relationship)} ${relation.target.label}`,
    detail: relation.description?.trim() || `${relation.source.label} → ${relation.target.label}`,
    tag: 'Relation',
    relation,
  };
}

/** The results as groups in a fixed order (sessions, sources, concepts, entities, relations), empty ones left out. */
export function groupResults(results: SearchResults | undefined): SearchGroup[] {
  if (!results) return [];
  const rows: SearchRow[] = [
    ...results.sessions.map(sessionRow),
    ...results.sources.map(sourceRow),
    ...results.entities.map(entityRow),
    ...results.relations.map(relationRow),
  ];
  return ORDER.map((kind) => ({ kind, label: GROUP_LABELS[kind], rows: rows.filter((r) => r.kind === kind) })).filter(
    (g) => g.rows.length > 0
  );
}

/**
 * Where the map should open a concept or relation: a source already on it if one holds it, else one in the open
 * session, else any of the user's. Null when no source holds it.
 */
export function pickScopeSource(
  sourceIds: string[],
  onMap: ReadonlySet<string>,
  inSession: ReadonlySet<string>
): { sourceId: string; alreadyShown: boolean } | null {
  const shown = sourceIds.find((id) => onMap.has(id));
  if (shown) return { sourceId: shown, alreadyShown: true };
  const pick = sourceIds.find((id) => inSession.has(id)) ?? sourceIds[0];
  return pick ? { sourceId: pick, alreadyShown: false } : null;
}

/** Splits `text` around case-insensitive matches of `query`, for highlighting. */
export function splitMatches(text: string, query: string): Array<{ text: string; match: boolean }> {
  const q = query.trim().toLowerCase();
  if (!q) return [{ text, match: false }];
  const parts: Array<{ text: string; match: boolean }> = [];
  const lower = text.toLowerCase();
  let at = 0;
  for (let i = lower.indexOf(q); i !== -1; i = lower.indexOf(q, at)) {
    if (i > at) parts.push({ text: text.slice(at, i), match: false });
    parts.push({ text: text.slice(i, i + q.length), match: true });
    at = i + q.length;
  }
  if (at < text.length) parts.push({ text: text.slice(at), match: false });
  return parts;
}
