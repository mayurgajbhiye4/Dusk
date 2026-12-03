import { useCallback, useMemo, useState } from 'react';
import { ArrowLeft, ChevronRight, GitFork, MessageSquare } from 'lucide-react';
import { knowledgeApi } from '@/api/knowledge';
import { cn } from '@/lib/utils';
import { buildMindMapPrompt, type MindMapItem, type MindMapTreeNode } from './mindMapBuilder';
import MindMapTree from './MindMapTree';

interface MindMapStudioProps {
  mindMaps: MindMapItem[];
  selectedEntityId?: string | null;
  onSelectConcept: (entityId: string) => void;
  onSelectSource: (sourceId: string) => void;
  onAskAboutMap?: (prompt: string) => void;
  /** Triggered when a user clicks an entity pill inside the mind map (sends/triggers sample prompt in chat). */
  onTriggerPrompt?: (prompt: string) => void;
  /** Triggered when a mind map is opened from the Studio list. */
  onOpenMap?: () => void;
}

function toneBadgeClass(tone: MindMapItem['tone']): string {
  if (tone === 'agree') return 'border-emerald-400/25 bg-emerald-400/10 text-emerald-300';
  if (tone === 'oppose') return 'border-red-400/25 bg-red-400/10 text-red-300';
  return 'border-[var(--ws-accent)]/35 bg-[var(--ws-accent-wash)] text-[var(--ws-accent-ink)]';
}

function iconTintClass(tone: MindMapItem['tone']): string {
  if (tone === 'agree') return 'bg-emerald-400/12 text-emerald-300';
  if (tone === 'oppose') return 'bg-red-400/12 text-red-300';
  return 'bg-[var(--ws-accent-wash)] text-[var(--ws-accent-ink)]';
}

function mapInvolvesEntity(item: MindMapItem, entityId: string | null | undefined): boolean {
  if (!entityId) return false;
  return item.root.children.some((c) => c.entityId === entityId);
}

export default function MindMapStudio({
  mindMaps,
  selectedEntityId,
  onSelectConcept,
  onSelectSource,
  onAskAboutMap,
  onTriggerPrompt,
  onOpenMap,
}: Readonly<MindMapStudioProps>) {
  const [activeMapId, setActiveMapId] = useState<string | null>(null);

  const activeMap = useMemo(
    () => (activeMapId ? mindMaps.find((m) => m.id === activeMapId) ?? null : null),
    [activeMapId, mindMaps]
  );

  const openMap = useCallback(
    (id: string) => {
      setActiveMapId(id);
      onOpenMap?.();
    },
    [onOpenMap]
  );

  const closeToList = useCallback(() => {
    setActiveMapId(null);
  }, []);

  const handleEntityPrompt = useCallback(
    (prompt: string, node: MindMapTreeNode) => {
      if (activeMap) {
        void knowledgeApi
          .exploreMindMapEntity({
            entity_id: node.entityId || node.sourceId || node.id,
            entity_label: node.label,
            root_label: activeMap.root.label,
            entity_type: node.entityType || (node.kind === 'source' ? 'Document' : 'Concept'),
            mindmap_id: activeMap.id,
          })
          .catch(() => undefined);
      }
      if (onTriggerPrompt) {
        onTriggerPrompt(prompt);
      } else {
        onAskAboutMap?.(prompt);
      }
    },
    [activeMap, onAskAboutMap, onTriggerPrompt]
  );

  const askPrompt = activeMap
    ? buildMindMapPrompt(activeMap.sourceLabel, activeMap.root.label)
    : '';

  if (activeMap) {
    const sourceCount = activeMap.sourceIds.length;
    const sourceLabel = sourceCount === 1 ? '1 source' : `${sourceCount} sources`;

    return (
      <div
        key={activeMap.id}
        className="mindmap-zoom-in flex h-full min-h-0 flex-col gap-2.5 px-1 pb-1 pt-1"
      >
        {/* Breadcrumb row: Mind Maps > Mind Map + actions */}
        <div className="flex shrink-0 items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1 text-[12px] text-[var(--ws-ink-soft)]">
            <button
              type="button"
              onClick={closeToList}
              className="ui-press inline-flex items-center gap-1 rounded-lg px-1.5 py-1 font-medium text-[var(--ws-ink-soft)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] cursor-pointer"
            >
              <ArrowLeft size={13} aria-hidden />
              Mind Maps
            </button>
            <ChevronRight size={12} className="shrink-0 text-[var(--ws-ink-faint)]" aria-hidden />
            <span className="truncate font-medium text-[var(--ws-ink)]">Mind Map</span>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {(onTriggerPrompt || onAskAboutMap) && (
              <button
                type="button"
                onClick={() => (onTriggerPrompt ?? onAskAboutMap)?.(askPrompt)}
                aria-label="Ask in Chat"
                title="Ask about this relation in Chat"
                className="mindmap-toolbar-glass ui-press inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium text-[var(--ws-ink)] hover:border-[var(--ws-line-strong)] cursor-pointer"
              >
                <MessageSquare size={13} aria-hidden />
                <span>Ask in Chat</span>
              </button>
            )}
          </div>
        </div>

        {/* Mind Map title + meta pills */}
        <div className="shrink-0 space-y-1.5 px-1">
          <h3 className="line-clamp-2 text-[15px] font-semibold leading-snug tracking-[-0.015em] text-[var(--ws-ink)]">
            {activeMap.title}
          </h3>
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={cn(
                'inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium capitalize',
                toneBadgeClass(activeMap.tone)
              )}
            >
              {activeMap.relationLabel}
            </span>
            {sourceCount > 0 && (
              <span className="inline-flex items-center rounded-full border border-[var(--ws-line)] bg-[var(--ws-card)] px-2 py-0.5 text-[11px] tabular-nums text-[var(--ws-ink-soft)]">
                {sourceLabel}
              </span>
            )}
            <span className="inline-flex items-center rounded-full border border-[var(--ws-line)] bg-[var(--ws-card)] px-2 py-0.5 text-[11px] tabular-nums text-[var(--ws-ink-soft)]">
              {activeMap.conceptCount} concepts
            </span>
          </div>
          {activeMap.description && (
            <p className="line-clamp-2 text-[12px] leading-relaxed text-[var(--ws-ink-soft)]">
              {activeMap.description}
            </p>
          )}
        </div>

        {/* Interactive Mind Map tree zoomed inside the Studio panel */}
        <div className="min-h-0 flex-1">
          <MindMapTree
            key={activeMap.id}
            root={activeMap.root}
            selectedEntityId={selectedEntityId}
            initialZoomed
            onSelectConcept={onSelectConcept}
            onSelectSource={onSelectSource}
            onTriggerPrompt={handleEntityPrompt}
          />
        </div>
      </div>
    );
  }

  // ── List View: Studio list of Mind Maps in the session ──
  return (
    <div className="sidebar-scroll flex h-full min-h-0 flex-col overflow-y-auto px-1 py-1.5">
      <div className="mb-2 flex shrink-0 items-center justify-between px-2">
        <span className="text-[11.5px] font-medium text-[var(--ws-ink-faint)] tabular-nums">
          {mindMaps.length} {mindMaps.length === 1 ? 'Mind Map' : 'Mind Maps'}
        </span>
        <span className="text-[11px] text-[var(--ws-ink-faint)]">Click to zoom in</span>
      </div>

      <ul aria-label="Mind maps" className="flex flex-col gap-1">
        {mindMaps.map((item) => {
          const highlighted = mapInvolvesEntity(item, selectedEntityId);
          const sourceCount = item.sourceIds.length;
          return (
            <li key={item.id} className="min-w-0">
              <button
                type="button"
                onClick={() => openMap(item.id)}
                className={cn(
                  'ui-press group flex w-full min-w-0 items-center gap-2.5 rounded-xl border px-2.5 py-2 text-left transition-[border-color,background-color] duration-150 cursor-pointer',
                  highlighted
                    ? 'border-[var(--ws-accent)]/55 bg-[var(--ws-accent-wash)]'
                    : 'border-transparent hover:border-[var(--ws-line)] hover:bg-[var(--ws-card-hover)]'
                )}
              >
                <span
                  aria-hidden
                  className={cn(
                    'grid h-7 w-7 shrink-0 place-items-center rounded-lg',
                    iconTintClass(item.tone)
                  )}
                >
                  <GitFork size={14} className="rotate-90" />
                </span>

                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium leading-snug text-[var(--ws-ink)]" title={item.title}>
                    {item.title}
                  </span>
                  <span className="mt-0.5 flex items-center gap-1.5 truncate text-[11.5px] text-[var(--ws-ink-faint)]">
                    <span className="capitalize">{item.relationLabel}</span>
                    <span aria-hidden>·</span>
                    <span className="tabular-nums">
                      {item.conceptCount} {item.conceptCount === 1 ? 'concept' : 'concepts'}
                    </span>
                    {sourceCount > 0 && (
                      <>
                        <span aria-hidden>·</span>
                        <span className="tabular-nums">
                          {sourceCount} {sourceCount === 1 ? 'source' : 'sources'}
                        </span>
                      </>
                    )}
                  </span>
                </span>

                <ChevronRight
                  size={15}
                  aria-hidden
                  className="shrink-0 text-[var(--ws-ink-faint)] opacity-60 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-[var(--ws-ink)] group-hover:opacity-100"
                />
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
