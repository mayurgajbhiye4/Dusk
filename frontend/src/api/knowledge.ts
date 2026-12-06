import { apiClient } from './client';

export interface GraphNode {
  id: string;
  label: string;
  type: string;
  /** One-sentence summary from extraction; absent for sources, you, and entities extracted before descriptions existed. */
  description?: string | null;
}

export interface GraphEdge {
  source: string;
  target: string;
  relationship: string;
  description?: string | null;
}

export interface ReextractResult {
  queued: number;
  already_running: boolean;
}

export interface KnowledgeGraphData {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface CuriosityData {
  suggested_prompts: string[];
  curiosity_map: Array<{
    id: string;
    label: string;
    type: string;
    relationship: string;
  }>;
}

export interface GraphSummary {
  id: string;
  title: string;
  description?: string;
  type: string;
  source_id?: string;
  node_count: number;
  edge_count: number;
  top_entities: string[];
  created_at?: string;
}

export interface MindMapNodeDto {
  id: string;
  label: string;
  kind: 'root' | 'concept' | 'source';
  edge_label?: string | null;
  tone?: 'agree' | 'oppose' | 'neutral' | null;
  entity_id?: string | null;
  entity_type?: string | null;
  source_id?: string | null;
  description?: string | null;
  sample_prompt: string;
  children: MindMapNodeDto[];
}

export interface MindMapItemDto {
  id: string;
  title: string;
  relation_label: string;
  relationship: string;
  tone: 'agree' | 'oppose' | 'neutral';
  description?: string | null;
  source_label: string;
  target_label: string;
  source_ids: string[];
  concept_count: number;
  root: MindMapNodeDto;
}

export interface MindMapsResponse {
  mindmaps: MindMapItemDto[];
  total: number;
}

export interface MindMapExploreResponse {
  prompt: string;
  recorded: boolean;
}

export const knowledgeApi = {
  listGraphs: async (params?: { skip?: number; limit?: number }): Promise<GraphSummary[]> => {
    const { data } = await apiClient.get('/knowledge/graphs', { params });
    return data;
  },

  getKnowledgeGraph: async (graphId?: string): Promise<KnowledgeGraphData> => {
    const { data } = await apiClient.get('/knowledge/graph', {
      params: graphId ? { graph_id: graphId } : undefined,
    });
    return data;
  },

  getMindMaps: async (params?: { graphId?: string; sourceIds?: string[] }): Promise<MindMapsResponse> => {
    const query: Record<string, string> = {};
    if (params?.graphId) query.graph_id = params.graphId;
    if (params?.sourceIds && params.sourceIds.length > 0) query.source_ids = params.sourceIds.join(',');
    const { data } = await apiClient.get('/knowledge/mindmaps', { params: query });
    return data;
  },

  exploreMindMapEntity: async (payload: {
    entity_id: string;
    entity_label: string;
    root_label?: string;
    entity_type?: string;
    mindmap_id?: string;
  }): Promise<MindMapExploreResponse> => {
    const { data } = await apiClient.post('/knowledge/mindmaps/explore', payload);
    return data;
  },

  /** Re-extracts typed, described relations for every indexed source. Returns at once; the rebuild runs server-side. */
  reextractGraph: async (): Promise<ReextractResult> => {
    const { data } = await apiClient.post('/knowledge/graph/reextract');
    return data;
  },

  getCuriosity: async (refresh?: boolean): Promise<CuriosityData> => {
    const { data } = await apiClient.get('/knowledge/memory/curiosity', {
      params: refresh ? { refresh: true } : undefined,
    });
    return data;
  },

  recordInteraction: async (payload: {
    action: string;
    target_node_id: string;
    target_label?: string;
    target_type?: string;
  }) => {
    const { data } = await apiClient.post('/knowledge/memory/interact', payload);
    return data;
  },
};
