import { useEffect, useId, useMemo, useRef, useState, type Dispatch, type ReactNode, type RefObject, type SetStateAction, type UIEvent } from 'react';
import { ArrowUp, Check, ChevronRight, Copy, CornerDownRight, Loader2, Maximize2, Minimize2, Network, PanelRightClose, Plus, RotateCw, Square, X } from 'lucide-react';
import type { AnswerExtras, ChatMessage, ResearchThread } from '@/api/chat';
import type { Source } from '@/api/sources';
import MarkdownRenderer from '@/components/common/MarkdownRenderer';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { resolveReferencedSources, splitReferences, type RawCitation, type ReferencedSourceItem } from '@/lib/citations';
import { introDelay } from '@/lib/motion';
import { cn } from '@/lib/utils';
import { ANSWER_STAGES } from '@/features/marketing/pipelineStages';
import PipelineStrip from '../PipelineStrip';
import { ADD_SOURCE_OPTIONS, KIND_ICON, runAddSourceOption, type AddSourceApi } from '../canvas/addSourceOptions';
import type { EntityFocus } from '../canvas/SourcesDock';
import { getSourceTitle, kindColor } from '../sourceMeta';
import type { useResearchChat } from './useResearchChat';
import { attachConcept, splitConcept } from './conceptContext';
import { ResearchSteps } from './ResearchActivity';
import { CitationCard } from './answer/CitationCard';
import { RelationMap } from './answer/RelationMap';
import { ResearchThreads } from './answer/ResearchThreads';
import { answerStage, traceSummary, traceToActivity, type ResearchActivityItem } from './researchProgress';
import { useStarterQuestions } from './useStarterQuestions';
import IngestStatus from './IngestStatus';
import type { PendingSource } from '../useWorkspaceData';
import { PANEL_HEADER, PANEL_TITLE } from '../workspaceLayout';

type Chat = ReturnType<typeof useResearchChat>;
type AddSourceAction = (typeof ADD_SOURCE_OPTIONS)[number]['action'];

/** Text put into the prompt box from elsewhere (the map, a source). A new nonce applies it again. */
export interface ComposerDraft {
  text: string;
  nonce: number;
  /** Leave a question the user is already typing in place. */
  keepTyped?: boolean;
}

// Each add-source button in the prompt box also drafts a matching question, unless one is already written
const STARTER_PROMPTS: Record<AddSourceAction, string> = {
  youtube: 'Extract key insights, chapters, and fact-check arguments from this lecture video: ',
  github: 'Analyze repository architecture and summarize technical design tradeoffs: ',
  web: 'Synthesize the methodology and conclusions of this page or paper: ',
  file: 'Summarize the key points of the file I just added.',
};

interface IngestControls {
  items: PendingSource[];
  onRetry: (tempId: string) => void;
  onDismiss: (tempId: string) => void;
}

interface CopilotChatProps {
  chat: Chat;
  sessionId: string | null;
  /** Title of the active research session, shown in the center chat header & empty state. */
  sessionTitle?: string;
  /** Total number of sources in the active session, shown beside the composer like NotebookLM. */
  sourceCount?: number;
  /**
   * A new conversation with nothing sent yet: centered greeting with suggested question cards and the composer.
   * The thread appears with the first message.
   */
  promptBox: boolean;
  addSource: AddSourceApi;
  /** Sources being added (dropped on the globe or added elsewhere), shown above the composer as they're indexed. */
  ingest: IngestControls;
  /** Widens the window to full height, or brings it back to its usual size when `expanded`. */
  onToggleExpand?: () => void;
  expanded?: boolean;
  /** Closes the window; the top bar's Ask button brings it back. */
  onClose?: () => void;
  /** Folds the chat's column to a rail beside the map, where it's a column of its own rather than a window. */
  onMinimize?: () => void;
  draft: ComposerDraft | null;
  /** The concept picked on the map; questions sent are about it, and a chip above the message box says so. */
  entityFocus: EntityFocus | null;
  onClearConcept: () => void;
  selectedSource: Source | null;
  onClearSource: () => void;
  sourcesById: Map<string, Source>;
  onHoverSource: (id: string | null) => void;
  onSelectSource: (id: string) => void;
  /** The knowledge-map concept with this name, if there is one, so the answer can offer to show it. */
  findConcept?: (label: string) => EntityFocus | null;
  /** Picks a concept on the knowledge map. */
  onFocusConcept?: (concept: EntityFocus) => void;
}

/** An answer's research threads; older answers only saved plain questions. */
function threadsOf(msg: ChatMessage): ResearchThread[] {
  if (msg.answer_extras?.threads?.length) return msg.answer_extras.threads;
  return (msg.suggested_questions ?? []).map((question) => ({ kind: 'deeper' as const, text: '', question }));
}

function shouldApplyDraft(draft: ComposerDraft, input: string, drafted: string | null): boolean {
  if (!draft.keepTyped) return true;
  return input.trim() === '' || input === drafted;
}

function focusTextareaAtEnd(inputRef: RefObject<HTMLTextAreaElement>) {
  const el = inputRef.current;
  if (!el) return;
  el.focus();
  el.setSelectionRange(el.value.length, el.value.length);
}

function fitTextareaHeight(el: HTMLTextAreaElement) {
  if (!el.getClientRects().length) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
}

function getComposerPlaceholder(
  isRateLimited: boolean,
  cooldownSec: number,
  entityFocus: EntityFocus | null,
  hasMessages: boolean
): string {
  if (isRateLimited) return `Ready again in ${cooldownSec}s`;
  if (entityFocus) return `Ask about ${entityFocus.name}`;
  return hasMessages ? 'Ask a follow-up…' : 'Ask a question or explore your sources…';
}

function buildSuggestions(entityFocus: EntityFocus | null, selectedSource: Source | null): string[] {
  const list: string[] = [];
  if (entityFocus) list.push(`Explain "${entityFocus.name}" using my sources`);
  if (selectedSource) list.push(`Summarize "${getSourceTitle(selectedSource)}"`);
  list.push(
    'Where do my sources agree, and where do they disagree?',
    'Which concepts connect the most sources?'
  );
  if (list.length < 4) list.push('Suggest a reading order for these sources');
  return list.slice(0, 4);
}

function buildStarterQuestions(
  entityFocus: EntityFocus | null,
  selectedSource: Source | null,
  baseQuestions: string[]
): string[] {
  const list: string[] = [];
  if (entityFocus) list.push(`Explain "${entityFocus.name}" using my sources`);
  if (selectedSource) list.push(`Summarize "${getSourceTitle(selectedSource)}"`);
  return [...list, ...baseQuestions].slice(0, 5);
}

function formatOutgoingMessage(text: string, entityFocus: EntityFocus | null): string {
  return entityFocus ? attachConcept(text, entityFocus.name) : text;
}

function nextPromptAfterAddSource(prev: string, action: AddSourceAction): string {
  return prev.trim() ? prev : STARTER_PROMPTS[action];
}

// "Ask Copilot" from the canvas or dock drops a prompt into the composer for the user to send.
// `drafted` is the text the last draft put in the box: while the box still holds exactly that, it's ours to replace
// or clear, and anything else is the user's own writing, which is left alone.
function useDraftSync(
  draft: ComposerDraft | null,
  entityFocus: EntityFocus | null,
  input: string,
  setInput: Dispatch<SetStateAction<string>>,
  inputRef: RefObject<HTMLTextAreaElement>
) {
  const [appliedDraft, setAppliedDraft] = useState<ComposerDraft | null>(null);
  const [drafted, setDrafted] = useState<string | null>(null);
  if (draft && draft !== appliedDraft) {
    setAppliedDraft(draft);
    if (shouldApplyDraft(draft, input, drafted)) {
      setInput(draft.text);
      setDrafted(draft.text);
    }
  }

  // Letting go of the concept takes back the question drafted about it
  const nextFocusId = entityFocus?.id ?? null;
  const [focusedId, setFocusedId] = useState(nextFocusId);
  if (nextFocusId !== focusedId) {
    setFocusedId(nextFocusId);
    if (!entityFocus && drafted !== null && input === drafted) {
      setInput('');
      setDrafted(null);
    }
  }

  useEffect(() => {
    if (!draft) return;
    requestAnimationFrame(() => focusTextareaAtEnd(inputRef));
  }, [draft, inputRef]);
}

// The input grows with what's typed, up to 160px. A hidden window (closed or minimized) measures 0, so it's only
// measured while it shows, and again whenever it appears or changes width (the window being resized or expanded).
function useAutoResizeTextarea(inputRef: RefObject<HTMLTextAreaElement>, input: string) {
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    fitTextareaHeight(el);
    let width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fitTextareaHeight(el);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [inputRef, input]);
}

function useThreadAutoScroll({
  sessionId,
  hasThread,
  messages,
  status,
  activity,
  step,
}: {
  sessionId: string | null;
  hasThread: boolean;
  messages: ChatMessage[];
  status: Chat['status'];
  activity: Chat['activity'];
  step: Chat['step'];
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);

  // Opening a chat starts at its latest message, whatever was scrolled to in the one before it.
  // Declared before the scroll effect below so the reset is in place when it runs.
  useEffect(() => {
    pinnedRef.current = true;
  }, [sessionId]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [sessionId, messages, status, activity, step]);

  // Research steps grow and animate in without any state change of their own, so follow the thread's height
  // itself: while pinned to the bottom, every growth keeps the newest step in view. The window is watched too, since
  // a chat loaded while minimized or closed measures 0 and has to land on its latest message once it shows.
  useEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!hasThread || !el || !content) return;
    const ro = new ResizeObserver(() => {
      if (pinnedRef.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(content);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasThread]);

  const pinToBottom = () => {
    pinnedRef.current = true;
  };

  const handleScroll = (e: UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  return { scrollRef, contentRef, pinToBottom, handleScroll };
}

export default function CopilotChat({
  chat,
  sessionId,
  sessionTitle,
  sourceCount = 0,
  promptBox,
  addSource,
  ingest,
  onToggleExpand,
  expanded = false,
  onClose,
  onMinimize,
  draft,
  entityFocus,
  onClearConcept,
  selectedSource,
  onClearSource,
  sourcesById,
  onHoverSource,
  onSelectSource,
  findConcept,
  onFocusConcept,
}: Readonly<CopilotChatProps>) {
  const { messages, status, step, activity, isLoadingHistory, isHistoryError, retryHistory, send, stop, isRateLimited, cooldownSec } = chat;
  const starters = useStarterQuestions(promptBox);
  const [input, setInput] = useState('');
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const busy = status !== 'idle';

  useDraftSync(draft, entityFocus, input, setInput, inputRef);
  useAutoResizeTextarea(inputRef, input);

  const hasThread = !promptBox && !isLoadingHistory && !isHistoryError && messages.length > 0;
  const { scrollRef, contentRef, pinToBottom, handleScroll } = useThreadAutoScroll({
    sessionId,
    hasThread,
    messages,
    status,
    activity,
    step,
  });

  const submit = async () => {
    if (!input.trim() || busy) return;
    const text = input;
    setInput('');
    pinToBottom();
    const ok = await send(formatOutgoingMessage(text, entityFocus));
    if (!ok) setInput(text);
  };

  const handleSubmit = () => {
    void submit();
  };

  const askFollowUp = (question: string) => {
    if (busy || isRateLimited) return;
    pinToBottom();
    void send(question);
  };

  const suggestions = useMemo(() => buildSuggestions(entityFocus, selectedSource), [entityFocus, selectedSource]);

  // Prompt box: questions about what's selected on the map first, then ones the knowledge map suggests
  const starterQuestions = useMemo(
    () => buildStarterQuestions(entityFocus, selectedSource, starters.questions),
    [entityFocus, selectedSource, starters.questions]
  );

  const pickQuestion = (question: string) => {
    setInput(question);
    inputRef.current?.focus();
  };

  return (
    <div className="font-ui flex h-full min-h-0 flex-col text-[var(--ws-ink)]">
      {/* Header: Chat title and optional window controls */}
      <CopilotHeader
        sessionTitle={sessionTitle}
        sourceCount={sourceCount}
        expanded={expanded}
        onToggleExpand={onToggleExpand}
        onMinimize={onMinimize}
        onClose={onClose}
      />

      {/* Thread from the first message on, or centered welcome + suggested question cards above the composer */}
      {promptBox ? (
        <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-4 sidebar-scroll sm:px-5 sm:py-6">
          <div className="mx-auto flex min-h-full w-full max-w-[760px] flex-col justify-between gap-5 sm:gap-6">
            <div className="my-auto pt-2 sm:pt-4">
              <p className="text-[12px] font-medium uppercase tracking-[0.06em] text-[var(--ws-ink-faint)]">
                Research Chat
              </p>
              <h1 className="mt-1.5 text-[22px] font-semibold tracking-[-0.02em] text-[var(--ws-ink)] sm:text-[28px]">
                {sessionTitle || 'New research'}
              </h1>
              <p className="mt-2 max-w-[54ch] text-[14px] leading-relaxed text-[var(--ws-ink-soft)]">
                {sourceCount > 0
                  ? `Ask questions across your ${sourceCount} ${sourceCount === 1 ? 'source' : 'sources'}, compare ideas, or explore connected concepts in Studio.`
                  : 'Add sources from the left panel or paste a link, then ask questions to synthesize findings and map concepts.'}
              </p>
            </div>

            <StarterQuestionsSection
              fromMap={starters.fromMap}
              isLoading={starters.isLoading}
              onRefresh={starters.refresh}
              questions={starterQuestions}
              onPickQuestion={pickQuestion}
            />
          </div>
        </div>
      ) : (
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="ui-in-fade min-h-0 flex-1 overflow-y-auto px-3.5 py-4 sidebar-scroll sm:px-5 sm:py-6"
          aria-live="polite"
        >
          <div className="mx-auto flex min-h-full w-full max-w-[760px] flex-col">
            <CopilotThreadBody
              isLoadingHistory={isLoadingHistory}
              isHistoryError={isHistoryError}
              onRetryHistory={retryHistory}
              messages={messages}
              suggestions={suggestions}
              sessionTitle={sessionTitle}
              sourceCount={sourceCount}
              onPickSuggestion={pickQuestion}
              contentRef={contentRef}
              status={status}
              step={step}
              activity={activity}
              busy={busy}
              isRateLimited={isRateLimited}
              onAsk={askFollowUp}
              findConcept={findConcept}
              onFocusConcept={onFocusConcept}
              sourcesById={sourcesById}
              onHoverSource={onHoverSource}
              onSelectSource={onSelectSource}
            />
          </div>
        </div>
      )}

      {/* Composer */}
      <CopilotComposer
        promptBox={promptBox}
        sourceCount={sourceCount}
        ingest={ingest}
        selectedSource={selectedSource}
        onClearSource={onClearSource}
        entityFocus={entityFocus}
        onClearConcept={onClearConcept}
        addSource={addSource}
        input={input}
        setInput={setInput}
        inputRef={inputRef}
        busy={busy}
        isRateLimited={isRateLimited}
        cooldownSec={cooldownSec}
        hasMessages={messages.length > 0}
        onSubmit={handleSubmit}
        onStop={stop}
      />
    </div>
  );
}

function CopilotHeader({
  sessionTitle,
  sourceCount = 0,
  expanded,
  onToggleExpand,
  onMinimize,
  onClose,
}: Readonly<{
  sessionTitle?: string;
  sourceCount?: number;
  expanded: boolean;
  onToggleExpand?: () => void;
  onMinimize?: () => void;
  onClose?: () => void;
}>) {
  const hasControls = Boolean(onToggleExpand || onMinimize || onClose);
  return (
    <header className={cn(PANEL_HEADER, 'justify-between')}>
      <div className="flex min-w-0 items-center gap-2">
        <h2 className={PANEL_TITLE}>Chat</h2>
        {sessionTitle && sessionTitle !== 'New research' && (
          <span className="hidden truncate text-[12.5px] text-[var(--ws-ink-faint)] sm:inline">
            · {sessionTitle}
          </span>
        )}
      </div>
      <div className="-mr-1 flex shrink-0 items-center gap-1">
        {!hasControls && sourceCount > 0 && (
          <span className="rounded-full border border-[var(--ws-line)] bg-[var(--ws-card)] px-2.5 py-0.5 text-[11.5px] font-medium tabular-nums text-[var(--ws-ink-soft)]">
            {sourceCount} {sourceCount === 1 ? 'source' : 'sources'}
          </span>
        )}
        {onToggleExpand && (
          <WindowControl
            label={expanded ? 'Restore Research Copilot size' : 'Expand Research Copilot'}
            title={expanded ? 'Restore size' : 'Expand'}
            onClick={onToggleExpand}
          >
            {expanded ? <Minimize2 size={14} aria-hidden /> : <Maximize2 size={14} aria-hidden />}
          </WindowControl>
        )}
        {onMinimize && (
          <WindowControl label="Collapse Research Copilot" title="Collapse (Ctrl/⌘ J)" onClick={onMinimize}>
            <PanelRightClose size={15} aria-hidden />
          </WindowControl>
        )}
        {onClose && (
          <WindowControl label="Close Research Copilot" title="Close" onClick={onClose}>
            <X size={16} aria-hidden />
          </WindowControl>
        )}
      </div>
    </header>
  );
}

function StarterQuestionsSection({
  fromMap,
  isLoading,
  onRefresh,
  questions,
  onPickQuestion,
}: Readonly<{
  fromMap: boolean;
  isLoading: boolean;
  onRefresh: () => void;
  questions: string[];
  onPickQuestion: (question: string) => void;
}>) {
  return (
    <section aria-labelledby="copilot-ideas" className="ui-in-up shrink-0 pb-1" style={introDelay(60)}>
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <h3 id="copilot-ideas" className="text-[12px] font-medium text-[var(--ws-ink-faint)]">
          {fromMap ? 'Suggested from your sources' : 'Questions to start with'}
        </h3>
        <button
          type="button"
          onClick={onRefresh}
          disabled={isLoading}
          aria-label="Suggest new questions from your knowledge map"
          title="Suggest new questions"
          className="ui-press grid h-7 w-7 place-items-center rounded-full text-[var(--ws-ink-faint)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] disabled:cursor-wait cursor-pointer"
        >
          <RotateCw size={13} className={cn(isLoading && 'animate-spin text-[var(--ws-accent-ink)]')} />
        </button>
      </div>
      <ol
        className={cn(
          'grid grid-cols-1 gap-2.5 transition-opacity duration-300 sm:grid-cols-3',
          isLoading && 'opacity-50'
        )}
      >
        {questions.slice(0, 3).map((question) => (
          <li key={question} className="min-w-0">
            <button
              type="button"
              onClick={() => onPickQuestion(question)}
              disabled={isLoading}
              className="ui-press group flex h-full w-full flex-col justify-between gap-3 rounded-2xl border border-[var(--ws-line)] bg-[var(--ws-card)] p-3.5 text-left text-[13px] leading-snug text-[var(--ws-ink-soft)] transition-[border-color,background-color,transform,color] duration-150 hover:-translate-y-0.5 hover:border-[var(--ws-line-strong)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] disabled:cursor-wait cursor-pointer"
            >
              <span className="line-clamp-3">{question}</span>
              <CornerDownRight
                size={13}
                aria-hidden
                className="shrink-0 text-[var(--ws-ink-faint)] transition-colors group-hover:text-[var(--ws-accent-ink)]"
              />
            </button>
          </li>
        ))}
      </ol>
    </section>
  );
}

interface ConversationTurnProps {
  msg: ChatMessage;
  isLast: boolean;
  replyInProgress: boolean;
  status: Chat['status'];
  busy: boolean;
  isRateLimited: boolean;
  activity: Chat['activity'];
  onAsk: (question: string) => void;
  findConcept?: (label: string) => EntityFocus | null;
  onFocusConcept?: (concept: EntityFocus) => void;
  sourcesById: Map<string, Source>;
  onHoverSource: (id: string | null) => void;
  onSelectSource: (id: string) => void;
}

function ConversationTurn({
  msg,
  isLast,
  replyInProgress,
  status,
  busy,
  isRateLimited,
  activity,
  onAsk,
  findConcept,
  onFocusConcept,
  sourcesById,
  onHoverSource,
  onSelectSource,
}: Readonly<ConversationTurnProps>) {
  if (msg.role === 'user') return <UserBubble content={msg.content} />;
  // The reply opens before its first words arrive; until then the research steps below stand in for it
  if (isLast && replyInProgress && status === 'thinking' && !msg.content) return null;
  const isStreaming = isLast && status === 'streaming';
  const steps = isStreaming ? activity : traceToActivity(msg.research_trace);
  const stepsSummary = msg.research_trace ? traceSummary(msg.research_trace) : undefined;
  const threads = isLast && !busy ? threadsOf(msg) : [];
  return (
    <AssistantMessage
      content={msg.content}
      citations={msg.citations}
      steps={steps}
      stepsSummary={stepsSummary}
      isError={msg.status === 'error'}
      isStreaming={isStreaming}
      extras={msg.answer_extras}
      threads={threads}
      threadsDisabled={busy || isRateLimited}
      onAsk={onAsk}
      findConcept={findConcept}
      onFocusConcept={onFocusConcept}
      sourcesById={sourcesById}
      onHoverSource={onHoverSource}
      onSelectSource={onSelectSource}
    />
  );
}

interface CopilotThreadBodyProps {
  isLoadingHistory: boolean;
  isHistoryError: boolean;
  onRetryHistory: () => void;
  messages: ChatMessage[];
  suggestions: string[];
  sessionTitle?: string;
  sourceCount?: number;
  onPickSuggestion: (suggestion: string) => void;
  contentRef: RefObject<HTMLDivElement>;
  status: Chat['status'];
  step: Chat['step'];
  activity: Chat['activity'];
  busy: boolean;
  isRateLimited: boolean;
  onAsk: (question: string) => void;
  findConcept?: (label: string) => EntityFocus | null;
  onFocusConcept?: (concept: EntityFocus) => void;
  sourcesById: Map<string, Source>;
  onHoverSource: (id: string | null) => void;
  onSelectSource: (id: string) => void;
}

function CopilotThreadBody({
  isLoadingHistory,
  isHistoryError,
  onRetryHistory,
  messages,
  suggestions,
  sessionTitle,
  sourceCount = 0,
  onPickSuggestion,
  contentRef,
  status,
  step,
  activity,
  busy,
  isRateLimited,
  onAsk,
  findConcept,
  onFocusConcept,
  sourcesById,
  onHoverSource,
  onSelectSource,
}: Readonly<CopilotThreadBodyProps>) {
  if (isLoadingHistory) {
    return (
      <div role="status" className="flex flex-1 items-center justify-center gap-2 text-[13px] text-[var(--ws-ink-soft)]">
        <Loader2 size={15} className="animate-spin text-[var(--ws-accent)]" aria-hidden /> Loading conversation
      </div>
    );
  }
  if (isHistoryError) {
    return (
      <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-8 text-center">
        <p className="max-w-[36ch] text-[13.5px] leading-relaxed text-[var(--ws-ink-soft)]">Couldn't load this conversation.</p>
        <button
          type="button"
          onClick={onRetryHistory}
          className="ui-press h-9 rounded-full bg-[var(--ws-card-hover)] px-4 text-[13px] font-medium text-[var(--ws-ink)] ring-1 ring-[var(--ws-line)] hover:ring-[var(--ws-line-strong)] cursor-pointer"
        >
          Try again
        </button>
      </div>
    );
  }
  if (messages.length === 0) {
    return (
      <div className="flex flex-1 flex-col justify-between gap-6 pb-1">
        <div className="my-auto pt-4">
          <p className="text-[12px] font-medium uppercase tracking-[0.06em] text-[var(--ws-ink-faint)]">
            Research Session
          </p>
          <h1 className="mt-1.5 text-[24px] font-semibold tracking-[-0.02em] text-[var(--ws-ink)] sm:text-[28px]">
            {sessionTitle || 'Research session'}
          </h1>
          <p className="mt-2 max-w-[54ch] text-[14px] leading-relaxed text-[var(--ws-ink-soft)]">
            {sourceCount > 0
              ? `Ready to analyze ${sourceCount} ${sourceCount === 1 ? 'source' : 'sources'}. Pick a question below or type your own.`
              : 'Add sources from the left panel to ground answers and build your concept map in Studio.'}
          </p>
        </div>
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
          {suggestions.slice(0, 3).map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => onPickSuggestion(s)}
              className="ui-press group flex h-full flex-col justify-between gap-3 rounded-2xl border border-[var(--ws-line)] bg-[var(--ws-card)] p-3.5 text-left text-[13px] leading-snug text-[var(--ws-ink-soft)] transition-[border-color,background-color,transform,color] duration-150 hover:-translate-y-0.5 hover:border-[var(--ws-line-strong)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] cursor-pointer"
            >
              <span className="line-clamp-3">{s}</span>
              <CornerDownRight
                size={13}
                aria-hidden
                className="shrink-0 text-[var(--ws-ink-faint)] transition-colors group-hover:text-[var(--ws-accent-ink)]"
              />
            </button>
          ))}
        </div>
      </div>
    );
  }

  // The conversation's turns. While an answer is generated, the answer half of the pipeline sits right above its
  // steps: after the question while it's researched, then at the top of the reply as it streams. One key in one
  // list, so it carries on rather than restarting when the reply begins.
  const lastMessage = messages.at(-1);
  const replyInProgress = busy && lastMessage?.role === 'assistant' && lastMessage.status === 'streaming';
  const turns: ReactNode[] = messages.map((msg, i) => (
    <ConversationTurn
      key={msg.id || i}
      msg={msg}
      isLast={i === messages.length - 1}
      replyInProgress={replyInProgress}
      status={status}
      busy={busy}
      isRateLimited={isRateLimited}
      activity={activity}
      onAsk={onAsk}
      findConcept={findConcept}
      onFocusConcept={onFocusConcept}
      sourcesById={sourcesById}
      onHoverSource={onHoverSource}
      onSelectSource={onSelectSource}
    />
  ));
  if (busy) {
    turns.splice(
      replyInProgress ? turns.length - 1 : turns.length,
      0,
      <PipelineStrip
        key="answer-pipeline"
        stages={ANSWER_STAGES}
        active={answerStage(activity, status === 'streaming')}
        loop={{ from: 1, to: 0, live: activity.some((a) => a.kind === 'retry') }}
        className="-mb-3 w-[168px]"
      />
    );
  }

  return (
    <div ref={contentRef} className="flex flex-col gap-7">
      {turns}
      {status === 'thinking' && <ResearchSteps items={activity} live fallback={step || 'Retrieving context'} />}
    </div>
  );
}

function ComposerContextChips({
  selectedSource,
  onClearSource,
  entityFocus,
  onClearConcept,
  onAskTemplate,
}: Readonly<{
  selectedSource: Source | null;
  onClearSource: () => void;
  entityFocus: EntityFocus | null;
  onClearConcept: () => void;
  onAskTemplate: (prompt: string) => void;
}>) {
  if (!selectedSource && !entityFocus) return null;
  return (
    <div className="flex flex-wrap gap-1.5">
      {selectedSource && (
        <ContextChip
          label="Source"
          value={getSourceTitle(selectedSource)}
          onAsk={() => onAskTemplate(`Summarize the key findings in "${getSourceTitle(selectedSource)}".`)}
          onClear={onClearSource}
        />
      )}
      {entityFocus && (
        <ContextChip
          label="Concept"
          value={entityFocus.name}
          onAsk={() => onAskTemplate(`Explain "${entityFocus.name}" using my sources`)}
          onClear={onClearConcept}
        />
      )}
    </div>
  );
}

function ComposerAddSourceMenu({
  addSource,
  onSelectAction,
}: Readonly<{
  addSource: AddSourceApi;
  onSelectAction: (action: AddSourceAction) => void;
}>) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Add a source"
          title="Add a source"
          className="ui-press grid h-9 w-9 shrink-0 place-items-center rounded-full text-[var(--ws-ink-soft)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] data-[state=open]:bg-[var(--ws-card-hover)] data-[state=open]:text-[var(--ws-ink)] cursor-pointer"
        >
          <Plus size={17} aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" sideOffset={8} className="font-ui min-w-[230px]">
        {ADD_SOURCE_OPTIONS.map((opt) => {
          const Icon = KIND_ICON[opt.kind];
          return (
            <DropdownMenuItem
              key={opt.action}
              disabled={addSource.disabled}
              onSelect={() => onSelectAction(opt.action)}
              className="gap-2.5 py-2 text-[13px]"
            >
              <Icon size={15} style={{ color: kindColor(opt.kind) }} aria-hidden />
              Add {opt.label}
            </DropdownMenuItem>
          );
        })}
        {addSource.disabled && (
          <p className="px-2 py-1.5 text-[12px] text-[var(--ws-ink-soft)]">Adding sources is paused for {addSource.cooldownSec}s</p>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ComposerSubmitButton({
  busy,
  hasText,
  isRateLimited,
  cooldownSec,
  onStop,
}: Readonly<{
  busy: boolean;
  hasText: boolean;
  isRateLimited: boolean;
  cooldownSec: number;
  onStop: () => void;
}>) {
  if (busy) {
    return (
      <button
        type="button"
        onClick={onStop}
        aria-label="Stop generating"
        title="Stop generating (Esc)"
        className="ui-press flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-[var(--ws-ink)] px-3 text-[12.5px] font-semibold text-[var(--ws-drawer)] cursor-pointer"
      >
        <Square size={11} className="fill-current" /> Stop
      </button>
    );
  }
  const canSend = hasText && !isRateLimited;
  return (
    <button
      type="submit"
      disabled={!canSend}
      aria-label="Send"
      className={cn(
        'grid h-9 w-9 shrink-0 place-items-center rounded-full transition-colors',
        canSend
          ? 'glass-accent bg-[var(--ws-accent)] text-[var(--ws-on-accent)] hover:brightness-110 cursor-pointer'
          : 'bg-[var(--ws-card-hover)] text-[var(--ws-ink-faint)] cursor-not-allowed'
      )}
    >
      {isRateLimited ? <span className="text-[11px] font-semibold tabular-nums">{cooldownSec}s</span> : <ArrowUp size={17} strokeWidth={2.4} />}
    </button>
  );
}

interface CopilotComposerProps {
  promptBox: boolean;
  sourceCount?: number;
  ingest: IngestControls;
  selectedSource: Source | null;
  onClearSource: () => void;
  entityFocus: EntityFocus | null;
  onClearConcept: () => void;
  addSource: AddSourceApi;
  input: string;
  setInput: Dispatch<SetStateAction<string>>;
  inputRef: RefObject<HTMLTextAreaElement>;
  busy: boolean;
  isRateLimited: boolean;
  cooldownSec: number;
  hasMessages: boolean;
  onSubmit: () => void;
  onStop: () => void;
}

function CopilotComposer({
  promptBox,
  sourceCount = 0,
  ingest,
  selectedSource,
  onClearSource,
  entityFocus,
  onClearConcept,
  addSource,
  input,
  setInput,
  inputRef,
  busy,
  isRateLimited,
  cooldownSec,
  hasMessages,
  onSubmit,
  onStop,
}: Readonly<CopilotComposerProps>) {
  const placeholder = getComposerPlaceholder(isRateLimited, cooldownSec, entityFocus, hasMessages);
  const handleSelectAddSource = (action: AddSourceAction) => {
    runAddSourceOption(addSource, action);
    if (promptBox) setInput((prev) => nextPromptAfterAddSource(prev, action));
  };

  return (
    <div className={cn('mx-auto w-full max-w-[760px] shrink-0 space-y-2 px-3 pb-3 sm:px-4 sm:pb-4', promptBox && 'pt-1')}>
      {ingest.items.length > 0 && <IngestStatus items={ingest.items} onRetry={ingest.onRetry} onDismiss={ingest.onDismiss} />}

      {/* What's being asked about: the source the map is narrowed to, and the concept picked on it (its card is on the map) */}
      <ComposerContextChips
        selectedSource={selectedSource}
        onClearSource={onClearSource}
        entityFocus={entityFocus}
        onClearConcept={onClearConcept}
        onAskTemplate={setInput}
      />

      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
        className="rounded-[28px] border border-[var(--ws-line)] bg-[var(--ws-card)] p-1.5 shadow-[0_8px_28px_rgba(0,0,0,0.28)] transition-[border-color,box-shadow] duration-200 focus-within:border-[var(--ws-accent)]/75 focus-within:shadow-[0_0_0_2px_var(--ws-accent-wash),0_12px_36px_rgba(0,0,0,0.42)]"
      >
        <label htmlFor="copilot-input" className="sr-only">
          Message the research agent
        </label>
        {/* One row: add a source, the question (growing with what's typed), source count, send. */}
        <div className="flex items-end gap-1.5">
          <ComposerAddSourceMenu addSource={addSource} onSelectAction={handleSelectAddSource} />
          <textarea
            id="copilot-input"
            ref={inputRef}
            rows={1}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                onSubmit();
              }
            }}
            placeholder={placeholder}
            className="block max-h-40 min-w-0 flex-1 resize-none bg-transparent px-1 py-1.5 text-base sm:text-[14px] leading-relaxed text-[var(--ws-ink)] placeholder:text-[var(--ws-ink-faint)] outline-none [caret-shape:auto]"
          />
          {sourceCount > 0 && (
            <span className="hidden shrink-0 self-center pr-1 text-[11.5px] font-medium tabular-nums text-[var(--ws-ink-faint)] sm:inline">
              {sourceCount} {sourceCount === 1 ? 'source' : 'sources'}
            </span>
          )}
          <ComposerSubmitButton
            busy={busy}
            hasText={Boolean(input.trim())}
            isRateLimited={isRateLimited}
            cooldownSec={cooldownSec}
            onStop={onStop}
          />
        </div>
      </form>
    </div>
  );
}

/** One of the window's minimize, expand and close buttons in the header. */
function WindowControl({
  label,
  title,
  onClick,
  children,
}: Readonly<{ label: string; title: string; onClick: () => void; children: ReactNode }>) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={title}
      className="ui-press grid h-8 w-8 shrink-0 place-items-center rounded-full text-[var(--ws-ink-soft)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] cursor-pointer"
    >
      {children}
    </button>
  );
}

/** Your message, with the concept it was asked about as a tag above it. */
export function UserBubble({ content }: Readonly<{ content: string }>) {
  const { concept, text } = splitConcept(content);
  return (
    <div className="flex justify-end">
      <div className="max-w-[88%] whitespace-pre-wrap rounded-3xl border border-[var(--ws-accent)]/40 bg-[color-mix(in_srgb,var(--ws-accent)_20%,transparent)] px-4 py-2.5 text-[14px] leading-relaxed text-[var(--ws-ink)]">
        {concept && (
          <span className="mb-1 flex w-fit max-w-full items-center gap-1 rounded-full bg-[var(--ws-card)] px-2 py-0.5 text-[11.5px] font-medium leading-normal">
            <Network size={11} className="shrink-0 text-[var(--ws-ink-soft)]" aria-hidden />
            <span className="truncate" title={concept}>{concept}</span>
          </span>
        )}
        <span>{text}</span>
      </div>
    </div>
  );
}

function ContextChip({
  label,
  value,
  onAsk,
  onClear,
}: Readonly<{ label: string; value: string; onAsk: () => void; onClear: () => void }>) {
  return (
    <div className="flex max-w-full items-center gap-1.5 rounded-full border border-[var(--ws-accent)]/35 bg-[var(--ws-accent-wash)] py-1 pl-2.5 pr-1 text-[12px]">
      <span className="max-w-[180px] truncate font-semibold text-[var(--ws-ink)]" title={`${label}: ${value}`}>{value}</span>
      <button type="button" onClick={onAsk} className="rounded-full px-1 font-medium text-[var(--ws-accent-ink)] hover:underline cursor-pointer">
        Ask
      </button>
      <button
        type="button"
        onClick={onClear}
        aria-label={`Clear ${label.toLowerCase()} context`}
        className="grid h-5 w-5 place-items-center rounded-full text-[var(--ws-ink-faint)] hover:text-[var(--ws-ink)] cursor-pointer"
      >
        <X size={12} />
      </button>
    </div>
  );
}

export function AssistantMessage({
  content,
  citations,
  extras,
  steps,
  stepsSummary,
  isError,
  isStreaming,
  threads,
  threadsDisabled,
  onAsk,
  findConcept,
  onFocusConcept,
  sourcesById,
  onHoverSource,
  onSelectSource,
}: Readonly<{
  content: string;
  citations?: RawCitation[];
  /** Evidence quotes, graph relations and research threads; null while streaming and on older answers. */
  extras?: AnswerExtras | null;
  /** The agent's research steps for this reply: live while it streams, the saved trace once it's done. */
  steps: ResearchActivityItem[];
  stepsSummary?: string;
  isError: boolean;
  isStreaming: boolean;
  threads: ResearchThread[];
  threadsDisabled: boolean;
  onAsk: (question: string) => void;
  findConcept?: (label: string) => EntityFocus | null;
  onFocusConcept?: (concept: EntityFocus) => void;
  sourcesById: Map<string, Source>;
  onHoverSource: (id: string | null) => void;
  onSelectSource: (id: string) => void;
}>) {
  // The appended reference list is shown as the interactive Sources list instead of raw markdown
  const { body } = useMemo(() => splitReferences(content), [content]);
  const refs = useMemo(() => resolveReferencedSources(citations, body), [citations, body]);
  const searchCount = steps.filter((s) => s.kind === 'search').length;
  const defaultSummary = searchCount === 1 ? 'Searched once' : `Searched ${searchCount} times`;
  const proseRef = useRef<HTMLDivElement>(null);
  const relations = isStreaming ? [] : extras?.relations ?? [];

  return (
    <article className="group/answer flex min-w-0 flex-col gap-4">
      {steps.length > 0 && (
        <ResearchSteps
          items={steps}
          live={false}
          summary={stepsSummary ?? defaultSummary}
        />
      )}

      {/* The answer, straight on the panel: the paragraph and bullets, each claim closed by its citation circles. The
          passage behind a circle opens over the answer, right under that circle's line */}
      <div className="relative">
        <div ref={proseRef} className={cn('ws-prose min-w-0', isError && 'is-error')}>
          {body ? (
            <MarkdownRenderer content={body} citationMarks markClaims={!isStreaming && !isError} />
          ) : (
            <p className="text-[13.5px] text-[var(--ws-ink-faint)]">No answer was returned.</p>
          )}
          {isStreaming && <span className="ws-caret" aria-hidden />}
        </div>
        {!isStreaming && !isError && body && (
          <CitationCard
            proseRef={proseRef}
            content={body}
            extras={extras}
            refs={refs}
            sourcesById={sourcesById}
            onHoverSource={onHoverSource}
            onSelectSource={onSelectSource}
          />
        )}
      </div>

      {relations.length > 0 && <RelationMap relations={relations} findConcept={findConcept} onFocusConcept={onFocusConcept} />}

      {!isStreaming && content && (
        <AnswerFooter
          refs={refs}
          content={content}
          sourcesById={sourcesById}
          onHoverSource={onHoverSource}
          onSelectSource={onSelectSource}
        />
      )}

      {/* Where to go next, only after an answer that drew on sources: small talk gets no follow-ups */}
      {refs.length > 0 && <ResearchThreads threads={threads.slice(0, MAX_THREADS)} disabled={threadsDisabled} onAsk={onAsk} />}
    </article>
  );
}

/** Follow-up questions offered under the latest answer. */
const MAX_THREADS = 2;

/**
 * Under an answer: what it cites, folded to "2 sources ›" until opened, and its actions (copy), which show while the
 * answer is pointed at or focused, and always on touch screens.
 */
function AnswerFooter({
  refs,
  content,
  sourcesById,
  onHoverSource,
  onSelectSource,
}: Readonly<{
  refs: ReferencedSourceItem[];
  content: string;
  sourcesById: Map<string, Source>;
  onHoverSource: (id: string | null) => void;
  onSelectSource: (id: string) => void;
}>) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const noun = refs.length === 1 ? 'source' : 'sources';

  return (
    <div className="-mt-1">
      <div className="-ml-2 flex items-center gap-1">
        {refs.length > 0 && (
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            aria-controls={listId}
            className="ui-press flex h-7 items-center gap-1 rounded-full px-2 text-[12.5px] text-[var(--ws-ink-soft)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] cursor-pointer"
          >
            <span className="tabular-nums">{refs.length}</span> {noun}
            <ChevronRight size={13} aria-hidden className={cn('transition-transform duration-200', open && 'rotate-90')} />
          </button>
        )}
        <div className="flex items-center opacity-0 transition-opacity duration-150 group-hover/answer:opacity-100 group-focus-within/answer:opacity-100 [@media(hover:none)]:opacity-100">
          <CopyAnswerButton content={content} />
        </div>
      </div>
      {open && (
        <ol id={listId} aria-label="Sources" className="ui-in-fade -mx-2 mt-1 flex flex-col">
          {refs.map((r) => (
            <SourceRow
              key={r.key}
              item={r}
              linked={Boolean(r.sourceId && sourcesById.has(r.sourceId))}
              onHoverSource={onHoverSource}
              onSelectSource={onSelectSource}
            />
          ))}
        </ol>
      )}
    </div>
  );
}

function CopyAnswerButton({ content }: Readonly<{ content: string }>) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard
          ?.writeText(content)
          .then(() => {
            setCopied(true);
            if (timer.current) clearTimeout(timer.current);
            timer.current = setTimeout(() => setCopied(false), 1600);
          })
          .catch(() => {
            // Clipboard access may be blocked on insecure origins or denied by browser permissions
          });
      }}
      aria-label={copied ? 'Copied' : 'Copy answer'}
      title={copied ? 'Copied' : 'Copy answer'}
      className="ui-press grid h-7 w-7 shrink-0 place-items-center rounded-full text-[var(--ws-ink-faint)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] cursor-pointer"
    >
      {copied ? <Check size={14} className="text-[var(--ws-accent-ink)]" /> : <Copy size={14} />}
    </button>
  );
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** One cited source: its number, name and (for a page) its site. It opens the source, or shows it on the map. */
function SourceRow({
  item,
  linked,
  onHoverSource,
  onSelectSource,
}: Readonly<{
  item: ReferencedSourceItem;
  linked: boolean;
  onHoverSource: (id: string | null) => void;
  onSelectSource: (id: string) => void;
}>) {
  const row = 'group flex w-full min-w-0 items-baseline gap-2.5 rounded-full px-2 py-1 text-left text-[13px] leading-5';
  const interactive = 'hover:bg-[var(--ws-card-hover)] cursor-pointer';
  const host = item.url ? hostOf(item.url) : '';
  const inner = (
    <>
      <span className="w-3.5 shrink-0 text-right text-[11.5px] tabular-nums text-[var(--ws-ink-faint)]">{item.displayIndex}</span>
      <span className="min-w-0 truncate text-[var(--ws-ink-soft)] group-hover:text-[var(--ws-ink)]">{item.sourceTitle}</span>
      {host && <span className="ml-auto shrink-0 pl-2 text-[11.5px] text-[var(--ws-ink-faint)]">{host}</span>}
    </>
  );

  let content;
  if (item.url) {
    content = (
      <a href={item.url} target="_blank" rel="noopener noreferrer" title={item.sourceTitle} className={cn(row, interactive)}>
        {inner}
      </a>
    );
  } else if (linked) {
    content = (
      <button type="button" onClick={() => onSelectSource(item.sourceId!)} title={`Show ${item.sourceTitle} on the map`} className={cn(row, interactive)}>
        {inner}
      </button>
    );
  } else {
    content = (
      <span title={item.sourceTitle} className={row}>
        {inner}
      </span>
    );
  }

  return (
    <li
      className="min-w-0"
      onMouseEnter={() => linked && onHoverSource(item.sourceId!)}
      onMouseLeave={() => linked && onHoverSource(null)}
    >
      {content}
    </li>
  );
}
