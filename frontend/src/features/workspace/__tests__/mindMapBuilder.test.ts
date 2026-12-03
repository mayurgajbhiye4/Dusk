import { describe, it, expect } from 'vitest';
import type { Source } from '@/api/sources';
import type { WorkspaceLink, WorkspaceNode } from '../useWorkspaceData';
import { buildMindMapPrompt, buildMindMaps, collectExpandableIds } from '../canvas/mindMapBuilder';

const concept = (id: string, label: string, degree = 1, sourceIds: string[] = []): WorkspaceNode => ({
  id,
  label,
  type: 'Concept',
  isSource: false,
  isUser: false,
  degree,
  sourceIds,
});

const sourceDoc = (id: string, title: string): Source =>
  ({
    id,
    title,
    source_type: 'web',
    status: 'indexed',
    canonical_uri: `https://example.com/${id}`,
  }) as unknown as Source;

const link = (source: string, target: string, relationship: string, description?: string): WorkspaceLink => ({
  source,
  target,
  relationship,
  description,
});

describe('buildMindMaps', () => {
  it('builds one mind map per concept relation and excludes MENTIONS/self-loops', () => {
    const nodes: WorkspaceNode[] = [
      { id: 'src1', label: 'Paper', type: 'Source', isSource: true, isUser: false, degree: 2, sourceIds: [] },
      concept('a', 'Transformers', 3, ['src1']),
      concept('b', 'Self-Attention', 2, ['src1']),
      concept('c', 'Positional Encoding', 1, ['src1']),
    ];
    const links: WorkspaceLink[] = [
      link('src1', 'a', 'MENTIONS'),
      link('a', 'a', 'RELATES_TO'),
      link('a', 'b', 'USES', 'Transformers rely on self-attention.'),
      link('b', 'c', 'REQUIRES'),
    ];
    const sources = new Map<string, Source>([['src1', sourceDoc('src1', 'Attention Is All You Need')]]);

    const maps = buildMindMaps(nodes, links, links, sources);
    expect(maps).toHaveLength(2);
    expect(maps[0]).toMatchObject({
      title: 'Transformers → Self-Attention',
      relationLabel: 'uses',
      sourceIds: ['src1'],
    });
    expect(maps[0]!.root.children).toHaveLength(2);
    expect(maps[0]!.root.children[0]!.label).toBe('Transformers');
    expect(maps[0]!.root.children[1]!.label).toBe('Self-Attention');
    // Self-Attention expands to Positional Encoding + its source leaf
    const selfAttnChildren = maps[0]!.root.children[1]!.children;
    expect(selfAttnChildren.some((c) => c.label === 'Positional Encoding')).toBe(true);
    expect(selfAttnChildren.some((c) => c.kind === 'source' && c.label === 'Attention Is All You Need')).toBe(true);
  });

  it('respects relation filtering while still expanding deeper context branches', () => {
    const nodes = [concept('a', 'A', 2), concept('b', 'B', 2), concept('c', 'C', 1)];
    const allLinks = [link('a', 'b', 'ENABLES'), link('b', 'c', 'CONFLICTS_WITH')];
    const filteredLinks = [allLinks[0]!];

    const maps = buildMindMaps(nodes, filteredLinks, allLinks, new Map());
    expect(maps).toHaveLength(1);
    expect(maps[0]!.tone).toBe('agree');
    // B still expands to C from contextLinks
    expect(maps[0]!.root.children[1]!.children.map((c) => c.label)).toEqual(['C']);
  });

  it('collects all expandable node IDs for expand-all', () => {
    const nodes = [concept('a', 'A', 2), concept('b', 'B', 2), concept('c', 'C', 1)];
    const links = [link('a', 'b', 'ENABLES'), link('b', 'c', 'USES')];
    const maps = buildMindMaps(nodes, links, links, new Map());
    const expandable = collectExpandableIds(maps[0]!.root);
    expect(expandable.has(maps[0]!.root.id)).toBe(true);
    expect(expandable.has(maps[0]!.root.children[1]!.id)).toBe(true);
  });

  it('builds the contextual sample prompt for mind map entities', () => {
    expect(
      buildMindMapPrompt(
        'Ancient Philosophies of Life',
        'Philosophical & Practical Paths to Well-Being and Happiness'
      )
    ).toBe(
      'Discuss what these sources say about Ancient Philosophies of Life, in the larger context of Philosophical & Practical Paths to Well-Being and Happiness.'
    );
    expect(buildMindMapPrompt('Stoicism', 'Stoicism')).toBe(
      'Discuss what these sources say about Stoicism.'
    );
  });
});
