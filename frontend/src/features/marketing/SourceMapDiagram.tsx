import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { KIND_ICON } from '@/features/workspace/canvas/addSourceOptions';
import { kindColor, type SourceKind } from '@/features/workspace/sourceMeta';
import { cn } from '@/lib/utils';

interface DemoSource {
  kind: SourceKind;
  title: string;
  origin: string;
}

// A worked example of one question; the sources are real and the answer only says what they say.
const SOURCES: DemoSource[] = [
  { kind: 'pdf', title: 'Attention Is All You Need', origin: 'arxiv.org' },
  { kind: 'youtube', title: "Let's build GPT: from scratch, in code", origin: 'Andrej Karpathy' },
  { kind: 'github', title: 'karpathy/nanoGPT', origin: 'github.com' },
  { kind: 'web', title: 'The Illustrated Transformer', origin: 'jalammar.github.io' },
  { kind: 'notes', title: 'attention_notes.md', origin: 'Your notes' },
];

const QUESTION = 'Why does attention get expensive on long inputs?';

// Each sentence ends on the source it came from (index into SOURCES)
const ANSWER: Array<{ text: string; cite: number }> = [
  { text: 'Every token attends to every other token, so the attention matrix holds one score per pair of tokens.', cite: 0 },
  { text: 'In nanoGPT that matrix is a T × T tensor for a sequence of length T, so doubling the input quadruples it.', cite: 2 },
  { text: 'That is why the model reads a fixed block of tokens at a time.', cite: 1 },
  { text: 'Your notes point to FlashAttention as a way to cut the memory cost.', cite: 4 },
];

// Column split of the wide layout: sources | knowledge map | answer. The beams are drawn from these.
const COL_SOURCES = 0.3;
const COL_HUB = 0.16;

// Story, after the intro lands: the answer is checked one citation at a time. A pulse runs from the cited
// source along its beam into the map, then on to the answer, where the citation lights. Times in ms.
const STORY_START = 2400;
const BEAT = 1500;
const TO_HUB = 600;
const TO_ANSWER = 900;
const RELEASE = 1200;
const CYCLE = ANSWER.length * BEAT + 1500;

const easeInOut = (k: number) => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);
const delay = (ms: number) => ({ '--d': `${ms}ms` }) as CSSProperties;

interface StoryBeat {
  s: number;
  arrived: boolean;
}

function KnowledgeMapGlyph() {
  // A small fixed graph drawn like the workspace's empty knowledge map: concepts in card fill with a faint ring,
  // links in the map's line colour, and the orange node the sources meet at
  const nodes: Array<[number, number]> = [
    [32, 30], [58, 22], [74, 44], [52, 50], [28, 62], [60, 74], [82, 66],
  ];
  const at = (i: number) => nodes[i] ?? [0, 0];
  const edges: Array<[number, number]> = [[0, 1], [1, 2], [1, 3], [0, 3], [3, 4], [3, 5], [2, 6], [5, 6], [2, 3]];
  return (
    <svg viewBox="0 0 100 100" className="h-full w-full" aria-hidden>
      {edges.map(([a, b]) => (
        <line
          key={`${a}-${b}`}
          x1={at(a)[0]} y1={at(a)[1]} x2={at(b)[0]} y2={at(b)[1]}
          stroke="var(--ws-line-strong)" strokeWidth={1.25}
        />
      ))}
      {nodes.map(([x, y], i) => (
        <circle
          key={i}
          cx={x} cy={y} r={i === 3 ? 7 : 4.5}
          fill={i === 3 ? 'var(--ws-accent-wash)' : 'var(--ws-card)'}
          stroke={i === 3 ? 'var(--ws-accent)' : 'var(--ws-ink-faint)'}
          strokeWidth={i === 3 ? 1.6 : 1.2}
        />
      ))}
    </svg>
  );
}

export default function SourceMapDiagram() {
  const stageRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [active, setActive] = useState<number | null>(null);
  const [inView, setInView] = useState(() => typeof IntersectionObserver === 'undefined');
  const [story, setStory] = useState<StoryBeat | null>(null);
  const figureRef = useRef<HTMLElement>(null);
  const beamRefs = useRef<Array<SVGPathElement | null>>([]);
  const pulseRef = useRef<SVGGElement>(null);
  const hubRef = useRef<HTMLDivElement>(null);
  const loopTime = useRef(-STORY_START);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setSize({ w: entry.contentRect.width, h: entry.contentRect.height });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Intro plays once, when about 30% of the diagram is visible
  useEffect(() => {
    const el = figureRef.current;
    if (!el || inView) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) setInView(true);
      },
      { threshold: 0.3 }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [inView]);

  const hubX = size.w * (COL_SOURCES + COL_HUB / 2);
  const hubY = size.h / 2;
  const answerX = size.w * (COL_SOURCES + COL_HUB);
  const beams = SOURCES.map((_, i) => {
    const x = size.w * COL_SOURCES;
    const y = size.h * ((i + 0.5) / SOURCES.length);
    const bend = (hubX - x) * 0.6;
    return `M ${x} ${y} C ${x + bend} ${y}, ${hubX - bend} ${hubY}, ${hubX} ${hubY}`;
  });

  // Story clock. Hovering or focusing a source or citation hands the highlight to the reader, so the story
  // pauses and picks up on a fresh run afterwards. Also pauses off screen and while the tab is hidden.
  useEffect(() => {
    const el = figureRef.current;
    if (!el || !inView || active !== null) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    if (loopTime.current > 0) loopTime.current = 0;

    let raf = 0;
    let last = 0;
    let onScreen = false;
    let beatKey = '';

    const setBeat = (next: StoryBeat | null) => {
      const key = next ? `${next.s}:${next.arrived}` : '';
      if (key === beatKey) return;
      beatKey = key;
      setStory(next);
    };

    const placePulse = (x: number, y: number, opacity: number) => {
      const pulse = pulseRef.current;
      if (!pulse) return;
      pulse.style.transform = `translate(${x.toFixed(2)}px, ${y.toFixed(2)}px)`;
      pulse.style.opacity = opacity.toFixed(3);
    };

    const rest = () => {
      setBeat(null);
      if (pulseRef.current) pulseRef.current.style.opacity = '0';
      if (hubRef.current) hubRef.current.style.transform = '';
    };

    const frame = (now: number) => {
      raf = 0;
      if (!onScreen || document.hidden) return;
      loopTime.current += Math.min(now - (last || now), 50);
      last = now;
      raf = requestAnimationFrame(frame);
      if (loopTime.current < 0) return;

      const phase = loopTime.current % CYCLE;
      const s = Math.floor(phase / BEAT);
      const bt = phase - s * BEAT;
      const sentence = ANSWER[s];
      if (!sentence) return rest();
      setBeat(bt < RELEASE ? { s, arrived: bt >= TO_ANSWER } : null);

      const beam = beamRefs.current[sentence.cite];
      if (beam && bt < TO_ANSWER + 150) {
        const opacity = Math.min(1, bt / 120, (TO_ANSWER + 150 - bt) / 150);
        if (bt < TO_HUB) {
          const point = beam.getPointAtLength(beam.getTotalLength() * easeInOut(bt / TO_HUB));
          placePulse(point.x, point.y, opacity);
        } else {
          const k = easeInOut(Math.min(1, (bt - TO_HUB) / (TO_ANSWER - TO_HUB)));
          placePulse(hubX + (answerX - hubX) * k, hubY, opacity);
        }
      } else if (pulseRef.current) {
        pulseRef.current.style.opacity = '0';
      }

      // The map takes the pulse in with a small bump
      const k = (bt - (TO_HUB - 100)) / 400;
      if (hubRef.current) hubRef.current.style.transform = k > 0 && k < 1 ? `scale(${1 + 0.06 * Math.sin(Math.PI * k)})` : '';
    };

    const resume = () => {
      if (raf || !onScreen || document.hidden) return;
      last = 0;
      raf = requestAnimationFrame(frame);
    };

    let observer: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(([entry]) => {
        onScreen = !!entry?.isIntersecting;
        resume();
      });
      observer.observe(el);
    } else {
      onScreen = true;
      resume();
    }
    document.addEventListener('visibilitychange', resume);

    return () => {
      cancelAnimationFrame(raf);
      observer?.disconnect();
      document.removeEventListener('visibilitychange', resume);
      rest();
    };
  }, [inView, active, hubX, hubY, answerX]);

  // What is highlighted: the reader's hover wins, otherwise the source the story is checking
  const lit = active ?? (story ? ANSWER[story.s]?.cite ?? null : null);

  const focusProps = (i: number) => ({
    onMouseEnter: () => setActive(i),
    onMouseLeave: () => setActive(null),
    onFocus: () => setActive(i),
    onBlur: () => setActive(null),
    onClick: () => setActive((prev) => (prev === i ? null : i)),
  });

  return (
    <figure ref={figureRef} aria-label="Example: Dusk answers a question from five sources" className={cn('ui-reveal-group @container', inView && 'is-in')}>
      <div ref={stageRef} className="relative grid gap-4 @min-[600px]:h-[440px] @min-[600px]:grid-cols-[30%_16%_54%] @min-[600px]:gap-0">
        {/* Beams, wide layout only. Each has a muted base that draws on in the intro, and an accent copy on top
            whose opacity carries the highlight. The pulse rides the beam the story is checking. */}
        {size.w > 0 && (
          <svg className="pointer-events-none absolute inset-0 hidden h-full w-full @min-[600px]:block" width={size.w} height={size.h} aria-hidden>
            {beams.map((d, i) => (
              <g key={SOURCES[i]?.title ?? d}>
                <path
                  ref={(el) => {
                    beamRefs.current[i] = el;
                  }}
                  d={d}
                  fill="none"
                  strokeWidth={1.25}
                  stroke="var(--ws-line-strong)"
                  pathLength={1}
                  className="ui-reveal-draw"
                  style={delay(320 + i * 70)}
                />
                <path
                  d={d}
                  fill="none"
                  strokeWidth={1.75}
                  stroke="var(--ws-accent)"
                  className="transition-opacity duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
                  style={{ opacity: lit === i ? 1 : 0 }}
                />
              </g>
            ))}
            <path
              d={`M ${hubX} ${hubY} L ${answerX} ${hubY}`}
              fill="none"
              strokeWidth={1.5}
              stroke="var(--ws-accent)"
              pathLength={1}
              className="ui-reveal-draw"
              style={delay(900)}
            />
            <g ref={pulseRef} style={{ opacity: 0 }}>
              <circle r={8} fill="var(--ws-accent)" opacity={0.2} />
              <circle r={3.5} fill="var(--ws-accent)" />
            </g>
          </svg>
        )}

        {/* Sources, drawn like the rows under a copilot answer */}
        <ul className="relative grid grid-cols-1 gap-2 @min-[600px]:grid-rows-5 @min-[600px]:gap-0" aria-label="Sources">
          {SOURCES.map((source, i) => {
            const KindIcon = KIND_ICON[source.kind];
            const color = kindColor(source.kind);
            return (
              <li key={source.title} className="ui-reveal-left flex min-w-0 items-center" style={delay(i * 70)}>
                <div
                  className={cn(
                    'flex w-full min-w-0 items-center gap-2.5 rounded-full border glass py-2 pl-3.5 pr-3.5 transition-colors duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] @min-[600px]:py-2.5 @min-[600px]:pl-4',
                    lit === i ? 'border-[var(--ws-accent)]' : 'border-[var(--ws-line)]'
                  )}
                  {...focusProps(i)}
                >
                  <span className="w-5 shrink-0 text-[12px] font-semibold tabular-nums text-[var(--ws-ink-faint)]">[{i + 1}]</span>
                  <span
                    className="grid h-6 w-6 shrink-0 place-items-center rounded-full @min-[600px]:h-7 @min-[600px]:w-7"
                    style={{ backgroundColor: `color-mix(in srgb, ${color} 14%, transparent)`, color }}
                    aria-hidden
                  >
                    <KindIcon size={13} className="@min-[600px]:h-[14px] @min-[600px]:w-[14px]" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-semibold">{source.title}</span>
                    <span className="block truncate text-[11.5px] text-[var(--ws-ink-faint)] @min-[600px]:text-[12px]">{source.origin}</span>
                  </span>
                </div>
              </li>
            );
          })}
        </ul>

        {/* Knowledge map hub */}
        <div className="relative flex flex-col items-center justify-center gap-2 @min-[600px]:gap-0">
          <span className="h-4 w-px bg-[var(--ws-line-strong)] @min-[600px]:hidden" aria-hidden />
          <div className="ui-reveal-pop flex flex-col items-center gap-1.5 @min-[600px]:gap-2" style={delay(640)}>
            <div ref={hubRef} className="h-20 w-20 rounded-full border border-[var(--ws-line-strong)] glass p-2.5 @min-[600px]:h-24 @min-[600px]:w-24 @min-[600px]:p-3">
              <KnowledgeMapGlyph />
            </div>
            <span className="on-space whitespace-nowrap text-[12px] font-medium text-[var(--ws-ink)]">Your knowledge map</span>
          </div>
          <span className="h-4 w-px bg-[var(--ws-accent)]/70 @min-[600px]:hidden" aria-hidden />
        </div>

        {/* The cited answer as the copilot shows it: your question, then the answer and its sources */}
        <div className="relative flex items-center">
          <div className="ui-reveal-card flex w-full flex-col gap-3 rounded-3xl border border-[var(--ws-line)] glass p-3 @min-[600px]:rounded-4xl @min-[720px]:p-4" style={delay(820)}>
            <p
              className="ui-reveal-up max-w-[92%] self-end rounded-3xl bg-[var(--ws-accent-wash)] px-3.5 py-2 text-[13.5px] leading-relaxed ring-1 ring-[var(--ws-accent)]/25 @min-[600px]:max-w-[88%] @min-[600px]:rounded-4xl @min-[600px]:px-4 @min-[600px]:py-2.5 @min-[600px]:text-[14px]"
              style={delay(970)}
            >
              {QUESTION}
            </p>
            <div className="rounded-3xl border border-[var(--ws-line)] bg-[var(--ws-card)] px-3.5 py-3 @min-[600px]:rounded-4xl @min-[600px]:px-4">
              <p className="font-reading text-[14.5px] leading-relaxed @min-[600px]:text-[15px] @min-[720px]:text-[16px]">
                {ANSWER.map((sentence, s) => (
                  <span key={sentence.text} className="ui-reveal-fade" style={delay(1060 + s * 80)}>
                    {sentence.text}
                    <button
                      type="button"
                      {...focusProps(sentence.cite)}
                      aria-label={`Source ${sentence.cite + 1}: ${SOURCES[sentence.cite]?.title ?? ''}`}
                      className={cn(
                        'ui-press font-ui mx-1 inline-grid h-5 min-w-5 -translate-y-0.5 place-items-center rounded-full border px-1 align-middle text-[11.5px] font-semibold tabular-nums',
                        active === sentence.cite || (story?.arrived && story.s === s)
                          ? 'border-[var(--ws-accent)] bg-[var(--ws-accent)] text-[var(--ws-on-accent)]'
                          : 'border-[var(--ws-line-strong)] text-[var(--ws-accent-ink)]'
                      )}
                    >
                      {sentence.cite + 1}
                    </button>{' '}
                  </span>
                ))}
              </p>
            </div>
          </div>
        </div>
      </div>
    </figure>
  );
}
