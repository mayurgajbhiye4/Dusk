import { useRef, useState, type ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ChatMessage } from '@/api/chat';
import type { Source } from '@/api/sources';
import { knowledgeApi } from '@/api/knowledge';
import { useAddSource } from '../canvas/AddSource';
import { buildMindMapPrompt, buildMindMaps } from '../canvas/mindMapBuilder';
import MindMapStudio from '../canvas/MindMapStudio';
import CopilotChat, { type ComposerDraft } from '../copilot/CopilotChat';
import { useResearchChat } from '../copilot/useResearchChat';
import type { FlowRow } from '../flow/FlowSources';
import FlowSources from '../flow/FlowSources';
import { getSourceKind, type SourceKind } from '../sourceMeta';
import type { WorkspaceLink, WorkspaceNode } from '../useWorkspaceData';

const getMessages = vi.fn();
vi.mock('@/api/chat', () => ({
  chatApi: {
    getMessages: (...args: unknown[]) => getMessages(...args),
  },
}));

vi.mock('@/api/sessions', () => ({
  sessionsApi: {
    getSession: vi.fn(async (id: string) => ({ id, title: 'Hybrid RAG E2E', source_count: 2 })),
    createSession: vi.fn(async () => ({ id: 'sess-e2e', title: 'Hybrid RAG E2E' })),
  },
}));

vi.mock('@/api/knowledge', () => ({
  knowledgeApi: {
    getCuriosity: vi.fn().mockResolvedValue({ suggested_prompts: [], curiosity_map: [] }),
    exploreMindMapEntity: vi.fn().mockResolvedValue({ prompt: '', recorded: true }),
  },
}));

/** Same reader shape `useResearchChat` consumes: queued `data:` frames, then done. */
function makeSseResponse(events: object[]): Response {
  const encoder = new TextEncoder();
  const chunks = events.map((evt) => encoder.encode(`data: ${JSON.stringify(evt)}\n\n`));
  let index = 0;
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body: {
      getReader: () => ({
        read: async () => {
          if (index >= chunks.length) return { done: true, value: undefined };
          const value = chunks[index];
          index += 1;
          return { done: false, value };
        },
        releaseLock: () => undefined,
      }),
    },
  } as unknown as Response;
}

function makeSource(id: string, title: string, sourceType: string, uri: string | null = null): Source {
  return {
    id,
    user_id: 'u1',
    source_type: sourceType,
    title,
    canonical_uri: uri,
    status: 'indexed',
    chunk_count: 2,
    metadata: { chunk_count: 2 },
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  } as unknown as Source;
}

/** Integrated E2E Workspace Harness connecting Sources Ingestion + Research Chat + MindMap Studio. */
function IntegratedWorkspaceHarness({
  initialSources = [],
  graphNodes = [],
  graphLinks = [],
}: Readonly<{
  initialSources?: Source[];
  graphNodes?: WorkspaceNode[];
  graphLinks?: WorkspaceLink[];
}>) {
  const [sources, setSources] = useState<Source[]>(initialSources);
  const nextSourceId = useRef(initialSources.length);
  const [selectedSourceId, setSelectedSourceId] = useState<string | null>(null);
  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(null);
  const [draft, setDraft] = useState<ComposerDraft | null>(null);

  const chat = useResearchChat({ sessionId: 'sess-e2e' });

  const ingest = (kind: SourceKind, input: string, file?: File) => {
    nextSourceId.current += 1;
    const nextIdx = nextSourceId.current;
    let sourceType: string = kind;
    if (file) {
      if (/\.pdf$/i.test(file.name)) sourceType = 'pdf';
      else if (/\.docx$/i.test(file.name)) sourceType = 'docx';
      else if (/\.md$/i.test(file.name)) sourceType = 'markdown';
      else sourceType = 'txt';
    } else if (kind === 'web') {
      sourceType = 'website';
    }
    const created = makeSource(
      `src-${nextIdx}`,
      file ? file.name.replace(/\.[^.]+$/, '') : input,
      sourceType,
      file ? null : input
    );
    setSources((prev) => [...prev, created]);
  };

  const addSource = useAddSource(ingest);

  const sourcesById = new Map(sources.map((s) => [s.id, s]));
  const rows: FlowRow[] = sources.map((s) => ({
    id: s.id,
    sourceId: s.id,
    kind: getSourceKind(s),
    title: s.title,
    origin: s.canonical_uri ?? 'Your notes',
    conceptCount: 3,
  }));

  const mindMaps = buildMindMaps(graphNodes, graphLinks, graphLinks, sourcesById);

  const handleTriggerMindMapPrompt = (prompt: string) => {
    setDraft({ text: prompt, nonce: Date.now() });
    void chat.send(prompt);
  };

  return (
    <div>
      {addSource.element}
      <div data-testid="sources-panel">
        <FlowSources
          rows={rows}
          total={rows.length}
          litIds={new Set()}
          selectedSourceId={selectedSourceId}
          comparedIds={new Set()}
          onHoverSource={() => undefined}
          onSelectSource={setSelectedSourceId}
          onToggleCompare={() => undefined}
          addSource={addSource}
          onRetryPending={() => undefined}
          onDismissPending={() => undefined}
          sessionId="sess-e2e"
          onSourceRemoved={(sid) => setSources((prev) => prev.filter((s) => s.id !== sid))}
          wide
        />
      </div>

      <div data-testid="chat-panel">
        <CopilotChat
          chat={chat}
          sessionId="sess-e2e"
          sessionTitle="Hybrid RAG E2E"
          sourceCount={sources.length}
          promptBox={chat.messages.length === 0}
          addSource={addSource}
          ingest={{ items: [], onRetry: () => undefined, onDismiss: () => undefined }}
          draft={draft}
          entityFocus={null}
          onClearConcept={() => undefined}
          selectedSource={selectedSourceId ? (sourcesById.get(selectedSourceId) ?? null) : null}
          onClearSource={() => setSelectedSourceId(null)}
          sourcesById={sourcesById}
          onHoverSource={() => undefined}
          onSelectSource={(sid) => setSelectedSourceId(sid)}
        />
      </div>

      <div data-testid="mindmap-panel">
        <MindMapStudio
          mindMaps={mindMaps}
          selectedEntityId={selectedEntityId}
          onSelectConcept={(eid) => setSelectedEntityId(eid)}
          onSelectSource={(sid) => setSelectedSourceId(sid)}
          onTriggerPrompt={handleTriggerMindMapPrompt}
        />
      </div>
    </div>
  );
}

/** Deepest node whose text contains `text`, so citation chips that split a sentence still match. */
function textIncludes(text: string) {
  return (_content: string, element: Element | null) => {
    if (!element?.textContent?.includes(text)) return false;
    return Array.from(element.children).every((child) => !child.textContent?.includes(text));
  };
}

function renderWithQuery(ui: ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
}

describe('Workspace End-to-End Flows (Ingestion -> Chat -> MindMap)', () => {
  beforeEach(() => {
    getMessages.mockReset();
    getMessages.mockResolvedValue([]);
    vi.stubGlobal('fetch', vi.fn());
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('ingests all 7 source formats (Web, GitHub, YouTube, PDF, DOCX, TXT, Markdown) into the session', async () => {
    const user = userEvent.setup();
    const { container } = renderWithQuery(<IntegratedWorkspaceHarness />);

    const openLinkDialogAndSubmit = async (menuLabel: string, dialogTitle: string, url: string, submitCta: string) => {
      const addBtns = screen.getAllByRole('button', { name: /add a source/i });
      await user.click(addBtns[0]!);
      const item = await screen.findByRole('menuitem', { name: new RegExp(menuLabel, 'i') });
      await user.click(item);

      const input = await screen.findByRole('textbox', { name: dialogTitle });
      await user.type(input, url);
      await user.click(screen.getByRole('button', { name: submitCta }));
    };

    // 1. Web page
    await openLinkDialogAndSubmit(
      'Web page',
      'Add a web page',
      'https://en.wikipedia.org/wiki/Retrieval-augmented_generation',
      'Add page'
    );
    // 2. GitHub repository
    await openLinkDialogAndSubmit(
      'GitHub repository',
      'Add a GitHub repository',
      'https://github.com/kennethreitz/setup.py',
      'Add repository'
    );
    // 3. YouTube video
    await openLinkDialogAndSubmit(
      'YouTube video',
      'Add a YouTube video',
      'https://www.youtube.com/watch?v=aircAruvnKk',
      'Add video'
    );

    // 4–7. PDF, DOCX, TXT, and Markdown file uploads via hidden file input
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput).toBeTruthy();

    const files = [
      new File(['%PDF-1.4 sample'], 'e2e_sample_paper.pdf', { type: 'application/pdf' }),
      new File(['PK docx sample'], 'e2e_sample_protocol.docx', {
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      }),
      new File(['Hybrid retrieval notes'], 'e2e_sample_notes.txt', { type: 'text/plain' }),
      new File(['# MindMap Guide'], 'e2e_sample_guide.md', { type: 'text/markdown' }),
    ];
    fireEvent.change(fileInput, { target: { files } });

    await waitFor(() => {
      for (const label of [
        'https://en.wikipedia.org/wiki/Retrieval-augmented_generation',
        'https://github.com/kennethreitz/setup.py',
        'https://www.youtube.com/watch?v=aircAruvnKk',
        'e2e_sample_paper',
        'e2e_sample_protocol',
        'e2e_sample_notes',
        'e2e_sample_guide',
      ]) {
        expect(screen.getAllByText(label).length).toBeGreaterThan(0);
      }
    });

    expect(screen.getAllByText(/7 sources/i).length).toBeGreaterThan(0);
  });

  it('streams a cited Chat synthesis from ingested sources and runs a follow-up thread turn', async () => {
    const user = userEvent.setup();
    const s1 = makeSource('s1', 'Hybrid Retrieval Notes', 'txt');
    const s2 = makeSource('s2', 'Transformer Attention Paper', 'pdf');

    const turn1Assistant: ChatMessage = {
      id: 'asst-1',
      session_id: 'sess-e2e',
      role: 'assistant',
      content:
        'Hybrid retrieval combines pgvector embeddings with IDF keyword scoring [1].\n\n' +
        '- Scaled dot-product attention outperforms recurrent models [2].\n\n---\n**References**\n- [1] Hybrid Retrieval Notes\n- [2] Transformer Attention Paper',
      status: 'completed',
      created_at: '2026-01-01T00:00:01Z',
      citations: [
        {
          citation_index: 1,
          source_id: 's1',
          source_title: 'Hybrid Retrieval Notes',
          snippet: 'Hybrid retrieval combines pgvector dense vector embeddings with lexical IDF keyword scoring.',
        },
        {
          citation_index: 2,
          source_id: 's2',
          source_title: 'Transformer Attention Paper',
          snippet: 'Scaled dot-product attention outperforms recurrent models across long sequences.',
        },
      ],
      suggested_questions: ['How are IDF weights normalized across chunks?'],
      answer_extras: {
        evidence: {
          claims: [
            {
              key: 'hybrid retrieval combines pgvector embeddings with idf keyword scoring',
              citation_index: 1,
              quote: 'Hybrid retrieval combines pgvector dense vector embeddings with lexical IDF keyword scoring.',
              chunk_index: 0,
            },
          ],
        },
        relations: [],
        threads: [
          {
            kind: 'gap',
            text: 'IDF normalization details omitted',
            question: 'How are IDF weights normalized across chunks?',
          },
        ],
      },
    };

    renderWithQuery(<IntegratedWorkspaceHarness initialSources={[s1, s2]} />);
    await waitFor(() => expect(getMessages).toHaveBeenCalledWith('sess-e2e'));

    vi.mocked(fetch).mockImplementationOnce(async () => {
      getMessages.mockResolvedValue([
        {
          id: 'u-1',
          session_id: 'sess-e2e',
          role: 'user',
          content: 'Compare hybrid retrieval and attention.',
          status: 'completed',
          created_at: '2026-01-01T00:00:00Z',
        },
        turn1Assistant,
      ]);
      return makeSseResponse([
        { status: 'step', stage: 'retrieve', step: 'Searching your library and knowledge graph' },
        { status: 'search', source: 'library', query: 'Compare hybrid retrieval and attention.', found: 2 },
        { delta: 'Hybrid retrieval combines pgvector embeddings with IDF keyword scoring [1].\n\n' },
        { delta: '- Scaled dot-product attention outperforms recurrent models [2].' },
        {
          done: true,
          content: turn1Assistant.content,
          message_id: 'asst-1',
          citations: turn1Assistant.citations,
          suggestions: turn1Assistant.suggested_questions,
          extras: turn1Assistant.answer_extras,
        },
      ]);
    });

    const composer = screen.getByPlaceholderText(/ask a question or explore your sources/i);
    await user.type(composer, 'Compare hybrid retrieval and attention.');
    await user.keyboard('{Enter}');

    // Grounded response text, citations, and open research thread appear
    await waitFor(() => {
      expect(
        screen.getByText(textIncludes('Hybrid retrieval combines pgvector embeddings with IDF keyword scoring'))
      ).toBeInTheDocument();
      expect(screen.getByText('How are IDF weights normalized across chunks?')).toBeInTheDocument();
    });

    // Clicking the follow-up research thread sends Turn 2 automatically
    vi.mocked(fetch).mockImplementationOnce(async () =>
      makeSseResponse([
        { delta: 'IDF weights use log((N + 1) / (df + 1)) + 1 smoothing [1].' },
        {
          done: true,
          content: 'IDF weights use log((N + 1) / (df + 1)) + 1 smoothing [1].',
          message_id: 'asst-2',
          citations: [turn1Assistant.citations![0]],
          suggestions: [],
        },
      ])
    );

    await act(async () => {
      fireEvent.click(screen.getByText('How are IDF weights normalized across chunks?'));
    });

    await waitFor(() => {
      expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
    });
  });

  it('generates MindMaps from knowledge graph nodes, expands branches, and sends entity prompt to Chat', async () => {
    const s1 = makeSource('s1', 'Hybrid Retrieval Notes', 'txt');
    const s2 = makeSource('s2', 'Knowledge Graph Architecture', 'markdown');

    const graphNodes: WorkspaceNode[] = [
      {
        id: 'c1',
        label: 'Hybrid Retrieval',
        type: 'Concept',
        isSource: false,
        isUser: false,
        degree: 4,
        sourceIds: ['s1', 's2'],
      },
      {
        id: 'c2',
        label: 'pgvector',
        type: 'Technology',
        isSource: false,
        isUser: false,
        degree: 3,
        sourceIds: ['s1'],
      },
      {
        id: 'c3',
        label: 'Lexical IDF Scoring',
        type: 'Concept',
        isSource: false,
        isUser: false,
        degree: 2,
        sourceIds: ['s1'],
      },
    ];
    const graphLinks: WorkspaceLink[] = [
      {
        source: 'c1',
        target: 'c2',
        relationship: 'USES',
        description: 'Hybrid retrieval queries pgvector embeddings.',
      },
      {
        source: 'c1',
        target: 'c3',
        relationship: 'EXTENDS',
        description: 'Combines dense vectors with IDF lexical weights.',
      },
    ];

    renderWithQuery(
      <IntegratedWorkspaceHarness
        initialSources={[s1, s2]}
        graphNodes={graphNodes}
        graphLinks={graphLinks}
      />
    );
    await waitFor(() => expect(getMessages).toHaveBeenCalledWith('sess-e2e'));

    // Studio lists both generated MindMaps
    expect(screen.getByText('2 Mind Maps')).toBeInTheDocument();
    const mapItem = screen.getByRole('button', { name: /Hybrid Retrieval → pgvector/i });
    fireEvent.click(mapItem);

    // Zoomed MindMapTree opens with root & expandable concept branches
    expect(screen.getByRole('button', { name: 'Ask in Chat' })).toBeInTheDocument();
    const expandBranchBtn = screen.getByRole('button', { name: 'Expand Hybrid Retrieval' });
    fireEvent.click(expandBranchBtn);

    const expectedPrompt = buildMindMapPrompt(
      'Lexical IDF Scoring',
      'Hybrid Retrieval · uses · pgvector'
    );

    vi.mocked(fetch).mockImplementationOnce(async () =>
      makeSseResponse([
        { delta: 'Lexical IDF scoring weights rare terms inside Hybrid Retrieval [1].' },
        {
          done: true,
          content: 'Lexical IDF scoring weights rare terms inside Hybrid Retrieval [1].',
          message_id: 'asst-mm-1',
          citations: [
            {
              citation_index: 1,
              source_id: 's1',
              source_title: 'Hybrid Retrieval Notes',
              source_type: 'txt',
              snippet: 'Lexical IDF scoring weights rare terms.',
              chunk_index: 0,
            },
          ],
          suggestions: [],
        },
      ])
    );

    // Click the expanded child concept pill to explore it and trigger Chat synthesis
    const idfPill = screen.getByRole('button', { name: /extends Lexical IDF Scoring/i });
    await act(async () => {
      fireEvent.click(idfPill);
    });

    await waitFor(() => {
      expect(knowledgeApi.exploreMindMapEntity).toHaveBeenCalledWith(
        expect.objectContaining({
          entity_id: 'c3',
          entity_label: 'Lexical IDF Scoring',
        })
      );
      expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
    });

    const sentBody = JSON.parse(String(vi.mocked(fetch).mock.calls[0]?.[1]?.body));
    expect(sentBody.content).toBe(expectedPrompt);

    await waitFor(() => {
      expect(
        screen.getByText(textIncludes('Lexical IDF scoring weights rare terms inside Hybrid Retrieval'))
      ).toBeInTheDocument();
    });
  });
});
