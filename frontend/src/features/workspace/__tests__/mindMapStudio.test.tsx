import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { Source } from '@/api/sources';
import type { WorkspaceLink, WorkspaceNode } from '../useWorkspaceData';
import { buildMindMapPrompt, buildMindMaps } from '../canvas/mindMapBuilder';
import MindMapStudio from '../canvas/MindMapStudio';

vi.mock('@/api/knowledge', () => ({
  knowledgeApi: {
    exploreMindMapEntity: vi.fn().mockResolvedValue({ prompt: '', recorded: true }),
  },
}));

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

describe('MindMapStudio', () => {
  it('opens zoomed inside the Studio panel with zoom animation, expands branches, triggers entity sample prompt, and zooms on wheel', () => {
    const nodes = [
      concept('a', 'Codex Plugin', 3, ['s1']),
      concept('b', 'Claude Code Plugin', 2, ['s1']),
      concept('c', 'Skills System', 1, ['s1']),
    ];
    const links = [
      link('a', 'b', 'COMPLEMENTS', 'Both extend coding agent workflows.'),
      link('b', 'c', 'USES'),
    ];
    const sources = new Map<string, Source>([['s1', sourceDoc('s1', 'Agent Plugins Guide')]]);
    const mindMaps = buildMindMaps(nodes, links, links, sources);

    const onSelectConcept = vi.fn();
    const onSelectSource = vi.fn();
    const onAskAboutMap = vi.fn();
    const onTriggerPrompt = vi.fn();
    const onOpenMap = vi.fn();

    const { container } = render(
      <MindMapStudio
        mindMaps={mindMaps}
        onSelectConcept={onSelectConcept}
        onSelectSource={onSelectSource}
        onAskAboutMap={onAskAboutMap}
        onTriggerPrompt={onTriggerPrompt}
        onOpenMap={onOpenMap}
      />
    );

    // Studio list shows 2 mind maps (one per relation)
    expect(screen.getByText('2 Mind Maps')).toBeInTheDocument();
    const firstItem = screen.getByRole('button', { name: /Codex Plugin → Claude Code Plugin/ });
    expect(firstItem).toBeInTheDocument();

    // Clicking a mind map opens it directly inside the Studio panel (no fullscreen dialog) with zoom-in animation
    fireEvent.click(firstItem);
    expect(onOpenMap).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(container.querySelector('.mindmap-zoom-in')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Codex Plugin' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Expand Claude Code Plugin' })).toBeInTheDocument();

    // Mouse wheel scroll zooms instead of scrolling up/down
    const zoomBefore = screen.getByText(/%$/).textContent;
    const canvas = container.querySelector('.mindmap-canvas-glass');
    expect(canvas).toBeTruthy();
    fireEvent.wheel(canvas!, { deltaY: -120 });
    const zoomAfter = screen.getByText(/%$/).textContent;
    expect(zoomAfter).not.toBe(zoomBefore);

    // Expand Claude Code Plugin branch to reveal Skills System and its source
    fireEvent.click(screen.getByRole('button', { name: 'Expand Claude Code Plugin' }));
    const skillsBtn = screen.getByRole('button', { name: /^uses Skills System$/i });
    expect(skillsBtn).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Agent Plugins Guide/ })).toBeInTheDocument();

    // Clicking an entity pill selects the concept and triggers the contextual sample prompt
    fireEvent.click(skillsBtn);
    expect(onSelectConcept).toHaveBeenCalledWith('c');
    expect(onTriggerPrompt).toHaveBeenCalledWith(
      buildMindMapPrompt('Skills System', mindMaps[0]!.root.label)
    );

    // Back to list
    fireEvent.click(screen.getByRole('button', { name: 'Mind Maps' }));
    expect(screen.getByText('2 Mind Maps')).toBeInTheDocument();
  });
});
