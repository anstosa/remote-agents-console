import { performance } from 'node:perf_hooks';
import { agentKinds, type AgentKind } from '../adapters/types.js';

export type AnalyticsActor = 'human' | 'agent' | 'automation' | 'unknown';
export type AnalyticsOutcome = 'completed' | 'cancelled' | 'failed';
export type AnalyticsTool = 'shell' | 'file-change' | 'mcp' | 'search' | 'agent' | 'other';
export type AnalyticsStamp = Readonly<{ at: number; monotonic: number }>;
export type AnalyticsTarget = Readonly<{
  agentId: string;
  kind: AgentKind;
  worktreeId?: string;
  conversationId?: string;
  transport?: 'structured' | 'tmux';
}>;
export type AnalyticsPromptObservation = AnalyticsStamp & AnalyticsTarget & Readonly<{
  type: 'prompt-accepted' | 'prompt-delivered';
  requestId: string;
  actor: AnalyticsActor;
  turnId?: string;
  queued?: true;
}>;
export type AnalyticsPromptTerminal = AnalyticsStamp & Pick<AnalyticsTarget, 'agentId'> & Partial<AnalyticsTarget> & Readonly<{
  type: 'prompt-failed' | 'prompt-cancelled';
  requestId: string;
}>;
export type AnalyticsQuestionType = 'question-opened' | 'question-answered' | 'question-dismissed' | 'question-cancelled' | 'question-unanswered' | 'question-closed';
type NativeSignal =
  | { type: 'turn-started' | 'first-response'; turnId: string }
  | { type: 'turn-settled'; turnId: string; outcome: AnalyticsOutcome }
  | { type: AnalyticsQuestionType; turnId: string; questionId: string }
  | { type: 'tool-started' | 'tool-ended'; turnId: string; toolId: string; tool: AnalyticsTool; failed?: boolean; durationMs?: number }
  | { type: 'turn-gap'; turnId: string };
export type AnalyticsNativeSignal = AnalyticsStamp & NativeSignal;
export type AnalyticsNativeReceipt = AnalyticsNativeSignal | (AnalyticsStamp & { type: 'native-confirmed'; turnId: string });
export type AnalyticsNativeObserver = (conversationId: string, event: AnalyticsNativeReceipt) => void;
export type AnalyticsNativeObservation = AnalyticsTarget & AnalyticsNativeSignal & Readonly<{ requestId: string }>;
export type AnalyticsSourceEvent = AnalyticsPromptObservation | AnalyticsPromptTerminal | AnalyticsNativeObservation |
  (AnalyticsStamp & AnalyticsTarget & Readonly<{ type: 'conversation-started' }>) |
  (AnalyticsStamp & AnalyticsTarget & Readonly<{ type: 'native-coverage-unavailable'; requestId: string }>) |
  (AnalyticsStamp & AnalyticsTarget & Readonly<{ type: AnalyticsQuestionType; questionId: string; questionGeneration: string; human?: false }>);
export type AnalyticsSourceObserver = (event: AnalyticsSourceEvent) => void;

// bound one deferred observation without retaining extra wire or caller metadata
export function boundedAnalyticsEvent(event: AnalyticsSourceEvent): AnalyticsSourceEvent | undefined {
  // confirm observation clocks before admitting a journal transaction
  if (!Number.isSafeInteger(event.at) || event.at < 0 || !Number.isFinite(event.monotonic) || event.monotonic < 0) return undefined;
  const requestId = 'requestId' in event ? event.requestId : undefined;
  const turnId = 'turnId' in event ? event.turnId : undefined;
  const toolId = 'toolId' in event ? event.toolId : undefined;
  const questionId = 'questionId' in event ? event.questionId : undefined;
  const questionGeneration = 'questionGeneration' in event ? event.questionGeneration : undefined;
  // only bounded exact identifiers may enter the journal queue
  const validId = (value: unknown): boolean => value === undefined || typeof value === 'string' && value.length > 0 && value.length <= 4_096;
  // a single malformed optional identity cannot be replaced with a broader key
  if (event.agentId === undefined || ![event.agentId, event.worktreeId, event.conversationId, requestId, turnId, toolId, questionId, questionGeneration].every(validId)
    || event.kind !== undefined && !agentKinds.includes(event.kind)
    || event.transport !== undefined && event.transport !== 'structured' && event.transport !== 'tmux') return undefined;
  const target = { at: event.at, monotonic: event.monotonic, agentId: event.agentId, kind: event.kind, worktreeId: event.worktreeId, conversationId: event.conversationId, transport: event.transport };
  // copy only the fixed event metadata used to make durable facts
  switch (event.type) {
    case 'prompt-accepted':
    case 'prompt-delivered':
      // queue provenance and actor categories are not arbitrary labels
      if (requestId === undefined || !['human', 'agent', 'automation', 'unknown'].includes(event.actor)) return undefined;
      return { ...target, kind: event.kind, type: event.type, requestId, actor: event.actor, turnId, ...(event.queued === true ? { queued: true } : {}) };
    case 'prompt-failed':
    case 'prompt-cancelled':
      return requestId === undefined ? undefined : { ...target, type: event.type, requestId };
    case 'conversation-started':
      return { ...target, kind: event.kind, type: event.type };
    case 'native-coverage-unavailable':
      return requestId === undefined ? undefined : { ...target, kind: event.kind, type: event.type, requestId };
    case 'turn-started':
    case 'first-response':
    case 'turn-gap':
      return requestId === undefined || turnId === undefined ? undefined : { ...target, kind: event.kind, type: event.type, requestId, turnId };
    case 'turn-settled':
      // only exact terminal outcomes belong to the fixed taxonomy
      if (requestId === undefined || turnId === undefined || !['completed', 'failed', 'cancelled'].includes(event.outcome)) return undefined;
      return { ...target, kind: event.kind, type: event.type, requestId, turnId, outcome: event.outcome };
    case 'tool-started':
    case 'tool-ended':
      // keep unknown tool statuses separate from measured outcomes
      if (requestId === undefined || turnId === undefined || toolId === undefined || !['shell', 'file-change', 'mcp', 'search', 'agent', 'other'].includes(event.tool)) return undefined;
      return { ...target, kind: event.kind, type: event.type, requestId, turnId, toolId, tool: event.tool,
        ...(typeof event.failed === 'boolean' ? { failed: event.failed } : {}),
        ...(typeof event.durationMs === 'number' && Number.isFinite(event.durationMs) ? { durationMs: event.durationMs } : {}) };
    case 'question-opened':
    case 'question-answered':
    case 'question-dismissed':
    case 'question-cancelled':
    case 'question-unanswered':
    case 'question-closed':
      // an ordinary owner supplies a generation instead of a native turn
      if (questionId === undefined) return undefined;
      // keep only the explicit human or non-human classification
      if ('questionGeneration' in event && questionGeneration !== undefined) return { ...target, kind: event.kind, type: event.type, questionId, questionGeneration, ...(event.human === false ? { human: false } : {}) };
      return requestId === undefined || turnId === undefined ? undefined : { ...target, kind: event.kind, type: event.type, requestId, turnId, questionId };
  }
}

// stamp local observation without reading provider clocks
export function analyticsStamp(): AnalyticsStamp {
  return { at: Date.now(), monotonic: performance.now() };
}

// never let a metrics consumer affect the owning operation
export function reportAnalytics(observer: AnalyticsSourceObserver | undefined, event: AnalyticsSourceEvent): void {
  try { observer?.(event); } catch { /* analytics is not authority */ }
}

// retain only exact, bounded provisional native evidence
export class NativeAnalyticsAttempt {
  private readonly opened = performance.now();
  private readonly pending: AnalyticsNativeSignal[] = [];
  private confirmed?: AnalyticsNativeReceipt;
  private accepted = false;
  private overflow = false;
  private seenFirst = false;
  private settled = false;

  // pin one optional collector to a single native request
  constructor(readonly conversationId: string, private readonly observer: AnalyticsNativeObserver) {}

  // anchor delivery to the matched rpc response line
  confirm(turnId: string): void {
    this.confirmed = { ...analyticsStamp(), type: 'native-confirmed', turnId };
  }

  // admit only the turn belonging to the confirmed delivery
  accept(): void {
    const proof = this.confirmed;
    // a missing response supplies no durable provenance
    if (proof === undefined) return;
    this.publish(proof);
    // visible coverage must reflect lost provisional evidence
    if (this.overflow || performance.now() - this.opened > 30_000) {
      this.publish({ ...analyticsStamp(), type: 'turn-gap', turnId: proof.turnId });
      this.pending.length = 0;
      return;
    }
    this.accepted = true;
    // replay only matching source metadata
    for (const event of this.pending.splice(0)) this.observe(event);
  }

  // retain only one visible response and no unbounded early data
  observe(event: AnalyticsNativeSignal): void {
    // discard stale or foreign native items once authority is available
    if (this.confirmed !== undefined && this.confirmed.turnId !== event.turnId) return;
    // do not expose a provisional attempt through queryable analytics
    if (!this.accepted) {
      // bound both time and intake
      if (this.pending.length >= 32 || performance.now() - this.opened > 30_000) this.overflow = true;
      else this.pending.push(event);
      return;
    }
    // a later delta cannot replace the true first visible response
    if (event.type === 'first-response') {
      // retire exact duplicate deltas
      if (this.seenFirst) return;
      this.seenFirst = true;
    }
    // remember definitive closure without fabricating one on disconnect
    if (event.type === 'turn-settled') this.settled = true;
    this.publish(event);
  }

  // report a lost live interval without inventing a terminal outcome
  disconnect(): void {
    const proof = this.confirmed;
    // a completed turn no longer needs a loss observation
    if (proof === undefined || this.settled) return;
    this.publish({ ...analyticsStamp(), type: 'turn-gap', turnId: proof.turnId });
    this.accepted = false;
    this.pending.length = 0;
  }

  // keep publication observational even if a collector throws
  private publish(event: AnalyticsNativeReceipt): void {
    try { this.observer(this.conversationId, event); } catch { /* the native operation owns delivery */ }
  }
}
