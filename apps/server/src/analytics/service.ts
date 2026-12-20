import { randomBytes } from 'node:crypto';
import { codexFamily } from '../adapters/types.js';
import type { AnalyticsFact, AnalyticsMetric, AnalyticsCorrelationFamily } from './events.js';
import { AnalyticsJournal, type AnalyticsCorrelation, type AnalyticsCorrelationMutation, type AnalyticsTransaction } from './journal.js';
import { boundedAnalyticsEvent, type AnalyticsSourceEvent, type AnalyticsSourceObserver } from './sources.js';

const joinMs = 90 * 86_400_000;
// performance.now is comparable only inside this process
const processOrigin = randomBytes(32).toString('base64url');

export class AnalyticsService {
  private stopped = false;

  // share the journal's durable correlation and receipt frontier
  constructor(readonly journal: AnalyticsJournal) {}

  // attach the synchronous fail-open observer to source-owned boundaries
  readonly observe: AnalyticsSourceObserver = event => {
    // do not retain observations or source payloads before startup
    if (this.stopped) return;
    const at = Number.isSafeInteger(event.at) && event.at >= 0 ? event.at : Date.now();
    // represent capture loss without turning it into prompt backpressure
    if (!this.journal.available) { this.journal.noteUnavailableObservation(at); return; }
    const metadata = boundedAnalyticsEvent(event);
    // reject malformed metadata without admitting or retaining the original payload
    if (metadata === undefined) { this.journal.noteUnavailableObservation(at); return; }
    // derive facts only after earlier admitted source transactions commit
    void this.journal.recordSource(metadata.at, () => this.consume(metadata));
  };

  // build one atomic transaction from the journal's committed source frontier
  private consume(event: AnalyticsSourceEvent): AnalyticsTransaction | undefined {
    const agent = this.journal.project('agent', event.agentId)!;
    const worktree = event.worktreeId === undefined ? undefined : this.journal.project('worktree', event.worktreeId);
    // codex and omx share the native codex conversation namespace
    const provider = event.kind !== undefined && codexFamily(event.kind) ? 'codex' : event.kind ?? 'unknown';
    const conversation = event.conversationId === undefined ? undefined : this.journal.project('conversation', provider, event.conversationId);
    const request = ('requestId' in event ? event.requestId : undefined) ?? '';
    const turn = ('turnId' in event ? event.turnId : undefined) ?? '';
    const question = ('questionId' in event ? event.questionId : undefined) ?? '';
    const tool = ('toolId' in event ? event.toolId : undefined) ?? '';
    const generation = 'questionGeneration' in event ? event.questionGeneration : turn;
    const identity = event.type.startsWith('prompt-') || event.type === 'native-coverage-unavailable'
      ? this.journal.project('source', event.type, request)!
      : event.type === 'conversation-started' && conversation !== undefined
        ? this.journal.project('source', event.type, conversation)!
        : this.journal.project('source', event.type, event.agentId, conversation ?? '', request, turn, question, tool, generation)!;
    // stable native identity survives a change in the console agent owner
    const receipt = conversation !== undefined && turn !== '' && !event.type.startsWith('prompt-')
      ? this.journal.project('source-native', event.type, conversation, turn, question, tool, generation)!
      : identity;
    // discard replay before assigning timestamps or changing pending state
    if (this.journal.hasReceipt(receipt)) return undefined;
    const target: Pick<AnalyticsFact, 'agent' | 'worktree' | 'conversation' | 'kind' | 'transport'> =
      { agent, worktree, conversation, kind: event.kind, transport: event.transport };
    const facts: AnalyticsFact[] = [];
    const correlations: AnalyticsCorrelationMutation[] = [];
    const receipts = [{ id: receipt, at: event.at }];
    const clock = this.journal.project('source-clock', processOrigin)!;
    const open = this.journal.openCorrelations();
    // look up only the exact projected owner of a pair
    const pair = (key: string): AnalyticsCorrelation | undefined => open.find(candidate => candidate.key === key);
    // keep the legacy deterministic fact ids when a pre-receipt journal is reopened
    const fact = (metric: AnalyticsMetric, value = 1, source = identity, extra: Partial<AnalyticsFact> = {}): void => {
      const id = this.journal.project('fact', source, metric)!;
      // schema-one facts may already exist without a corresponding source receipt
      if (!this.journal.hasFactReceipt(id)) facts.push({ id, metric, value, at: event.at, ...target, ...('tool' in event ? { tool: event.tool } : {}), ...extra });
    };
    // only the first occurrence owns a secondary receipt shared by multiple stages
    const first = (id: string): boolean => {
      // share the exact call or loss count with the prior observation
      if (this.journal.hasReceipt(id)) return false;
      receipts.push({ id, at: event.at });
      return true;
    };
    // retain projected metadata across process recovery without retaining authority
    const remember = (key: string, family: AnalyticsCorrelationFamily, replace = false): void => {
      // never re-time an already open boundary
      if (replace || pair(key) === undefined) correlations.push({ key, value: { ...target, key, family, at: event.at, monotonic: event.monotonic, clock, deadline: event.at + joinMs } });
    };
    // delete only an existing exact key
    const forget = (key: string): void => {
      // leave unrelated correlations unchanged
      if (pair(key) !== undefined) correlations.push({ key });
    };
    // scope uncertainty to the timing family that lost its proof
    const unavailable = (family: AnalyticsCorrelationFamily): void => {
      fact('timingUnavailable', 1, this.journal.project('source-timing-unavailable', identity, family)!, { family });
    };
    // compute elapsed time only for matching process and agreeing wall clocks
    const elapsed = (start: AnalyticsCorrelation | undefined, family: AnalyticsCorrelationFamily, expected = true): number | undefined => {
      // some lifecycles do not imply a prior observable opening
      if (start === undefined && !expected) return undefined;
      // a different process origin cannot supply a duration
      if (start !== undefined && !start.expired && start.clock === clock && event.at <= start.deadline) {
        const duration = event.monotonic - start.monotonic;
        // reject negative elapsed time or divergent wall and monotonic clocks
        if (Number.isFinite(duration) && duration >= 0 && duration <= joinMs && Math.abs(event.at - start.at - duration) < 1_000) return duration;
      }
      unavailable(family);
      return undefined;
    };

    const promptKey = this.journal.project('pair-prompt', request)!;
    const turnKey = this.journal.project('pair-turn', conversation ?? agent, turn)!;
    const deliveryKey = this.journal.project('pair-delivery', conversation ?? agent, request, turn)!;
    const questionKey = this.journal.project('pair-question', conversation ?? agent, question, generation)!;
    const toolKey = this.journal.project('pair-tool', conversation ?? agent, turn, tool)!;
    const toolCall = this.journal.project('source-tool-call', toolKey)!;
    const followKey = conversation === undefined ? undefined : this.journal.project('pair-follow', conversation);

    // a native boundary needs a provider conversation and its exact turn
    if ('turnId' in event && !event.type.startsWith('prompt-') && (conversation === undefined || turn === '' || request === '')) {
      unavailable(event.type.startsWith('question-') ? 'question' : event.type.startsWith('tool-') ? 'tool' : event.type === 'first-response' ? 'delivery' : 'turn');
      return { facts, receipts };
    }

    switch (event.type) {
      case 'prompt-accepted': {
        fact('prompts');
        fact(event.actor === 'human' ? 'humanPrompts' : event.actor === 'agent' ? 'agentPrompts' : event.actor === 'automation' ? 'automationPrompts' : 'unknownPrompts');
        // only successful durable admission creates pending queue work
        if (event.queued) {
          fact('queuedPrompts');
          remember(promptKey, 'prompt');
        }
        // only a new human request in the same conversation consumes its last completion
        if (event.actor === 'human' && followKey !== undefined) {
          const duration = elapsed(pair(followKey), 'follow', false);
          // no matching settlement means no follow-up sample
          if (duration !== undefined) fact('followUpMs', duration);
          forget(followKey);
        }
        break;
      }
      case 'prompt-delivered': {
        fact('deliveredPrompts');
        const duration = elapsed(pair(promptKey), 'prompt', false);
        // direct deliveries do not have a queue delay
        if (duration !== undefined) fact('queueMs', duration);
        forget(promptKey);
        // only an exact native delivery can anchor first-response timing
        if (turn !== '' && conversation !== undefined) remember(deliveryKey, 'delivery');
        break;
      }
      case 'prompt-failed':
      case 'prompt-cancelled': {
        const pending = pair(promptKey);
        // retain known admission dimensions when the queue owner has departed
        fact(event.type === 'prompt-failed' ? 'failedPrompts' : 'cancelledPrompts', 1, identity, {
          worktree: target.worktree ?? pending?.worktree,
          conversation: target.conversation ?? pending?.conversation,
          transport: target.transport ?? pending?.transport,
          kind: target.kind ?? pending?.kind
        });
        forget(promptKey);
        break;
      }
      case 'native-coverage-unavailable': {
        // deduplicate releases sharing the same request-level coverage fact
        const id = this.journal.project('source-native-unavailable', request)!;
        // use the first proven omission
        if (first(id)) fact('nativeUnavailable', 1, id);
        break;
      }
      case 'turn-started':
        fact('turns');
        remember(turnKey, 'turn');
        break;
      case 'first-response': {
        const duration = elapsed(pair(deliveryKey), 'delivery');
        // do not substitute a later response for a pre-confirmation response
        if (duration !== undefined) fact('firstResponseMs', duration);
        forget(deliveryKey);
        break;
      }
      case 'turn-settled': {
        fact(event.outcome === 'completed' ? 'completedTurns' : event.outcome === 'failed' ? 'failedTurns' : 'cancelledTurns');
        const duration = elapsed(pair(turnKey), 'turn');
        // work time is measured turn activity, not process lifetime
        if (duration !== undefined) {
          fact('workingMs', duration, identity, { startedAt: Math.max(0, Math.round(event.at - duration)) });
          fact('turnDurationMs', duration);
        }
        forget(turnKey);
        // a settled turn with no visible response leaves response timing unknown
        if (pair(deliveryKey) !== undefined) unavailable('delivery');
        forget(deliveryKey);
        const prior = followKey === undefined ? undefined : pair(followKey);
        // a new process may observe a newer settlement without comparing its monotonic time
        if (followKey !== undefined && (prior === undefined || prior.clock !== clock || prior.monotonic < event.monotonic)) remember(followKey, 'follow', true);
        break;
      }
      case 'question-opened':
        fact('openedQuestions');
        remember(questionKey, 'question');
        break;
      case 'question-answered': {
        fact('answeredQuestions');
        // only explicit human answers create a human response timing sample
        if (!('human' in event) || event.human !== false) {
          const duration = elapsed(pair(questionKey), 'question');
          // do not manufacture a wait interval with an unproved start
          if (duration !== undefined) {
            fact('humanResponseMs', duration);
            fact('waitingMs', duration, identity, { startedAt: Math.max(0, Math.round(event.at - duration)) });
          }
        }
        forget(questionKey);
        break;
      }
      case 'question-dismissed':
      case 'question-cancelled':
      case 'question-unanswered':
      case 'question-closed':
        // unknown closure retires pending without asserting a terminal outcome
        if (event.type === 'question-closed') unavailable('question');
        else fact(event.type === 'question-dismissed' ? 'dismissedQuestions' : event.type === 'question-cancelled' ? 'cancelledQuestions' : 'unansweredQuestions');
        forget(questionKey);
        break;
      case 'tool-started':
        // count one call even if both start and completion arrive
        if (first(toolCall)) {
          fact('tools', 1, toolCall);
          remember(toolKey, 'tool');
        }
        break;
      case 'tool-ended': {
        // an exact terminal item alone still proves invocation
        if (first(toolCall)) fact('tools', 1, toolCall);
        fact('toolCompletions');
        const reported = event.durationMs;
        const duration = reported !== undefined && Number.isFinite(reported) && reported >= 0 && reported <= joinMs ? reported : elapsed(pair(toolKey), 'tool');
        // exact provider timing can stand independently of a local pair
        if (duration !== undefined) fact('toolMs', duration);
        // an unknown completion status cannot qualify failures as zero
        if (event.failed !== undefined) fact('failedTools', event.failed ? 1 : 0);
        forget(toolKey);
        break;
      }
      case 'conversation-started':
        // do not assign a Conversation count without a native identity
        if (conversation !== undefined) fact('conversationsStarted');
        break;
      case 'turn-gap':
        forget(turnKey);
        forget(deliveryKey);
        unavailable('turn');
        unavailable('delivery');
        break;
    }
    return { facts, correlations, receipts };
  }

  // stop admission before the journal drains its already admitted work
  async close(): Promise<void> { this.stopped = true; await this.journal.close(); }
}
