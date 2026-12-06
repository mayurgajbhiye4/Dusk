import { useId, useState } from 'react';
import { ChevronRight, Library, Loader2, PenLine, RefreshCw, ShieldAlert, ShieldCheck, Sparkles } from 'lucide-react';
import { cn } from '@/lib/utils';
import { pastLabel, type ResearchActivityItem } from './researchProgress';

function activityIcon(item: ResearchActivityItem) {
  if (item.state === 'active') return Loader2;
  if (item.kind === 'search') return Library;
  if (item.kind === 'check') return item.state === 'warn' ? ShieldAlert : ShieldCheck;
  if (item.kind === 'retry') return RefreshCw;
  return PenLine;
}

function StepList({ items }: Readonly<{ items: ResearchActivityItem[] }>) {
  return (
    <ol className="ws-steps" aria-label="Research steps">
      {items.map((item) => {
        const Icon = activityIcon(item);
        const active = item.state === 'active';
        return (
          <li key={item.id} className="ws-step">
            <span className="ws-step-icon" aria-hidden>
              <Icon size={12} strokeWidth={1.75} className={active ? 'animate-spin' : undefined} />
            </span>
            <div className="min-w-0 flex-1">
              <p className={cn('ws-step-label', active && 'is-active', item.state === 'warn' && 'is-warn')}>
                {pastLabel(item)}
                {active && '…'}
              </p>
              {item.detail && <p className="ws-step-detail">{item.detail}</p>}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/** The box the research path sits in, between the question and the answer. */
const BOX = 'rounded-2xl border border-[var(--ws-line)] bg-[var(--ws-card)]';

function PathHeading() {
  return (
    <span className="flex items-center gap-1.5 font-mono text-[10.5px] uppercase tracking-[0.14em] text-[var(--ws-ink-faint)]">
      <Sparkles size={12} strokeWidth={1.75} aria-hidden />
      Research path
    </span>
  );
}

/**
 * The agent's research path, in a box between the question and the answer. While the reply is being researched the
 * steps show in full; once it's written the box folds to one line that opens the record again.
 */
export function ResearchSteps({
  items,
  live,
  summary,
  fallback,
}: Readonly<{
  items: ResearchActivityItem[];
  live: boolean;
  summary?: string;
  fallback?: string;
}>) {
  const [open, setOpen] = useState(false);
  const listId = useId();

  if (live) {
    return (
      <div className={cn(BOX, 'px-3.5 py-3')}>
        <PathHeading />
        <div className="mt-2.5">
          {items.length === 0 ? (
            <p className="ws-step-label is-active flex items-center gap-2">
              <Loader2 size={12} strokeWidth={1.75} className="animate-spin" aria-hidden />
              {fallback ?? 'Researching'}…
            </p>
          ) : (
            <StepList items={items} />
          )}
        </div>
      </div>
    );
  }

  if (items.length === 0) return null;
  return (
    <div className={BOX}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={listId}
        className="flex w-full min-w-0 items-center gap-2 rounded-2xl px-3.5 py-2.5 text-left hover:bg-[var(--ws-card-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ws-accent)] cursor-pointer"
      >
        <PathHeading />
        <span className="ws-step-label min-w-0 truncate">· {summary ?? 'Research steps'}</span>
        <ChevronRight
          size={13}
          className={cn('ml-auto shrink-0 text-[var(--ws-ink-faint)] transition-transform duration-200', open && 'rotate-90')}
          aria-hidden
        />
      </button>
      {open && (
        <div id={listId} className="ui-in-fade px-3.5 pb-3 pt-0.5">
          <StepList items={items} />
        </div>
      )}
    </div>
  );
}
