import { apiClient } from './client';
import type { Session } from './sessions';
import type { Source } from './sources';

export interface EntityRef {
  id: string;
  label: string;
  type: string;
}

/** A concept, person, technology, … on the user's knowledge map, with the user's sources that mention it. */
export interface EntityHit extends EntityRef {
  description?: string | null;
  source_ids: string[];
}

/** A typed relation, read as "source RELATIONSHIP target", with the user's sources that hold it. */
export interface RelationHit {
  relationship: string;
  description?: string | null;
  source: EntityRef;
  target: EntityRef;
  source_ids: string[];
}

export interface SearchResults {
  query: string;
  sessions: Session[];
  sources: Source[];
  entities: EntityHit[];
  relations: RelationHit[];
  /** False when the knowledge graph couldn't be searched, so no concepts doesn't mean none match. */
  graph_available: boolean;
}

export const searchApi = {
  /** The user's sessions, sources, concepts and relations matching `q`, up to `limit` of each, best first. */
  search: async (q: string, opts?: { limit?: number; signal?: AbortSignal }) => {
    const res = await apiClient.get('/search', { params: { q, limit: opts?.limit }, signal: opts?.signal });
    return res.data as SearchResults;
  },
};
