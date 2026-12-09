import type { CSSProperties } from 'react';
import { KIND_ICON } from '@/features/workspace/canvas/addSourceOptions';
import type { SourceKind } from '@/features/workspace/sourceMeta';
import Reveal from './Reveal';

const SOURCE_TYPES: Array<{ kind: SourceKind; label: string }> = [
  { kind: 'youtube', label: 'YouTube videos' },
  { kind: 'pdf', label: 'PDFs' },
  { kind: 'github', label: 'GitHub repos' },
  { kind: 'web', label: 'Web pages' },
];

/** The source types Dusk reads, with the workspace's own icons; they light up one at a time, on a loop. */
export default function SourceTypesRow({ className }: Readonly<{ className?: string }>) {
  return (
    <Reveal stagger storyDelay={1200} className={`glass inline-flex max-w-full flex-wrap items-center justify-center gap-x-4 gap-y-2 rounded-2xl px-4 py-2.5 text-[13px] text-[var(--ws-ink-soft)] sm:rounded-full sm:gap-x-6 sm:gap-y-3 sm:px-6 sm:text-sm ${className ?? ''}`}>
      <ul className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2 sm:gap-x-6 sm:gap-y-3" aria-label="Source types Dusk reads">
        {SOURCE_TYPES.map(({ kind, label }, i) => {
          const TypeIcon = KIND_ICON[kind];
          return (
            <li key={kind} className="source-type flex items-center gap-1.5 sm:gap-2" style={{ '--i': i } as CSSProperties}>
              <TypeIcon size={16} className="shrink-0 sm:h-[18px] sm:w-[18px]" aria-hidden />
              {label}
            </li>
          );
        })}
      </ul>
    </Reveal>
  );
}
