import type { Source } from '@/api/sources';
import { getSourceTitle } from '../sourceMeta';
import type { WorkspaceLink, WorkspaceNode } from '../useWorkspaceData';
import { isConceptRelation, prettyRelation, relationTone } from './graphView';

export type MindMapNodeKind = 'root' | 'concept' | 'source';

export interface MindMapTreeNode {
  id: string;
  label: string;
  kind: MindMapNodeKind;
  /** Human-readable relationship from parent to this node, e.g. "enables". */
  edgeLabel?: string;
  tone?: 'agree' | 'oppose' | 'neutral';
  /** Knowledge-graph entity id when `kind === 'concept'`. */
  entityId?: string;
  entityType?: string;
  /** Source id when `kind === 'source'`. */
  sourceId?: string;
  /** Optional summary text for tooltips or subtitles. */
  description?: string;
  /** Pre-formatted NotebookLM-style discussion prompt triggered when clicking this entity. */
  samplePrompt?: string;
  children: MindMapTreeNode[];
}

/**
 * Builds the contextual discussion prompt triggered when a user clicks an entity in the Mind Map.
 * Example: "Discuss what these sources say about Ancient Philosophies of Life, in the larger context of Philosophical & Practical Paths to Well-Being and Happiness."
 */
export function buildMindMapPrompt(entityLabel: string, rootLabel?: string): string {
  const entity = entityLabel.replace(/\s+/g, ' ').trim();
  const root = (rootLabel ?? '').replace(/\s+/g, ' ').trim();
  if (!entity) return root ? `Discuss what these sources say about ${root}.` : '';
  if (!root || entity.toLowerCase() === root.toLowerCase()) {
    return `Discuss what these sources say about ${entity}.`;
  }
  return `Discuss what these sources say about ${entity}, in the larger context of ${root}.`;
}

export interface MindMapItem {
  id: string;
  title: string;
  relationLabel: string;
  relationship: string;
  tone: 'agree' | 'oppose' | 'neutral';
  description?: string;
  sourceLabel: string;
  targetLabel: string;
  /** All distinct source IDs supporting the concepts in this mind map. */
  sourceIds: string[];
  /** Number of distinct concepts reachable in this mind map. */
  conceptCount: number;
  root: MindMapTreeNode;
}

interface NeighborEdge {
  other: WorkspaceNode;
  relationship: string;
  description?: string;
  outgoing: boolean;
}

const MAX_DEPTH = 3;
const MAX_NEIGHBORS_PER_NODE = 6;
const MAX_SOURCES_PER_NODE = 3;

function buildConceptAdjacency(
  nodesById: Map<string, WorkspaceNode>,
  links: WorkspaceLink[]
): Map<string, NeighborEdge[]> {
  const adj = new Map<string, NeighborEdge[]>();
  const add = (fromId: string, edge: NeighborEdge) => {
    const list = adj.get(fromId);
    if (list) list.push(edge);
    else adj.set(fromId, [edge]);
  };

  for (const link of links) {
    if (!isConceptRelation(link.relationship)) continue;
    if (link.source === link.target) continue;
    const src = nodesById.get(link.source);
    const tgt = nodesById.get(link.target);
    if (!src || !tgt || src.isSource || src.isUser || tgt.isSource || tgt.isUser) continue;
    add(src.id, { other: tgt, relationship: link.relationship, description: link.description, outgoing: true });
    add(tgt.id, { other: src, relationship: link.relationship, description: link.description, outgoing: false });
  }

  // Sort neighbors deterministically: most connected first, then alphabetical
  adj.forEach((list) => {
    list.sort((a, b) => b.other.degree - a.other.degree || a.other.label.localeCompare(b.other.label));
  });
  return adj;
}

function buildSourceLeaves(
  node: WorkspaceNode,
  pathPrefix: string,
  rootLabel: string,
  sourcesById: Map<string, Source>,
  collectedSourceIds: Set<string>
): MindMapTreeNode[] {
  const leaves: MindMapTreeNode[] = [];
  const seen = new Set<string>();
  for (const sid of node.sourceIds) {
    collectedSourceIds.add(sid);
    if (seen.has(sid) || leaves.length >= MAX_SOURCES_PER_NODE) continue;
    seen.add(sid);
    const src = sourcesById.get(sid);
    if (!src) continue;
    const title = getSourceTitle(src);
    leaves.push({
      id: `${pathPrefix}::src::${sid}`,
      label: title,
      kind: 'source',
      sourceId: sid,
      edgeLabel: 'mentioned in',
      samplePrompt: buildMindMapPrompt(title, rootLabel),
      children: [],
    });
  }
  return leaves;
}

function buildConceptBranch(
  node: WorkspaceNode,
  pathPrefix: string,
  depth: number,
  rootLabel: string,
  adj: Map<string, NeighborEdge[]>,
  visited: Set<string>,
  sourcesById: Map<string, Source>,
  collectedConceptIds: Set<string>,
  collectedSourceIds: Set<string>,
  edgeMeta?: { relationship: string; description?: string }
): MindMapTreeNode {
  collectedConceptIds.add(node.id);
  const nodeKey = `${pathPrefix}::${node.id}`;
  const children: MindMapTreeNode[] = [];

  if (depth < MAX_DEPTH) {
    const neighbors = adj.get(node.id) ?? [];
    const seenNeighborIds = new Set<string>();
    let addedConcepts = 0;

    for (const edge of neighbors) {
      if (addedConcepts >= MAX_NEIGHBORS_PER_NODE) break;
      if (visited.has(edge.other.id) || seenNeighborIds.has(edge.other.id)) continue;
      seenNeighborIds.add(edge.other.id);
      const nextVisited = new Set(visited);
      nextVisited.add(edge.other.id);
      children.push(
        buildConceptBranch(
          edge.other,
          nodeKey,
          depth + 1,
          rootLabel,
          adj,
          nextVisited,
          sourcesById,
          collectedConceptIds,
          collectedSourceIds,
          { relationship: edge.relationship, description: edge.description }
        )
      );
      addedConcepts += 1;
    }
  }

  // Attach supporting source leaves so every concept can expand to its grounding sources
  const sourceLeaves = buildSourceLeaves(node, nodeKey, rootLabel, sourcesById, collectedSourceIds);
  children.push(...sourceLeaves);

  return {
    id: nodeKey,
    label: node.label,
    kind: 'concept',
    entityId: node.id,
    entityType: node.type,
    description: edgeMeta?.description || node.description,
    edgeLabel: edgeMeta ? prettyRelation(edgeMeta.relationship) : undefined,
    tone: edgeMeta ? relationTone(edgeMeta.relationship) : undefined,
    samplePrompt: buildMindMapPrompt(node.label, rootLabel),
    children,
  };
}

/**
 * Builds one expandable Mind Map per concept relation in `visibleLinks`.
 * Expanding branches walks the broader `contextLinks` (all concept relations in the active scope)
 * and attaches supporting source documents as leaf nodes.
 */
export function buildMindMaps(
  scopedNodes: WorkspaceNode[],
  visibleLinks: WorkspaceLink[],
  contextLinks: WorkspaceLink[],
  sourcesById: Map<string, Source>
): MindMapItem[] {
  const nodesById = new Map<string, WorkspaceNode>();
  for (const n of scopedNodes) nodesById.set(n.id, n);

  const adj = buildConceptAdjacency(nodesById, contextLinks);
  const seenRelations = new Set<string>();
  const items: Array<{ item: MindMapItem; score: number }> = [];

  for (const link of visibleLinks) {
    if (!isConceptRelation(link.relationship)) continue;
    if (link.source === link.target) continue;
    const src = nodesById.get(link.source);
    const tgt = nodesById.get(link.target);
    if (!src || !tgt || src.isSource || src.isUser || tgt.isSource || tgt.isUser) continue;

    const id = `${src.id}::${link.relationship}::${tgt.id}`;
    if (seenRelations.has(id)) continue;
    seenRelations.add(id);

    const relationLabel = prettyRelation(link.relationship);
    const tone = relationTone(link.relationship);
    const collectedConceptIds = new Set<string>([src.id, tgt.id]);
    const collectedSourceIds = new Set<string>();

    const title = `${src.label} → ${tgt.label}`;
    const rootLabel = `${src.label} · ${relationLabel} · ${tgt.label}`;

    // Seed visited with both endpoints so the two main branches don't loop straight back into each other
    const seedVisited = new Set<string>([src.id, tgt.id]);
    const leftBranch = buildConceptBranch(
      src,
      `${id}::L`,
      1,
      rootLabel,
      adj,
      seedVisited,
      sourcesById,
      collectedConceptIds,
      collectedSourceIds
    );
    const rightBranch = buildConceptBranch(
      tgt,
      `${id}::R`,
      1,
      rootLabel,
      adj,
      seedVisited,
      sourcesById,
      collectedConceptIds,
      collectedSourceIds,
      { relationship: link.relationship, description: link.description }
    );

    const root: MindMapTreeNode = {
      id: `${id}::root`,
      label: rootLabel,
      kind: 'root',
      tone,
      description: link.description,
      samplePrompt: buildMindMapPrompt(rootLabel),
      children: [leftBranch, rightBranch],
    };

    items.push({
      score: src.degree + tgt.degree + collectedConceptIds.size,
      item: {
        id,
        title,
        relationLabel,
        relationship: link.relationship,
        tone,
        description: link.description,
        sourceLabel: src.label,
        targetLabel: tgt.label,
        sourceIds: [...collectedSourceIds],
        conceptCount: collectedConceptIds.size,
        root,
      },
    });
  }

  items.sort((a, b) => b.score - a.score || a.item.title.localeCompare(b.item.title));
  return items.map((entry) => entry.item);
}

/** Collects all node IDs in a tree that have children (used for "Expand all"). */
export function collectExpandableIds(root: MindMapTreeNode): Set<string> {
  const ids = new Set<string>();
  const walk = (node: MindMapTreeNode) => {
    if (node.children.length > 0) {
      ids.add(node.id);
      node.children.forEach(walk);
    }
  };
  walk(root);
  return ids;
}
