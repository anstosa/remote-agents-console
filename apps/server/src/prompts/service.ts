import { analyticsStamp, reportAnalytics, type AnalyticsActor, type AnalyticsPromptTerminal, type AnalyticsSourceObserver } from '../analytics/sources.js';
import type { AgentUpdateManagedGate } from '../agent-updates/managed-gate.js';
import { createHash, randomBytes } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { DiscoveryService } from '../discovery/service.js';
import { TmuxAdapter } from '../tmux/adapter.js';
import { adapterFor } from '../adapters/registry.js';
import type { AgentKind } from '../adapters/types.js';
import type { PromptCalendarLifecycle, StructuredCalendarLifecycleEvent, StructuredCalendarQuestionEvent, StructuredCalendarStartEvent, StructuredCalendarTerminalEvent, StructuredCalendarUnavailableEvent } from '../google-calendar/lifecycle.js';
import type { IntegrationPolicyService } from '../integrations/policy/service.js';
import type { Agent } from '../domain/models.js';
import type { PromptHistoryService } from '../prompt-history/service.js';
import { agentAttentionState, type AgentAttentionState } from '../notifications.js';
import { isAnalyticsPrompt, promptScope, QueuedPromptService, senderOf, type PromptSender, type QueuedPrompt, type QueuedPromptOrigin, type QueuedPromptSummary, type QueueHandover, type RestartHandover, type RestartTmuxReceipt, type StablePromptIdentity } from './queue.js';
import { PromptOperationLedger, sameOperationReceipt, type AgentActivitySnapshot, type PromptOperationIdentity, type PromptOperationReceiptIdentity, type PromptOperationRecord } from './operations.js';
import { validPrompt, type PromptAttachment } from './validation.js';
import { updateAdvisorPendingLabel } from '../update-advisor.js';
import { isFullGitSha } from '../git/revision.js';
import { restartTerminalAgentId } from '../launch/terminal-policy.js';
import { answerCaptureGraceMs, reportsOwnState, TmuxTransport, type AdapterView, type Delivery, type DeliveryOptions, type FailedDraft, type RecoveredAnswer, type RestartPaneTarget, type SendIntent, type TmuxTurnEvent, type TurnMark, type TurnWatch } from '../transports/tmux.js';
import { structuredTurnMarkPrefix } from '../transports/structured-agents.js';
import type { NativePromptOutcome, PromptHistoryEntry } from '../prompt-history/service.js';
import { launchOwnerCurrent, type AgentTransport, type Gate, type InterruptOutcome, type LaunchOwnership, type QuestionAnswer, type TurnEvent } from '../transports/transport.js';
export { maxPromptAttachmentBytes, promptAttachmentBytes, validPromptAttachments, type PromptAttachment } from './validation.js';
export { promptScope } from './queue.js';
export type { RestartHandover, RestartTmuxReceipt } from './queue.js';
import type { AttachmentStagingWorkspace } from './attachments.js';
import type { MaintenanceGate, MaintenanceGateLease } from '../maintenance/gate.js';
import type { CodexConductorBrowserPromptOrigin, CodexConductorQueuedPromptProof } from '../transports/codex-conductor-prompt-provenance.js';
export type { AttachmentStagingWorkspace } from './attachments.js';
export type { AgentActivitySnapshot, PromptOperationIdentity, PromptOperationRecord } from './operations.js';

// where a halted queue's prompts are drained: each queued prompt is handed to this sink, in order,
// and removed only when the sink reports it durable. The console wires it to the notes store; a
// false return leaves the prompt queued and the queue halted (see saveQueued).
export type UndeliveredDrain = (scope: string, prompt: QueuedPrompt) => Promise<boolean>;

// a pane missing from a few discovery ticks (a socket that briefly fails to list) is not a departed Agent
const departedAgentGraceMs = 30_000;
// the sweep reads both stores, history from disk; it need not run every dashboard tick
const departedSweepMs = 10_000;
// a reported-state prompt must report `working` within this window or the dispatch is failed
const reportedWorkingGraceMs = 5_000;
const trackedRequestTerminalTtlMs = 60 * 60 * 1_000;
const maxTrackedTerminalRequests = 1_000;
const maxPendingTerminalOperations = 4_096;
type PromptCompletion = 'completed' | 'failed' | 'pending';
type OwnedTurn = Exclude<TurnEvent, { type: 'started' | 'exited' }>;
export type PromptRequestStatus = { id: string; agentId: string; state: 'queued' | 'running' | 'complete' | 'failed' | 'interrupted'; submitted: boolean; error?: string };
type PendingTerminalOperation = PromptOperationReceiptIdentity & { outcome: PromptOutcome };
type StoredPromptRequest = PromptRequestStatus & { terminalAt?: number; promptFingerprint: string; exactTerminal?: true; terminalOperation?: Omit<PendingTerminalOperation, 'outcome'> };
/**
 * What the queue policy asks of an Agent's Transport: deliver a prompt and report its Turn, plus
 * the tmux steps around them (reset gates, marks for adopted work, restart answer recovery, a
 * failed draft to clear), which a structured Transport answers trivially. A delivery is `busy`
 * when the Agent was already working: the prompt stays queued for the next settle.
 */
export interface TurnTransport extends Pick<AgentTransport, 'answer' | 'interrupt' | 'close' | 'latestAnswer' | 'recentLines' | 'previewOutput' | 'previewAnswer'> {
  target(agentId: string): Promise<{ agent: Agent } | undefined>;
  gate(agentId: string, step?: 'retry' | 'settle'): Promise<Gate>;
  held(agentId: string): boolean;
  mark(agent: Pick<Agent, 'id' | 'kind'>): Promise<TurnMark>;
  deliver(agentId: string, prompt: string, attachments: PromptAttachment[], options: TurnDeliveryOptions, rendering: (prompt: string) => void): Promise<TurnDelivery>;
  observe(agent: Pick<Agent, 'id' | 'kind' | 'attention'>, turn: TurnWatch): Promise<TmuxTurnEvent | undefined>;
  externalReset(agentId: string, current: () => boolean): Promise<boolean>;
  recoverAnswer(agentId: string, entries: readonly PromptHistoryEntry[], sawWorking: boolean): Promise<RecoveredAnswer>;
  clearDraft(draft: FailedDraft): Promise<boolean>;
  /** Redirect the working Agent at once, where its Transport can steer. */
  steer?(agentId: string, prompt: string, mayDispatch?: () => boolean): Promise<'sent' | 'unsupported' | 'refused'>;
}
type TurnDelivery = Exclude<Delivery, { status: 'submitted' }> | { status: 'busy' }
  | Extract<Delivery, { status: 'submitted' }> & { selectionStamp?: string };
// how a prompt is delivered (`waited`: it waited in the queue behind earlier work)
type TurnDeliveryOptions = Omit<DeliveryOptions, 'discovered'> & { discovered?: { agent: Agent }; waited?: true; sender?: PromptSender; identity?: StablePromptIdentity;
  operatorAction?: QueuedPrompt['operatorAction']; maintenanceDispatch?: MaintenanceGateLease; operatorPrompt?: CodexConductorQueuedPromptProof; analyticsActor?: AnalyticsActor;
  reserveGuardedHistory?(sentText: string): Promise<boolean>; releaseUnsentGuardedHistory?(): Promise<boolean> };
// exact source identity for an idle structured replacement, independent of operator reconnect
export type StructuredRestartTarget = { recoveryProcessKey: string; conversationId?: string; lifecycle: 'live' | 'failed' | 'exited' };
type PromptCloseOptions = { recoveryProcessKey?: string; replacement?: StructuredRestartTarget; restartHandover?: RestartHandover };
/** The structured Agents' Transport, which says which Agents are its own. */
export type StructuredTurnTransport = TurnTransport & {
  owns(agentId: string): Promise<boolean>;
  closeScheduledRun(agentId: string): Promise<boolean>;
  // close only the structured process generation retained by the launch
  closeLaunched?(agentId: string, expectedGeneration: number, scheduled: boolean): Promise<boolean>;
  // reconcile a retained idle holder only while its exact prompt scope remains unowned
  reconcileUnownedIdle?(agentId: string, proveEmpty: (processGeneration: number) => Promise<(() => boolean) | undefined>): Promise<boolean>;
  // retain ambiguous native ownership through queue mutations and restart
  guardedAttempt?(agentId: string, promptId?: string): Promise<boolean>;
  // exclude native send admission through a replacement's activity write and effect
  reserveOwnerReplacement?(agentId: string): Promise<(() => void) | undefined>;
  // retire native ownership only after the exact queue row was durably consumed
  acknowledgeConsumed?(agentId: string, promptId: string): Promise<boolean>;
  // recover one exact adopted send without repeating native input
  acceptedGuardedPrompt?(agentId: string): Promise<{ promptId: string; text: string } | undefined>;
  // retry application cleanup only for a durable provider proof of no input
  restoreUnsentGuardedPrompt?(agentId: string, restore: (promptId: string) => Promise<boolean>): Promise<boolean>;
  // observe terminal evidence tied to this exact managed prompt
  ownedTerminal?(agentId: string, promptId: string): Promise<OwnedTurn | undefined>;
  // pin ordinary structured delivery to its original process across verified reconnects
  originalDeliveryOwner?(agentId: string): Promise<string | undefined>;
  // read the current durable selection independently of the controller session
  deliverySelectionStamp?(agentId: string): Promise<string | undefined>;
  attestTerminalOwner?(agentId: string, owner: string, type: 'exited' | 'closed'): Promise<boolean>;
  // find and retire one owner-terminal receipt independently of queue consumption
  pendingOwnedTerminal?(agentId: string): Promise<string | undefined>;
  acknowledgeOwnedTerminal?(agentId: string, promptId: string): Promise<boolean>;
  // operator shutdown must retain its disconnected-holder precondition
  closeOperator?(agentId: string, recoveryProcessKey?: string): Promise<boolean>;
  // replacement settlement binds an ordinary failed or exited record, not reconnect shutdown
  closeReplacement?(agentId: string, expected: StructuredRestartTarget): Promise<boolean>;
};
type PromptRecoveryStores = { operations: PromptOperationLedger; calendar?: PromptCalendarLifecycle; policy: Pick<IntegrationPolicyService, 'proveNoLifecycleClaim'>; verifyRestartDestination?: (receipt: RestartTmuxReceipt) => Promise<boolean> };
type PromptSettlement = boolean | 'scheduled-run';
type PromptHistoryOwner = Pick<PromptHistoryEntry, 'id' | 'promptId' | 'structuredOwner' | 'selectionStamp'>;
type PromptPhase = TurnMark & { state: 'awaiting-start' | 'working' | 'awaiting-answer' | 'halted'; changedAt: number; requestId?: string; historyEntryId?: string; historyPrompt?: string; adoptedHistory?: PromptHistoryOwner; failedDraft?: FailedDraft; sender?: PromptSender; operationKey?: string; davoRequestId?: string; exactTerminal?: true; structuredOwner?: string; terminalOperation?: PromptOperationReceiptIdentity; launchOwnership?: LaunchOwnership };
type SubmitRequestResult = { accepted: boolean; requestId?: string; promptId?: string; handled?: true; failure?: 'target-missing' | 'queue-rejected' | 'queue-conflict' | 'invalid' };
/**
 * How a queued prompt's Turn, or the prompt itself, ended: its Turn completed, failed, was
 * interrupted, or its Agent's process exited under it; it never went out (it became a Note, or was
 * removed), was `withdrawn` by its own sender, or its Agent is `gone`.
 */
export type PromptOutcome = 'completed' | 'failed' | 'interrupted' | 'exited' | 'not-delivered' | 'withdrawn' | 'gone';
/**
 * What the console's dispatch bookkeeping hears from the queue policy (the Conductor's, ADR 0018),
 * keyed by queued prompt id: a prompt another Agent sent was queued (before it can go out), went out
 * as a Turn (with its history entry), and how it ended. `admits` may hold a queued prompt back for
 * now; the next one that it admits goes out instead.
 */
export interface PromptDispatchHooks {
  admits(agentId: string, prompt: QueuedPrompt): boolean;
  confirmQueuedDelivery?(agentId: string, prompt: QueuedPrompt, guarded: () => Promise<boolean>): Promise<boolean>;
  // retain incoming dispatch ownership during idle recovery
  proveNoIncomingDispatch?(agentId: string, unattempted?: readonly Pick<QueuedPrompt, 'id' | 'from'>[]): Promise<(() => boolean) | undefined>;
  historyRecovery?(agentId: string, entry: Pick<PromptHistoryEntry, 'id' | 'promptId'>): Promise<'ordinary' | 'exact' | 'foreign'>;
  queued(agentId: string, promptId: string, sender: PromptSender, beforePublication?: true): Promise<void>;
  delivered(agentId: string, promptId: string, sender: PromptSender, entryId: string | undefined, requireOutcome?: true): Promise<void>;
  ended(promptId: string, outcome: PromptOutcome, answer?: string, exactOwner?: string): void;
  /** An Agent restarted as another, whose queue it carries on. */
  handedOver(fromAgentId: string, toAgentId: string, promptIds?: readonly string[]): Promise<void>;
  handoverDispatchIds?(fromAgentId: string): Promise<readonly string[]>;
}

export type PromptLifecycleEvent = {
  agentId: string;
  promptId: string;
  sender: PromptSender;
  operationKey?: string;
  davoRequestId?: string;
};

type PromptOperationEndedEvent = PromptLifecycleEvent & { operationKey: string; davoRequestId: string; operationExpiresAt: string; outcome: PromptOutcome; answer?: string };

export interface PromptLifecycleObserver {
  queued?(event: PromptLifecycleEvent): void | Promise<void>;
  delivered?(event: PromptLifecycleEvent & { historyEntryId?: string }): void | Promise<void>;
  ended?(event: Omit<PromptLifecycleEvent, 'agentId' | 'sender'> & { agentId?: string; sender?: PromptSender; outcome: PromptOutcome; answer?: string; operationExpiresAt?: string }): void | Promise<void>;
  handedOver?(event: { fromAgentId: string; toAgentId: string }): void | Promise<void>;
}

export type PromptPublicationInput = PromptOperationIdentity & {
  text: string;
  attachments?: PromptAttachment[];
};

export type PromptPublicationResult =
  | { kind: 'published'; operation: PromptOperationRecord; replayed: boolean }
  | { kind: 'conflict' | 'capacity' | 'expired' | 'invalid' | 'unavailable' }
  | { kind: 'unknown'; operation: PromptOperationRecord }
  | { kind: 'rejected'; reason: 'activity_changed' | 'activity_pending' | 'lease_rejected' | 'target_missing' | 'queue_rejected' };
// the outcome a tracked request's settling means for its prompt
const outcomeOf = (state: 'complete' | 'failed' | 'interrupted', error: string | undefined): PromptOutcome => {
  if (state === 'complete') return 'completed';
  switch (error) {
    case 'agent_exited': return 'exited';
    case 'queue_removed': case 'queue_saved': case 'prompt_not_delivered': return 'not-delivered';
    case 'queue_withdrawn': return 'withdrawn';
    case 'agent_departed': case 'agent_closed': return 'gone';
    default: return state === 'interrupted' ? 'interrupted' : 'failed';
  }
};

// derive one content-free stable native observation key
const turnObservationKey = (attention: AgentAttentionState, mark: TurnMark): string => JSON.stringify({ attention: attention === 'finished' ? 'idle' : 'active', baselineCompletion: mark.baselineCompletion ?? null, rolloutBaseline: mark.rolloutBaseline ?? null });
// identify a native event gap without parsing any transcript content
const uncertainStructuredMark = (mark: TurnMark): boolean => mark.baselineCompletion?.startsWith(structuredTurnMarkPrefix) === true && mark.baselineCompletion.includes('"uncertain":true');

/**
 * The queue policy: what to dispatch and when, the cancel policy, and a halted or departed
 * Agent's queue becoming Notes. It owns the console's state for each Agent (queued prompts,
 * history, tracked requests, input reservations) and leaves delivery to the Agent's Transport.
 */
export class PromptService {
  // the Transport every Agent is driven over; tmux is the only one so far (ADR 0015)
  readonly transport: TmuxTransport;
  private readonly phases = new Map<string, PromptPhase>();
  private readonly trackedRequests = new Map<string, StoredPromptRequest>();
  private readonly dispatching = new Set<string>();
  private readonly replacingOwners = new Set<string>();
  private readonly handingOver = new Set<string>();
  private readonly handoverVersions = new Map<string, symbol>();
  private readonly queueAdmissions = new Map<string, Set<Promise<void>>>();
  private readonly restartLocks = new Set<string>();
  // scopes whose Agent is being interrupted: the Turn it ends is the cancel's to settle
  private readonly cancelling = new Set<string>();
  private readonly ownedTurnMutations = new Set<string>();
  private readonly lockedAgentIds = new Set<string>();
  private readonly activeMutations = new Map<string, number>();
  private readonly mutationVersions = new Map<string, number>();
  private readonly departedSince = new Map<string, number>();
  // restart recovery: work seen since the console started, scopes whose lost answers are
  // recovered, and when an unfinished recovery began
  private readonly observedWorking = new Set<string>();
  private readonly reconciled = new Set<string>();
  private readonly reconciliationPendingSince = new Map<string, number>();
  private sweptAt = -Infinity;
  private lifecycleMutationVersion = 0;
  private dispatchHooks?: PromptDispatchHooks;
  private operations?: PromptOperationLedger;
  private readonly lifecycleObservers = new Set<PromptLifecycleObserver>();
  private readonly activitySerializers = new Map<string, Promise<void>>();
  private readonly notifiedTerminalOperations = new Set<string>();
  private readonly pendingTerminalOperations = new Map<string, PendingTerminalOperation>();
  private readonly pendingHistoryReleases = new Map<string, { entryId: string; promptId: string }>();
  private readonly externalActivityEffects = new AsyncLocalStorage<ReadonlySet<string>>();
  private readonly maintenanceTransportScope = new AsyncLocalStorage<{ agentId: string; active: boolean }>();
  private readonly davoOwnedTurns = new Map<string, { operationKey: string; promptId: string }>();
  // who sent the latest prompt each Agent's Turn started from, when not the operator
  private readonly senders = new Map<string, PromptSender>();
  // recovered text can suppress a push without granting ownership of a turn
  private readonly recoveredQuiet = new Map<string, { sender: PromptSender; current: () => boolean }>();
  private analyticsObserver?: AnalyticsSourceObserver;
  private analyticsWorktree?: (placeId: string) => string | undefined;

  // attach optional observation without taking part in prompt admission
  useAnalyticsSource(observer: AnalyticsSourceObserver, worktree: (placeId: string) => string | undefined): void {
    this.analyticsObserver = observer;
    this.analyticsWorktree = worktree;
  }

  // project only the current destination and trusted source
  private observeAnalyticsPrompt(type: 'prompt-accepted' | 'prompt-delivered', agent: Agent, requestId: string, actor: AnalyticsActor, queued?: true): void {
    // build metadata only while a collector is attached
    if (this.analyticsObserver === undefined) return;
    try {
      const worktreeId = agent.worktreeId ?? (agent.placeId === undefined ? undefined : this.analyticsWorktree?.(agent.placeId));
      reportAnalytics(this.analyticsObserver, {
        type, ...analyticsStamp(), agentId: agent.id, kind: agent.kind, transport: agent.transport, requestId, actor,
        ...(queued === undefined ? {} : { queued }),
        ...(worktreeId === undefined ? {} : { worktreeId }),
        ...(agent.conversationId === undefined ? {} : { conversationId: agent.conversationId })
      });
    } catch { /* metrics never veto queue receipts */ }
  }

  // observe only a committed terminal removal of an ordinary queued prompt
  private observeAnalyticsTerminal(type: AnalyticsPromptTerminal['type'], scope: string, prompt: QueuedPrompt): void {
    const prefix = promptScope('');
    // legacy worktree queues do not identify any exact agent
    if (this.analyticsObserver === undefined || !scope.startsWith(prefix) || !isAnalyticsPrompt(prompt.text, prompt.attachments ?? [], prompt.operatorAction)) return;
    reportAnalytics(this.analyticsObserver, { ...analyticsStamp(), type, requestId: prompt.id, agentId: scope.slice(prefix.length) });
  }

  // bind queue delivery and optional shared host staging
  // the Transport is built from the delivery arguments unless one is given, whose input
  // reservations must then be this service's
  constructor(discovery: DiscoveryService, tmux: TmuxAdapter, private readonly history?: PromptHistoryService, private readonly queued?: QueuedPromptService, private readonly drainUndelivered?: UndeliveredDrain, private readonly resolveAdapter: (kind: AgentKind) => AdapterView | undefined = adapterFor, teardownFor: (kind: AgentKind) => string | undefined = () => undefined, attachmentStaging?: AttachmentStagingWorkspace, private readonly calendar?: PromptCalendarLifecycle, transport?: TmuxTransport, private readonly structured?: StructuredTurnTransport, private readonly maintenance?: MaintenanceGate, private readonly recovery?: PromptRecoveryStores) {
    const hooks = { begin: (agentId: string) => this.beginAgentMutation(agentId), version: (agentId: string) => this.mutationVersion(agentId), busy: (agentId: string) => this.mutating(agentId), restored: (scope: string, deliveredPromptId?: string) => this.resetRestored(scope, deliveredPromptId) };
    this.transport = transport ?? new TmuxTransport(discovery, tmux, hooks, queued?.resets, resolveAdapter, teardownFor, attachmentStaging);
  }

  // keep receipt-bearing owner work fenced until the actual async effect completes
  private async withMaintenanceLease<T>(refused: () => T, effect: () => Promise<T>, settlement: PromptSettlement = false): Promise<T> {
    // the scheduler already owns the one lease covering Close and note persistence
    if (settlement === 'scheduled-run') return this.maintenance?.hasSettlement() === true ? await effect() : refused();
    // legacy construction stays unchanged until the complete installation fence is wired
    if (this.maintenance === undefined) return await effect();
    // nested owner calls share only their active pre-admitted operation
    if (!settlement) {
      const result = await this.maintenance.withAdmission(effect);
      return result.ok ? result.value : refused();
    }
    const lease = this.maintenance.enterSettlement();
    // a refusal cannot enqueue, mutate or fall back to another transport
    if (!lease.ok) return refused();
    try { return await effect(); } finally { lease.release(); }
  }

  // only an already leased send or exact question can enter its own transport during drain
  private async withLeasedTransport<T>(agentId: string, effect: () => Promise<T>): Promise<T> {
    if (this.maintenance === undefined) return await effect();
    const scope = { agentId, active: true };
    // detached async work cannot inherit a released transport reservation
    try { return await this.maintenanceTransportScope.run(scope, effect); }
    finally { scope.active = false; }
  }

  // report content-free prompt ownership for a future closed-epoch verification
  async maintenanceSnapshot(liveAgentIds: readonly string[]) {
    // missing durable queue storage is not proof of an empty queue
    if (this.queued === undefined) return undefined;
    const [inventory, resets] = await Promise.all([
      this.queued.maintenanceInventory(),
      this.queued.resets.maintenanceScopes()
    ]).catch(() => [undefined, undefined] as const);
    // corrupt queue or reset evidence cannot be treated as settled
    if (inventory === undefined || resets === undefined) return undefined;
    const { entries, digest } = inventory;
    const liveScopes = new Set(liveAgentIds.map(promptScope));
    const active = [...new Set([...resets, ...this.phases.keys(), ...this.dispatching, ...this.restartLocks, ...this.cancelling, ...[...this.activeMutations.keys()].map(promptScope), ...[...this.ownedTurnMutations].map(promptScope), ...[...this.activitySerializers.keys()].map(promptScope)])].sort();
    return {
      liveQueue: entries.filter(entry => liveScopes.has(entry.scope)),
      nonLiveQueue: entries.filter(entry => !liveScopes.has(entry.scope)),
      activeScopes: active,
      queueDigest: digest,
      mutationGeneration: this.lifecycleMutationVersion
    };
  }

  /** Report queued prompts' dispatches and ends to `hooks`, which may also hold some back. */
  useDispatches(hooks: PromptDispatchHooks): void { this.dispatchHooks = hooks; }

  // attach explicit durable operation storage without changing legacy construction
  useOperations(operations: PromptOperationLedger): void { this.operations = operations; }

  // add one independent lifecycle observer beside dispatch policy
  observePromptLifecycle(observer: PromptLifecycleObserver): () => void {
    this.lifecycleObservers.add(observer);
    // remove only this exact observer
    return () => { this.lifecycleObservers.delete(observer); };
  }

  // begin tracking one explicitly eligible Davo target
  async watchActivity(agentId: string, expiresAt: string): Promise<AgentActivitySnapshot | undefined> {
    return await this.serializeActivity(agentId, async () => {
      const operations = this.operations;
      if (operations === undefined) return undefined;
      const transport = await this.transportFor(agentId);
      const target = await transport.target(agentId);
      // require a real native baseline before tracking this target
      if (target === undefined) return undefined;
      const mark = await transport.mark(target.agent);
      const watched = await operations.watchActivity(agentId, expiresAt, { key: turnObservationKey(agentAttentionState(target.agent), mark), pending: agentAttentionState(target.agent) !== 'finished' });
      return watched;
    });
  }

  // read one tracked target frontier without creating ordinary-agent state
  async activitySnapshot(agentId: string): Promise<AgentActivitySnapshot | undefined> {
    return await this.operations?.activitySnapshot(agentId);
  }

  // report only an exactly verified current Davo turn
  davoOwned(agentId: string): boolean { return this.davoOwnedTurns.has(agentId); }

  // clear one exact Davo notification owner on intervening activity
  private clearDavoOwnership(agentId: string): void {
    this.davoOwnedTurns.delete(agentId);
    // clear only the sender marker this ownership supplied
    if (this.senders.get(agentId)?.label === 'davo') this.senders.delete(agentId);
  }

  // persist an external mutation before running its byte-preserving effect
  async withExternalActivity<T>(agentId: string, effect: () => T | Promise<T>, accepted?: (result: T) => boolean, settlement = false, replacement?: { refused: T }): Promise<T> {
    return await this.withMaintenanceLease(() => { throw new Error('maintenance_in_progress'); }, async () => {
      // recover durable tracking before any external effect
      if (await this.operations?.activitySnapshot(agentId) === undefined) return await effect();
      // nested effects reuse only their actual asynchronous caller's stamp
      if (this.externalActivityEffects.getStore()?.has(agentId)) return await effect();
      return await this.serializeActivity(agentId, async () => {
        const owner = new Set([...(this.externalActivityEffects.getStore() ?? []), agentId]);
        const release = replacement === undefined ? undefined : await this.reserveOwnerReplacement(agentId);
        // a competing send cannot spend the replacement's activity epoch
        if (replacement !== undefined && release === undefined) return replacement.refused;
        try {
          // a guarded resume can reconcile ownership without stamping new activity
          if (replacement === undefined && await this.guardedAttempt(agentId)) return await this.externalActivityEffects.run(owner, effect);
          await this.operations?.beginExternalActivity(agentId);
          return await this.externalActivityEffects.run(owner, async () => {
            const result = await effect();
            // clear only a caller-proven successful non-turn mutation
            if (accepted?.(result) === true) {
              if (replacement !== undefined) this.recoveredQuiet.delete(agentId);
              this.clearDavoOwnership(agentId);
              await this.operations?.confirmExternalActivity(agentId);
            } else if (result === true) {
              // exact pane delivery is an intervening manual input
              this.clearDavoOwnership(agentId);
            }
            return result;
          });
        } finally { release?.(); }
      });
    }, settlement);
  }

  // advance only an uncorrelated observed turn
  async observeExternalTurn(agentId: string, observationKey: string, correlatedPromptId?: string, turnStarted = false): Promise<AgentActivitySnapshot | undefined> {
    // consult persisted eligibility before native observation
    if (await this.operations?.activitySnapshot(agentId) === undefined) return undefined;
    return await this.serializeActivity(agentId, async () => {
      const operations = this.operations;
      // ignore the exact PromptService-owned Davo turn
      if (operations !== undefined && correlatedPromptId !== undefined) {
        const correlated = await this.findOperationByPrompt(correlatedPromptId);
        if (correlated?.agentId === agentId && correlated.state === 'published') {
          await operations.setObservationBaseline(agentId, observationKey, turnStarted);
          return await operations.confirmExternalActivity(agentId);
        }
      }
      const before = await operations?.activitySnapshot(agentId);
      const after = await operations?.observeExternalTurn(agentId, observationKey, turnStarted);
      // changed uncorrelated evidence ends prior ownership
      if (before !== undefined && after !== undefined && (after.epoch !== before.epoch || after.pending !== before.pending)) this.clearDavoOwnership(agentId);
      return after;
    });
  }

  // recover one exact operation without presentation-history inference
  async lookupOperation(operationKey: string): Promise<PromptOperationRecord | undefined> {
    this.prunePendingTerminalOperations();
    const operation = await this.operations?.lookup(operationKey);
    // wait for an in-process publication before declaring recovery ambiguity
    if (operation === undefined) return undefined;
    return await this.serializeActivity(operation.agentId, async () => {
      const current = await this.operations?.lookup(operationKey);
      if (current === undefined) return undefined;
      const reconciled = await this.reconcileOperation(current);
      return await this.reconcileTerminalOperation(reconciled);
    });
  }

  // publish one exact idempotent prompt under the target activity serializer
  async publishOperation(input: PromptPublicationInput, leaseGuard: () => boolean | Promise<boolean>): Promise<PromptPublicationResult> {
    return await this.withMaintenanceLease(() => ({ kind: 'unavailable' } as PromptPublicationResult), async () => {
      return await this.serializeActivity(input.agentId, async () => {
        const operations = this.operations;
        // require every durable publication dependency
        if (operations === undefined || this.queued === undefined || this.history === undefined) return { kind: 'unavailable' };
        const prepared = await operations.prepare(input);
        // return immutable identity failures without side effects
        if (prepared.kind === 'conflict' || prepared.kind === 'capacity' || prepared.kind === 'expired' || prepared.kind === 'invalid') return { kind: prepared.kind };
        let operation = prepared.operation;
        // reconcile every replay before considering another enqueue
        if (operation.state !== 'prepared') {
          operation = await this.reconcileOperation(operation);
          if (operation.state === 'published') return { kind: 'published', operation, replayed: true };
          return { kind: 'unknown', operation };
        }
        const activity = await operations.activitySnapshot(input.agentId);
        // require the exact nonpending target frontier
        if (activity?.pending) return { kind: 'rejected', reason: 'activity_pending' };
        if (activity === undefined || activity.epoch !== input.expectedActivityEpoch) return { kind: 'rejected', reason: 'activity_changed' };
        const publishing = await operations.transition(input.operationKey, ['prepared'], 'publishing');
        // fail closed on concurrent ledger mutation
        if (publishing === undefined) return { kind: 'unknown', operation: (await operations.lookup(input.operationKey)) ?? operation };
        const claimed = await operations.beginPublicationActivity(input.agentId, input.operationKey, input.expectedActivityEpoch);
        // restore prepared when no enqueue could begin
        if (claimed === undefined) {
          await operations.transition(input.operationKey, ['publishing'], 'prepared');
          const current = await operations.activitySnapshot(input.agentId);
          return { kind: 'rejected', reason: current?.pending ? 'activity_pending' : 'activity_changed' };
        }
        let guardAccepted: boolean;
        try { guardAccepted = await leaseGuard(); }
        catch { guardAccepted = false; }
        // re-open a proven no-effect attempt after authority rejection
        if (!guardAccepted) {
          await operations.transition(input.operationKey, ['publishing'], 'prepared');
          await operations.abandonPublicationActivity(input.agentId, input.operationKey, input.expectedActivityEpoch);
          return { kind: 'rejected', reason: 'lease_rejected' };
        }
        const identity: StablePromptIdentity = { id: publishing.promptId, operationKey: publishing.operationKey, davoRequestId: publishing.davoRequestId, operationExpiresAt: publishing.expiresAt };
        let submitted: Awaited<ReturnType<PromptService['submitRequest']>>;
        try {
          submitted = await this.submitRequest(input.agentId, input.text, input.attachments ?? [], undefined, true, { label: 'davo' }, identity, input);
        } catch {
          const unknown = await operations.transition(input.operationKey, ['publishing'], 'unknown', claimed.epoch) ?? publishing;
          return { kind: 'unknown', operation: unknown };
        }
        // keep conflicting durable evidence non-replayable
        if (!submitted.accepted) {
          if (submitted.failure === 'queue-conflict') {
            const unknown = await operations.transition(input.operationKey, ['publishing'], 'unknown', claimed.epoch) ?? publishing;
            return { kind: 'unknown', operation: unknown };
          }
          // roll back only a proven no-enqueue result
          await operations.transition(input.operationKey, ['publishing'], 'prepared');
          await operations.abandonPublicationActivity(input.agentId, input.operationKey, input.expectedActivityEpoch);
          return { kind: 'rejected', reason: submitted.failure === 'target-missing' ? 'target_missing' : 'queue_rejected' };
        }
        const published = await operations.transition(input.operationKey, ['publishing'], 'published', claimed.epoch);
        // preserve ambiguity when the final durable commit is unavailable
        if (published === undefined) {
          const unknown = await operations.transition(input.operationKey, ['publishing'], 'unknown', claimed.epoch) ?? await operations.lookup(input.operationKey) ?? publishing;
          return { kind: 'unknown', operation: unknown };
        }
        await operations.confirmPublicationActivity(input.agentId, input.operationKey);
        this.davoOwnedTurns.set(input.agentId, { operationKey: input.operationKey, promptId: input.promptId });
        return { kind: 'published', operation: published, replayed: prepared.kind === 'existing' };
      });
    });
  }

  // reconcile publishing ambiguity from exact durable queue or full history evidence
  private async reconcileOperation(operation: PromptOperationRecord): Promise<PromptOperationRecord> {
    const operations = this.operations;
    // preserve an authoritative terminal publication
    if (operations === undefined || operation.state === 'published' || operation.state === 'prepared') {
      if (operation.state === 'published') await operations?.confirmPublicationActivity(operation.agentId, operation.operationKey);
      return operation;
    }
    const scope = promptScope(operation.agentId);
    const queued = await this.queued?.findExact(scope, operation.operationKey, operation.promptId);
    const queueMatches = queued !== undefined && (queued.operationExpiresAt === undefined || queued.operationExpiresAt === operation.expiresAt);
    const history = queueMatches ? undefined : await this.operationHistory(operation);
    // exact durable evidence proves the original publication only
    if (queueMatches || history !== undefined) {
      const published = await operations.transition(operation.operationKey, ['publishing', 'unknown'], 'published', operation.publicationActivityEpoch);
      if (published !== undefined) {
        await operations.confirmPublicationActivity(operation.agentId, operation.operationKey);
        return published;
      }
    }
    // recovered in-flight state is non-replayable unknown
    if (operation.state === 'publishing') return await operations.transition(operation.operationKey, ['publishing'], 'unknown', operation.publicationActivityEpoch) ?? operation;
    return operation;
  }

  // find one active operation by stable prompt identity
  private async findOperationByPrompt(promptId: string): Promise<PromptOperationRecord | undefined> {
    const operation = await this.operations?.lookupByPrompt(promptId);
    return operation === undefined ? undefined : await this.reconcileOperation(operation);
  }

  // serialize all activity-sensitive effects for one target
  private async serializeActivity<T>(agentId: string, effect: () => T | Promise<T>): Promise<T> {
    const previous = this.activitySerializers.get(agentId) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(effect);
    const settled = operation.then(() => undefined, () => undefined);
    this.activitySerializers.set(agentId, settled);
    try { return await operation; }
    finally {
      // delete only the latest target serializer
      if (this.activitySerializers.get(agentId) === settled) this.activitySerializers.delete(agentId);
    }
  }

  // stamp and serialize one ordinary prompt source against Davo continuation
  private async runPromptSource<T>(agentId: string, effect: () => T | Promise<T>, accepted: (result: T) => boolean, refused: T, preserveDavo = false, settlement: PromptSettlement = false, replacesOwner = false, transfer = false): Promise<T> {
    return await this.withMaintenanceLease(() => refused, async () => {
      // an outer lifecycle serializer already owns this exact asynchronous effect
      if (this.externalActivityEffects.getStore()?.has(agentId)) return await effect();
      // leave untracked agents outside durable activity state
      if (await this.operations?.activitySnapshot(agentId) === undefined) return await effect();
      const release = replacesOwner ? await this.reserveOwnerReplacement(agentId, transfer) : undefined;
      // leave the existing frontier unchanged when native ownership is still held
      if (replacesOwner && release === undefined) return refused;
      try {
        const stamp = await this.serializeActivity(agentId, async () => await this.operations?.beginExternalActivity(agentId));
        const result = await effect();
        // retain failed or ambiguous attempts as pending divergence
        if (stamp !== undefined && accepted(result)) {
          // clear only an actually accepted unrelated source
          if (!preserveDavo) this.clearDavoOwnership(agentId);
          await this.serializeActivity(agentId, async () => { await this.operations?.confirmExternalActivity(agentId); });
        }
        return result;
      } finally { release?.(); }
    }, settlement);
  }

  // establish one managed or preexisting native turn baseline without divergence
  private async baselineTransportObservation(transport: TurnTransport, agent: Pick<Agent, 'id' | 'attention' | 'kind'>, pending: boolean, knownMark?: TurnMark, resolveUnknown = false): Promise<void> {
    // recover persisted eligibility before observing native activity
    if (await this.operations?.activitySnapshot(agent.id) === undefined) return;
    await this.serializeActivity(agent.id, async () => {
      const mark = knownMark ?? await transport.mark(agent);
      await this.operations?.setObservationBaseline(agent.id, turnObservationKey(agentAttentionState(agent), mark), pending);
      // exact owned history resolves a recovered native event gap
      if (resolveUnknown) await this.operations?.confirmExternalActivity(agent.id);
    });
  }

  // advance one watched target only for uncorrelated native evidence
  private async observeTransportActivity(transport: TurnTransport, agent: Pick<Agent, 'id' | 'attention' | 'kind'>, turnStarted: boolean, knownMark?: TurnMark): Promise<void> {
    // recover persisted eligibility before observing native activity
    if (await this.operations?.activitySnapshot(agent.id) === undefined) return;
    await this.serializeActivity(agent.id, async () => {
      const mark = knownMark ?? await transport.mark(agent);
      const before = await this.operations?.activitySnapshot(agent.id);
      const after = await this.operations?.observeExternalTurn(agent.id, turnObservationKey(agentAttentionState(agent), mark), turnStarted, uncertainStructuredMark(mark));
      // any changed native frontier ends prior Davo ownership
      if (before !== undefined && after !== undefined && (after.epoch !== before.epoch || after.pending !== before.pending)) this.clearDavoOwnership(agent.id);
    });
  }

  // verify one restarted busy turn against operation and native frontiers
  private async recoverDavoOwnership(agent: Pick<Agent, 'id' | 'attention'>, entry: PromptHistoryEntry, mark: TurnMark): Promise<PromptOperationRecord | undefined> {
    const operations = this.operations;
    // require complete stable Davo history identity
    if (operations === undefined || entry.operationKey === undefined || entry.davoRequestId === undefined) return undefined;
    const operationKey = entry.operationKey;
    const davoRequestId = entry.davoRequestId;
    return await this.serializeActivity(agent.id, async () => {
      // retain a dropped native replay as pending ambiguity
      if (uncertainStructuredMark(mark)) {
        await operations.observeExternalTurn(agent.id, turnObservationKey(agentAttentionState(agent), mark), true, true);
        this.clearDavoOwnership(agent.id);
        return undefined;
      }
      const operation = await operations.lookup(operationKey);
      const latest = await operations.latestPublished(agent.id);
      const before = await operations.activitySnapshot(agent.id);
      // bind only the exact latest published prompt at its publication frontier
      if (operation?.state !== 'published' || operation.promptId !== entry.id || operation.davoRequestId !== davoRequestId || operation.agentId !== agent.id || latest?.promptId !== entry.id || before === undefined || before.pending || operation.publicationActivityEpoch !== before.epoch) {
        this.clearDavoOwnership(agent.id);
        return undefined;
      }
      const after = await operations.observeExternalTurn(agent.id, turnObservationKey(agentAttentionState(agent), mark), true);
      const exact = after !== undefined && after.epoch === before.epoch && after.pending === before.pending;
      // preserve sender state only for unchanged exact native evidence
      if (exact) {
        this.davoOwnedTurns.set(agent.id, { operationKey: operation.operationKey, promptId: operation.promptId });
        this.senders.set(agent.id, senderOf(entry));
      } else this.clearDavoOwnership(agent.id);
      return exact ? operation : undefined;
    });
  }

  /**
   * Whether the Turn an Agent last started is one the operator need not hear finish (ADR 0019):
   * one the console started on its behalf, or one the Conductor that spawned it dispatched. A Turn
   * the Conductor dispatched to the operator's own Agent still pushes.
   */
  quiet(agent: Pick<Agent, 'id' | 'spawnedBy'>): boolean {
    let hint = this.recoveredQuiet.get(agent.id);
    // native work may advance without an observed working state
    if (hint?.current?.() === false) {
      this.recoveredQuiet.delete(agent.id);
      hint = undefined;
    }
    const sender = this.senders.get(agent.id) ?? hint?.sender;
    return this.davoOwned(agent.id) || sender?.label !== undefined || sender?.from !== undefined && sender.from === agent.spawnedBy;
  }

  /** The queued prompt whose Turn the Agent is on now, and who sent it. */
  inFlight(agentId: string): { promptId: string; sender: PromptSender } | undefined {
    const phase = this.phases.get(promptScope(agentId));
    return phase?.requestId === undefined || phase.state === 'halted' ? undefined : { promptId: phase.requestId, sender: phase.sender ?? {} };
  }

  /** Queue a prompt from `sender` (another Agent, or the console), answering its queued prompt's id. */
  async submitFrom(agentId: string, prompt: string, sender: PromptSender, attachments: PromptAttachment[] = []): Promise<string | undefined> {
    return await this.runPromptSource(agentId, async () => (await this.submitRequest(agentId, prompt, attachments, undefined, false, sender)).promptId, promptId => promptId !== undefined, undefined);
  }

  /** The Transport an Agent is driven over: structured for the structured Agents, tmux otherwise. */
  async transportFor(agentId: string): Promise<TurnTransport> {
    const structured = this.structured;
    return structured !== undefined && await structured.owns(agentId) ? structured : this.transport;
  }

  private async target(agentId: string): Promise<{ agent: Agent } | undefined> {
    return await (await this.transportFor(agentId)).target(agentId);
  }

  // a reset boundary restored after a console restart: the reset command it delivered leaves the
  // queue, and no answer from before the reset is recovered
  async resetRestored(scope: string, deliveredPromptId?: string): Promise<void> {
    if (deliveredPromptId !== undefined) await this.queued?.remove(scope, deliveredPromptId);
    this.reconciled.add(scope);
  }

  // submit or durably queue one prompt. `resetAt` marks the prompt as the first
  // turn of a conversation just reset with the Adapter's new-conversation command
  // (a Run reusing a pane): it flows into the completion baseline so the answer is
  // read from the fresh thread's rollout, not the reset pane's stale one.
  async submit(agentId: string, prompt: string, attachments: PromptAttachment[] = [], resetAt?: number): Promise<boolean> {
    return (await this.submitWithReceipt(agentId, prompt, attachments, resetAt)).accepted;
  }

  // managed terminal input belongs to its launch and cannot be replayed by bare agent id
  async submitLaunched(agentId: string, prompt: string, attachments: PromptAttachment[], ownership: LaunchOwnership): Promise<boolean> {
    return await this.runPromptSource(agentId, async () => (await this.submitRequest(agentId, prompt, attachments, undefined, false,
      {}, undefined, undefined, undefined, undefined, undefined, ownership)).accepted, accepted => accepted, false);
  }

  // expose the durable prompt identity without changing untracked dispatch policy
  async submitWithReceipt(agentId: string, prompt: string, attachments: PromptAttachment[] = [], resetAt?: number, browserOrigin?: CodexConductorBrowserPromptOrigin, analyticsActor?: AnalyticsActor): Promise<SubmitRequestResult> {
    return await this.runPromptSource<SubmitRequestResult>(agentId, () => this.submitRequest(agentId, prompt, attachments, resetAt, false,
      {}, undefined, undefined, undefined, browserOrigin, analyticsActor), result => result.accepted, { accepted: false });
  }

  // queue only a validated native clear action without granting controls to ordinary prompt text
  async submitClear(agentId: string): Promise<boolean> {
    return (await this.submitClearWithReceipt(agentId)).accepted;
  }

  // distinguish a queued clear from one the transport already handled
  async submitClearWithReceipt(agentId: string): Promise<SubmitRequestResult> {
    return await this.runPromptSource<SubmitRequestResult>(agentId, () => this.submitRequest(agentId, '/clear', [], undefined, false, {}, undefined, undefined, 'clear'), result => result.accepted, { accepted: false });
  }

  // submit one prompt and expose its exact process-local lifecycle identity
  async submitTracked(agentId: string, prompt: string, attachments: PromptAttachment[] = [], ownership?: LaunchOwnership): Promise<{ requestId: string } | undefined> {
    return await this.runPromptSource(agentId, async () => {
      // a button that launched a terminal tracks direct delivery to that exact owner
      const result = await this.submitRequest(agentId, prompt, attachments, undefined, true,
        undefined, undefined, undefined, undefined, undefined, undefined, ownership);
      return result.accepted && result.requestId !== undefined ? { requestId: result.requestId } : undefined;
    }, result => result !== undefined, undefined);
  }

  // return one immutable request lifecycle snapshot
  requestStatus(requestId: string): PromptRequestStatus | undefined {
    this.pruneTrackedRequests();
    const request = this.trackedRequests.get(requestId);
    if (request === undefined) return undefined;
    const { terminalAt: _terminalAt, promptFingerprint: _promptFingerprint, terminalOperation: _terminalOperation, exactTerminal: _exactTerminal, ...status } = request;
    return status;
  }

  // share ordinary and tracked prompt admission without changing legacy results
  private async submitRequest(agentId: string, prompt: string, attachments: PromptAttachment[], resetAt: number | undefined, tracked: boolean, sender: PromptSender = {}, identity?: StablePromptIdentity, terminalOperation?: PromptOperationIdentity, operatorAction?: QueuedPrompt['operatorAction'],
    browserOrigin?: CodexConductorBrowserPromptOrigin, actor?: AnalyticsActor, ownership?: LaunchOwnership): Promise<SubmitRequestResult> {
    const ordinaryPrompt = isAnalyticsPrompt(prompt, attachments, operatorAction);
    const analyticsActor: AnalyticsActor = actor ?? (sender.from !== undefined ? 'agent' : sender.label === undefined ? 'unknown' : 'automation');
    // reject invalid content before any durable effect
    if (!validPrompt(prompt, attachments)) return { accepted: false, failure: 'invalid' };
    const scope = promptScope(agentId);
    const handoverVersion = this.handoverVersions.get(scope);
    // never admit through a transfer already in progress before target discovery
    if (this.handingOver.has(scope)) return { accepted: false, failure: 'queue-rejected' };
    const releaseMutation = this.beginAgentMutation(agentId);
    const transport = await this.transportFor(agentId);
    const first = await transport.target(agentId);
    // release reservations for vanished targets
    if (!first || ownership !== undefined && (!ownership.matches(first.agent) || !await launchOwnerCurrent(ownership)
      || (ownership.pane !== undefined) !== (transport === this.transport)
      || transport === this.structured && ownership.structuredGeneration === undefined)) {
      releaseMutation?.();
      return { accepted: false, failure: 'target-missing' };
    }
    // retire automated admission without touching the terminal or the operator's draft
    if (first.agent.manualInputOnly === true || operatorAction !== undefined && (transport !== this.structured || first.agent.kind !== 'codex' && first.agent.kind !== 'omx')) {
      releaseMutation?.();
      return { accepted: false, failure: 'queue-rejected' };
    }
    const origin: QueuedPromptOrigin = { home: first.agent.home, ...(first.agent.placeId === undefined ? {} : { placeId: first.agent.placeId }) };
    let queueFailure: SubmitRequestResult['failure'];
    // queue the prompt durably, admitting it to the Calendar and tracking it before anything can dispatch it
    const enqueue = async (queued: QueuedPromptService): Promise<QueuedPromptSummary | undefined> => await this.withQueueAdmission(scope, handoverVersion, undefined, async () => {
      // preserve the selected destination throughout a pending transfer
      if (await queued.pendingHandover(scope).catch(() => true)) return undefined;
      const stable = identity === undefined ? undefined : await queued.putIfAbsent(scope, prompt, attachments, origin, identity);
      if (stable?.kind === 'conflict') queueFailure = 'queue-conflict';
      else if (stable !== undefined && stable.kind !== 'inserted' && stable.kind !== 'existing') queueFailure = 'queue-rejected';
      // persist sender authority before exposing delegated work to observations
      const beforePublish = sender.from === undefined ? undefined : async (row: QueuedPrompt): Promise<boolean> => {
        if (this.dispatchHooks === undefined) return false;
        return await this.dispatchHooks.queued(agentId, row.id, senderOf(sender), true).then(() => true, () => false);
      };
      const added = stable === undefined ? await queued.enqueue(scope, prompt, attachments, origin, sender, operatorAction, browserOrigin, analyticsActor,
        { unattempted: true, ...(beforePublish === undefined ? {} : { beforePublish }) }) : stable.kind === 'inserted' || stable.kind === 'existing' ? stable.prompt : undefined;
      if (added === undefined) return undefined;
      // deduplicate stable admissions before emitting another wall-clock receipt
      if (ordinaryPrompt && stable?.kind !== 'existing') this.observeAnalyticsPrompt('prompt-accepted', first.agent, added.id, analyticsActor, true);
      await this.notifyQueued(agentId, added, senderOf(sender));
      // conversation resets do not create model execution intervals
      if (operatorAction === undefined) await this.admitCalendar(transport, added.id, agentId, first.agent.kind, added.createdAt, prompt, attachments);
      if (tracked) this.trackQueuedRequest(added.id, agentId, prompt, terminalOperation);
      return added;
    });
    const queuedAnswer = (queued: QueuedPromptSummary | undefined): SubmitRequestResult => ({ accepted: queued !== undefined, ...(queued === undefined ? { failure: queueFailure ?? 'queue-rejected' } : { promptId: queued.id }), ...(tracked && queued !== undefined ? { requestId: queued.id } : {}) });
    // share history and turn bookkeeping for direct delivery without a replayable row
    const deliverDirect = async (): Promise<SubmitRequestResult> => {
      return await this.withQueueAdmission<SubmitRequestResult>(scope, handoverVersion, { accepted: false, failure: 'queue-rejected' }, async () => {
        const requestId = tracked || this.calendar !== undefined || this.analyticsObserver !== undefined ? randomBytes(18).toString('base64url') : undefined;
        // keep Calendar intent and tracked history for exact direct sends
        if (requestId !== undefined && operatorAction === undefined) await this.admitCalendar(transport, requestId, agentId, first.agent.kind, new Date().toISOString(), prompt, attachments);
        if (requestId !== undefined) this.trackQueuedRequest(requestId, agentId, prompt, terminalOperation);
        const delivery = await this.send(transport, agentId, prompt, attachments, { discovered: first, resetAt,
          ...(requestId === undefined ? {} : { queuedPromptId: requestId }), ...(identity === undefined ? {} : { identity }),
          ...(operatorAction === undefined ? {} : { operatorAction }), ...(ownership === undefined ? {} : { launchOwnership: ownership }),
          ...(ownership?.pane === undefined ? {} : { durable: this.queued !== undefined }), sender, analyticsActor });
        // direct admission accounts only for confirmed submission
        if (ordinaryPrompt && requestId !== undefined && delivery.status === 'submitted' && !delivery.instant) this.observeAnalyticsPrompt('prompt-accepted', first.agent, requestId, analyticsActor);
        // failed direct delivery has no durable queue to retain it
        if (delivery.status !== 'submitted' && requestId !== undefined) {
          this.settleTrackedRequest(requestId, 'failed', 'prompt submission failed');
          // close unused native admission because there is no queued attempt to retry
          if (ownership?.structuredGeneration !== undefined) await this.calendar?.invalid(requestId, 'missing_lifecycle_evidence').catch(() => undefined);
        }
        return delivery.status === 'submitted'
          ? { accepted: true, ...(requestId === undefined ? {} : { requestId }), ...(delivery.instant ? { handled: true } : {}) }
          : { accepted: false, failure: 'queue-rejected' };
      });
    };
    // queue work arriving during a restart handoff
    if (releaseMutation === undefined || this.restartLocks.has(scope)) {
      releaseMutation?.();
      // an exact launch never hands its work to a successor's queue
      if (ownership !== undefined) return { accepted: false, failure: 'queue-rejected' };
      // retain exact queue identity through the restart handoff
      return queuedAnswer(this.queued === undefined ? undefined : await enqueue(this.queued));
    }
    try {
      const gate = await transport.gate(agentId, 'retry');
      const waiting = await this.queued?.list(scope);
      // direct launch delivery must reserve the same idle scope as ordinary queue dispatch
      if (ownership !== undefined) {
        const refused: SubmitRequestResult = { accepted: false, failure: 'queue-rejected' };
        return await this.withQueueClaim([scope], refused, async () => {
          // recheck after queue claim and preserve previously accepted work
          if (agentAttentionState(first.agent) !== 'finished' || this.phases.has(scope) || this.restartLocks.has(scope)
            || transport.held(agentId) || gate !== 'none' && gate !== 'anchored' || (waiting?.length ?? 0) > 0
            || (await this.queued?.list(scope))?.length || !await launchOwnerCurrent(ownership)) return refused;
          return await deliverDirect();
        });
      }
      // retain prompts behind active or halted work
      if (this.queued !== undefined && (agentAttentionState(first.agent) !== 'finished' || this.phases.has(scope) || gate === 'pending' || gate === 'foreign' || (waiting?.length ?? 0) > 0)) {
        const adopting = agentAttentionState(first.agent) !== 'finished' && !this.phases.has(scope) && gate === 'none';
        const mark = adopting ? await transport.mark(first.agent) : {};
        const queued = await enqueue(this.queued);
        // track work that started outside the managed prompt flow
        if (queued !== undefined && adopting) this.phases.set(scope, { state: 'working', changedAt: Date.now(), ...mark });
        return queuedAnswer(queued);
      }
      // persist direct work before attempting interactive delivery
      if (this.queued !== undefined) {
        const queued = await enqueue(this.queued);
        // stop before paste when durable storage is unavailable
        if (queued === undefined) return { accepted: false, failure: 'queue-rejected' };
        // delivery may remain queued without rejecting the accepted request
        const handledId = await this.dispatch(transport, agentId, scope, resetAt, false);
        return { ...queuedAnswer(queued), ...(handledId === queued.id ? { handled: true } : {}) };
      }
      return await deliverDirect();
    } finally {
      releaseMutation();
    }
  }

  // keep tracked completion on the same native launch selection
  private async confirmLaunchPhase(scope: string, phase: PromptPhase): Promise<boolean> {
    const current = await launchOwnerCurrent(phase.launchOwnership);
    // an observation only settles the phase it read
    if (this.phases.get(scope) !== phase) return false;
    // a successor cannot supply output for an earlier launch
    if (!current) {
      this.settleTrackedRequest(phase.requestId, 'failed', 'agent_exited');
      this.phases.delete(scope);
    }
    return current;
  }

  // register one accepted tracked request before dispatch begins
  private trackQueuedRequest(requestId: string, agentId: string, prompt: string, operation?: PromptOperationIdentity): void {
    this.pruneTrackedRequests();
    const terminalOperation = operation === undefined ? undefined : { operationKey: operation.operationKey, promptId: operation.promptId, agentId: operation.agentId, davoRequestId: operation.davoRequestId, expiresAt: operation.expiresAt };
    this.trackedRequests.set(requestId, { id: requestId, agentId, state: 'queued', submitted: false, promptFingerprint: createHash('sha256').update(prompt).digest('base64url'), ...(terminalOperation === undefined ? {} : { terminalOperation }) });
  }

  // mark only the exact request whose submit receipt was confirmed
  private markTrackedRequestSubmitted(requestId: string | undefined, exactTerminal = false): void {
    if (requestId === undefined) return;
    const current = this.trackedRequests.get(requestId);
    if (current === undefined || current.terminalAt !== undefined) return;
    this.trackedRequests.set(requestId, { ...current, state: 'running', submitted: true, ...(exactTerminal ? { exactTerminal: true } : {}) });
  }

  // settle one exact request once and retain a bounded terminal snapshot
  // (a queued prompt's dispatch hears every end, tracked or not, but an edit, which ends nothing)
  private settleTrackedRequest(requestId: string | undefined, state: 'complete' | 'failed' | 'interrupted', error?: string, answer?: string, exactOwner?: string, guardedReceipt?: PromptHistoryEntry): void {
    if (requestId === undefined) return;
    const current = this.trackedRequests.get(requestId);
    // guarded requests belong to their original native terminal even after handover
    if (current?.exactTerminal === true && exactOwner !== current.agentId) return;
    const authority = guardedReceipt === undefined ? current?.terminalOperation : this.guardedOperation(exactOwner, guardedReceipt);
    // local request ownership must still match the exact native turn
    if (guardedReceipt !== undefined && !this.guardedRequestCurrent(requestId, exactOwner, guardedReceipt)) return;
    if (error !== 'queue_updated') {
      const outcome = outcomeOf(state, error);
      this.rememberTerminalOperation(authority, outcome);
      this.dispatchHooks?.ended(requestId, outcome, answer, exactOwner);
      // a guarded terminal without its original epoch cannot borrow automation authority
      if (guardedReceipt === undefined || authority !== undefined) void this.notifyEnded(requestId, outcome, answer, exactOwner, authority);
    }
    if (current === undefined || current.terminalAt !== undefined) return;
    const next: StoredPromptRequest = { ...current, state, ...(error === undefined ? {} : { error }), terminalAt: Date.now() };
    this.trackedRequests.set(requestId, next);
    this.pruneTrackedRequests();
  }

  // derive guarded automation authority from the immutable pre-wire history
  private guardedOperation(agentId: string | undefined, receipt: PromptHistoryEntry): PromptOperationReceiptIdentity | undefined {
    // a missing historical epoch carries no automation authority
    if (agentId === undefined || receipt.exactTerminal !== true || receipt.promptId === undefined || receipt.operationKey === undefined
      || receipt.davoRequestId === undefined || receipt.operationExpiresAt === undefined) return undefined;
    return { agentId, promptId: receipt.promptId, operationKey: receipt.operationKey, davoRequestId: receipt.davoRequestId, expiresAt: receipt.operationExpiresAt };
  }

  // a second enqueue with the same id cannot inherit its predecessor's turn
  private guardedRequestCurrent(promptId: string, agentId: string | undefined, receipt: PromptHistoryEntry): boolean {
    const current = this.trackedRequests.get(promptId);
    // a reopened controller can recover native history without a tracked request
    if (current === undefined) return true;
    const authority = this.guardedOperation(agentId, receipt);
    return current.exactTerminal === true && current.agentId === agentId
      && (authority === undefined ? receipt.operationKey === undefined && current.terminalOperation === undefined
        : current.terminalOperation !== undefined && sameOperationReceipt(current.terminalOperation, authority));
  }

  // report a durable queue row without letting observers affect delivery
  private async notifyQueued(agentId: string, prompt: QueuedPromptSummary, sender: PromptSender): Promise<void> {
    const event: PromptLifecycleEvent = { agentId, promptId: prompt.id, sender, ...(prompt.operationKey === undefined ? {} : { operationKey: prompt.operationKey }), ...(prompt.davoRequestId === undefined ? {} : { davoRequestId: prompt.davoRequestId }) };
    await this.operations?.recordLifecycle(prompt.id, { state: 'queued' }).catch(() => undefined);
    await this.notifyLifecycle('queued', event);
  }

  // report exact delivery and stable history identity
  private async notifyDelivered(agentId: string, promptId: string, sender: PromptSender, historyEntryId: string | undefined, identity: StablePromptIdentity | undefined, requireReceipt = false): Promise<boolean> {
    const event: PromptLifecycleEvent & { historyEntryId?: string } = { agentId, promptId, sender, ...(historyEntryId === undefined ? {} : { historyEntryId }), ...(identity === undefined ? {} : { operationKey: identity.operationKey, davoRequestId: identity.davoRequestId }) };
    const expected = requireReceipt && identity !== undefined ? { agentId, operationKey: identity.operationKey, davoRequestId: identity.davoRequestId } : undefined;
    const operations = this.operations ?? (expected === undefined ? undefined : this.recovery?.operations);
    const receipt = await operations?.recordLifecycle(promptId, { state: 'delivered', ...(historyEntryId === undefined ? {} : { historyEntryId }),
      ...(requireReceipt ? { exactTerminal: true } : {}) }, expected).catch(() => undefined);
    // a guarded stable operation needs its own durable delivery or terminal receipt
    if (requireReceipt && identity !== undefined && (receipt?.operationKey !== identity.operationKey || receipt.agentId !== agentId || receipt.davoRequestId !== identity.davoRequestId
      || receipt.lifecycle?.state !== 'ended' && (receipt.lifecycle?.state !== 'delivered' || receipt.lifecycle.exactTerminal !== true))) return false;
    await this.notifyLifecycle('delivered', event);
    return true;
  }

  // report one terminal lifecycle without retaining answer content in operations
  private async notifyEnded(promptId: string, outcome: PromptOutcome, answer?: string, exactOwner?: string, tracked?: PromptOperationReceiptIdentity): Promise<void> {
    const operation = await this.operations?.lookupByPrompt(promptId).catch(() => undefined);
    const agentId = tracked?.agentId ?? operation?.agentId;
    // retry only under the exact target serializer
    if (agentId === undefined) return;
    const recorded = await this.serializeActivity(agentId, async () => {
      const current = await this.operations?.lookupByPrompt(promptId).catch(() => undefined);
      // an old callback cannot acquire the replacement deadline from the ledger
      if (current === undefined || current.agentId !== agentId || tracked !== undefined && !sameOperationReceipt(tracked, current)) return undefined;
      // without the original tracked receipt, require a matching persisted outcome
      if (tracked === undefined || current.lifecycle?.exactTerminal === true) {
        const history = await this.operationHistory(current);
        const savedOutcome = history?.nativeOutcome ?? (history?.exactTerminal === true || history?.answer === undefined ? undefined : 'completed');
        // a guarded terminal must carry its saved native outcome even across phase loss
        if (savedOutcome !== outcome || current.lifecycle?.exactTerminal === true && history?.nativeOutcome !== outcome
          || exactOwner !== undefined && exactOwner !== agentId) return undefined;
        const committed = await this.persistTerminalOperation(current, outcome);
        return committed === undefined ? undefined : { committed, answer: history?.answer };
      }
      const committed = await this.persistTerminalOperation(await this.reconcileOperation(current), outcome, tracked);
      return committed === undefined ? undefined : { committed, answer };
    });
    // observers run outside the target serializer they may reenter
    if (recorded !== undefined) await this.notifyTerminalOperation(recorded.committed, outcome, recorded.answer);
  }

  // retain one immutable terminal receipt without answer content
  private rememberTerminalOperation(operation: StoredPromptRequest['terminalOperation'], outcome: PromptOutcome): void {
    // ordinary tracked prompts have no durable operation authority
    if (operation === undefined) return;
    this.prunePendingTerminalOperations();
    const existing = this.pendingTerminalOperations.get(operation.operationKey);
    // keep the first exact terminal observation immutable
    if (existing !== undefined) return;
    // expired operations have no retry authority
    if (Date.parse(operation.expiresAt) <= Date.now()) return;
    // never exceed the durable operation cap
    if (this.pendingTerminalOperations.size >= maxPendingTerminalOperations) return;
    this.pendingTerminalOperations.set(operation.operationKey, { ...operation, outcome });
  }

  // drop terminal retries at their original authority boundary
  private prunePendingTerminalOperations(): void {
    const now = Date.now();
    // remove only elapsed immutable receipts
    for (const [operationKey, operation] of this.pendingTerminalOperations) {
      if (Date.parse(operation.expiresAt) <= now) this.pendingTerminalOperations.delete(operationKey);
    }
  }

  // persist one exact terminal receipt before observer recovery
  private async persistTerminalOperation(operation: PromptOperationRecord, outcome: PromptOutcome, authority: PromptOperationReceiptIdentity = operation): Promise<PromptOperationRecord | undefined> {
    const operations = this.operations;
    // require the original immutable terminal authority
    if (operations === undefined || !sameOperationReceipt(authority, operation)) return undefined;
    const pending = this.pendingTerminalOperations.get(operation.operationKey);
    // reject mismatched process-local retry identity
    if (pending !== undefined && (!sameOperationReceipt(pending, authority) || pending.outcome !== outcome)) return undefined;
    const recorded = await operations.recordLifecycle(operation.promptId, { state: 'ended', outcome }, authority).catch(() => undefined);
    // require the exact durable terminal receipt
    if (recorded === undefined || !sameOperationReceipt(recorded, authority) || recorded.lifecycle?.state !== 'ended' || recorded.lifecycle.outcome !== outcome) return undefined;
    // remove only the pending receipt we just confirmed
    if (this.pendingTerminalOperations.get(operation.operationKey) === pending) this.pendingTerminalOperations.delete(operation.operationKey);
    return recorded;
  }

  // emit one callback only after exact durable terminal persistence
  private async notifyTerminalOperation(operation: PromptOperationRecord, outcome: PromptOutcome, answer?: string): Promise<void> {
    const key = JSON.stringify([operation.operationKey, operation.expiresAt]);
    // reject nonterminal, racing, or duplicate callbacks
    if (this.notifiedTerminalOperations.has(key)) return;
    const recoveredAnswer = answer ?? (await this.operationHistory(operation))?.answer;
    const current = await this.operations?.lookupReceipt(operation).catch(() => undefined);
    // a callback cannot outlive its confirmed terminal authority
    if (current?.lifecycle?.state !== 'ended' || current.lifecycle.outcome !== outcome || this.notifiedTerminalOperations.has(key)) return;
    this.notifiedTerminalOperations.add(key);
    // bound process-local observer deduplication by the durable operation cap
    if (this.notifiedTerminalOperations.size > maxPendingTerminalOperations) this.notifiedTerminalOperations.delete(this.notifiedTerminalOperations.values().next().value!);
    const event: PromptOperationEndedEvent = { promptId: operation.promptId, outcome, ...(recoveredAnswer === undefined ? {} : { answer: recoveredAnswer }), operationKey: operation.operationKey, davoRequestId: operation.davoRequestId, agentId: operation.agentId, operationExpiresAt: operation.expiresAt, sender: { label: 'davo' } };
    await this.notifyLifecycle('ended', event);
  }

  // guarded history can only attest the deadline recorded before native input
  private async operationHistory(operation: PromptOperationRecord): Promise<PromptHistoryEntry | undefined> {
    const history = await this.history?.findExact(promptScope(operation.agentId), operation.operationKey, operation.promptId).catch(() => undefined);
    // legacy ordinary history keeps its existing correlation, but guarded history needs its original deadline
    if (history?.operationKey !== operation.operationKey || history.davoRequestId !== operation.davoRequestId || history.id !== operation.promptId
      || (history.exactTerminal === true || operation.lifecycle?.exactTerminal === true) && history.operationExpiresAt !== operation.expiresAt) return undefined;
    return history;
  }

  // reconcile exact pending or completed history without prompt replay
  private async reconcileTerminalOperation(operation: PromptOperationRecord): Promise<PromptOperationRecord> {
    // terminal operations need no reconstruction
    if (operation.lifecycle?.state === 'ended') {
      const pending = this.pendingTerminalOperations.get(operation.operationKey);
      // a replacement terminal cannot retire the original retry
      if (pending !== undefined && sameOperationReceipt(pending, operation)) this.pendingTerminalOperations.delete(operation.operationKey);
      return operation;
    }
    const pending = this.pendingTerminalOperations.get(operation.operationKey);
    // preserve the original in-process outcome
    if (pending !== undefined) return await this.persistTerminalOperation(operation, pending.outcome, pending) ?? operation;
    const history = await this.operationHistory(operation);
    // only an exact correlated durable result can settle recovered work
    const outcome = history?.nativeOutcome ?? (history?.exactTerminal === true || history?.answer === undefined ? undefined : 'completed');
    return outcome === undefined ? operation : await this.persistTerminalOperation(operation, outcome) ?? operation;
  }

  // mark exact idle restart evidence interrupted instead of inventing completion
  private async interruptUnresolvedTerminal(agentId: string): Promise<void> {
    const scope = promptScope(agentId);
    await this.serializeActivity(agentId, async () => {
      // fresh process-local ownership supersedes stale restart observation
      if (this.phases.has(scope)) return;
      const operation = await this.operations?.latestPublished(agentId).catch(() => undefined);
      // ignore absent, terminal, and locally retryable operations
      if (operation === undefined || operation.lifecycle?.state === 'ended' || this.pendingTerminalOperations.has(operation.operationKey)) return;
      const repaired = await this.reconcileTerminalOperation(operation);
      // a recovered answer already proved completion
      if (repaired.lifecycle?.state === 'ended') return;
      // a guarded delivery waits for its exact outcome across controller restart
      if (operation.lifecycle?.exactTerminal === true || await this.guardedAttempt(agentId, operation.promptId)) return;
      const history = await this.operationHistory(operation);
      // require exact delivered identity before declaring restart interruption
      if (history === undefined || history.exactTerminal === true) return;
      // recheck ownership after durable history reads
      if (this.phases.has(scope)) return;
      await this.persistTerminalOperation(operation, 'interrupted');
    });
  }

  // isolate every additive observer failure
  private async notifyLifecycle<K extends keyof PromptLifecycleObserver>(method: K, event: Parameters<NonNullable<PromptLifecycleObserver[K]>>[0]): Promise<void> {
    const pending: Promise<unknown>[] = [];
    // invoke every observer independently
    for (const observer of this.lifecycleObservers) {
      const handler = observer[method] as ((value: typeof event) => void | Promise<void>) | undefined;
      // skip observers without this phase
      if (handler === undefined) continue;
      try { pending.push(Promise.resolve(handler.call(observer, event))); }
      catch { /* observer isolation */ }
    }
    await Promise.allSettled(pending);
  }

  // retain every active request while bounding terminal memory
  private pruneTrackedRequests(): void {
    const now = Date.now();
    const terminal: Array<[string, StoredPromptRequest]> = [];
    // expire old terminal entries without touching active work
    for (const entry of this.trackedRequests) {
      const terminalAt = entry[1].terminalAt;
      if (terminalAt === undefined) continue;
      if (now - terminalAt >= trackedRequestTerminalTtlMs) this.trackedRequests.delete(entry[0]);
      else terminal.push(entry);
    }
    terminal.sort((left, right) => (left[1].terminalAt ?? 0) - (right[1].terminalAt ?? 0));
    // evict only the oldest terminal overflow
    for (let index = 0; index < terminal.length - maxTrackedTerminalRequests; index += 1) this.trackedRequests.delete(terminal[index]![0]);
  }

  // admit model work over either transport without treating shell or instant controls as activity
  private async admitCalendar(transport: TurnTransport, id: string, agentId: string, kind: AgentKind, submittedAt: string, prompt: string, attachments: PromptAttachment[]): Promise<void> {
    if (this.calendar === undefined || attachments.length === 0 && prompt.startsWith('!')) return;
    const calendarTransport = transport === this.transport ? 'tmux' : transport === this.structured ? 'structured' : undefined;
    // admit only a transport owned by this prompt service
    if (calendarTransport === undefined) return;
    const adapter = this.resolveAdapter(kind);
    if (adapter?.submission.completesWithoutWork?.(prompt) === true) return;
    await this.calendar.admit({ id, agentId, kind, submittedAt, transport: calendarTransport }).catch(() => undefined);
  }

  // forward one validated native event without coupling protocol delivery to Calendar storage
  async observeStructuredCalendar(event: StructuredCalendarLifecycleEvent, confirmTerminal?: true): Promise<boolean | void> {
    // a guarded terminal reports success only from the lifecycle owner
    if (confirmTerminal === true) return event.type === 'settled' && await (this.calendar ?? this.recovery?.calendar)?.confirmStructuredTerminal?.(event).catch(() => false) === true;
    await this.calendar?.observeStructured(event).catch(() => undefined);
  }

  // check exact admission before the native owner reserves a guarded activity
  async ownsStructuredCalendarActivity(activityId: string, agentId: string): Promise<boolean> {
    return await this.calendar?.ownsStructuredActivity?.(activityId, agentId) === true;
  }

  // drop the acknowledged terminal receipt after the native owner commits its release
  async releaseStructuredCalendarTerminal(event: StructuredCalendarTerminalEvent): Promise<void> {
    await (this.calendar ?? this.recovery?.calendar)?.releaseStructuredTerminal?.(event).catch(() => undefined);
  }

  // confirm or release the exact unavailable capture without fabricating a finish signal
  async confirmStructuredCalendarUnavailable(event: StructuredCalendarUnavailableEvent, released?: true, retryOnly?: true): Promise<boolean> {
    return await (this.calendar ?? this.recovery?.calendar)?.confirmStructuredUnavailable?.(event, released, retryOnly).catch(() => false) === true;
  }

  // acknowledge exact guarded start evidence before Calendar terminal replay
  async confirmStructuredCalendarStart(event: StructuredCalendarStartEvent): Promise<boolean> {
    return await (this.calendar ?? this.recovery?.calendar)?.confirmStructuredStart?.(event).catch(() => false) === true;
  }

  // preserve native question evidence until its exact durable acknowledgment
  async confirmStructuredCalendarQuestion(event: StructuredCalendarQuestionEvent): Promise<boolean> {
    return await (this.calendar ?? this.recovery?.calendar)?.confirmStructuredQuestion?.(event).catch(() => false) === true;
  }

  // invalidate only the native activity whose exact delivery correlation was lost
  async invalidateStructuredCalendar(activityId: string, reason = 'missing_lifecycle_evidence'): Promise<void> {
    await this.calendar?.invalid(activityId, reason).catch(() => undefined);
  }

  // start a new Conversation on the Agent with its CLI's own reset command
  async submitReset(agentId: string, command: string): Promise<boolean> {
    return await this.runPromptSource(agentId, async () => await this.transport.newConversation(agentId, command), accepted => accepted, false);
  }

  // submit one server-owned advisor prompt directly
  async submitUpdateAdvisor(agentId: string, targetSha: string, prompt: string, ownership?: LaunchOwnership): Promise<boolean> {
    // require one exact pending advisor and valid generated prompt
    if (!isFullGitSha(targetSha) || !validPrompt(prompt, [])) return false;
    return await this.runPromptSource(agentId, async () => {
      const target = await this.transport.target(agentId);
      // a pending label on its own does not authorize another process
      if (target === undefined || target.agent.displayLabel !== updateAdvisorPendingLabel(targetSha) || ownership !== undefined && !ownership.matches(target.agent)) return false;
      return (await this.send(this.transport, agentId, prompt, [], { discovered: target, submission: 'confirmed-enter',
        ...(ownership === undefined ? {} : { launchOwnership: ownership }) })).status === 'submitted';
    }, accepted => accepted, false);
  }

  // mark one advisor reusable only after its initial prompt is scheduled
  async markUpdateAdvisorReady(agentId: string, targetSha: string, ownership?: LaunchOwnership): Promise<boolean> {
    return await this.withMaintenanceLease(() => false, async () => {
      return await this.transport.markUpdateAdvisorReady(agentId, targetSha, ownership);
    });
  }

  private updateGate?: AgentUpdateManagedGate;

  // coordinate prompt input and dispatch with the same installation reservation
  useUpdateGate(gate: AgentUpdateManagedGate): void { this.updateGate = gate; }

  // reserve one agent for an idle restart
  async acquireRestartLock(agentId: string, expectedMutationVersion?: number, expectedMutationGeneration?: number): Promise<(() => void) | undefined> {
    const transport = await this.transportFor(agentId);
    const target = await transport.target(agentId);
    // require a current target
    if (target === undefined) return undefined;
    const scope = promptScope(agentId);
    // reject overlapping input and lifecycle work
    const gate = await transport.gate(agentId);
    // reserve a live owner's reset even when a sibling shares the queue scope
    if (await this.queued?.pendingHandover(scope).catch(() => true) || this.restartLocks.has(scope) || this.lockedAgentIds.has(agentId) || this.phases.has(scope) || gate === 'pending' || gate === 'foreign' || this.mutating(agentId)
      || (expectedMutationVersion !== undefined && this.mutationVersion(agentId) !== expectedMutationVersion)
      || (expectedMutationGeneration !== undefined && this.mutationGeneration() !== expectedMutationGeneration)) return undefined;
    const releaseUpdate = this.updateGate?.enter(agentId);
    // refuse a lifecycle reservation owned by a conflicting installation update
    if (this.updateGate !== undefined && releaseUpdate === undefined) return undefined;
    this.restartLocks.add(scope);
    this.lockedAgentIds.add(agentId);
    let released = false;
    // release the exact reservation once
    return () => {
      if (released) return;
      released = true;
      this.restartLocks.delete(scope);
      this.lockedAgentIds.delete(agentId);
      releaseUpdate?.();
    };
  }

  // reserve one direct agent mutation
  beginAgentMutation(agentId: string): (() => void) | undefined {
    // reject input after restart reservation
    if (this.lockedAgentIds.has(agentId) || this.ownedTurnMutations.has(agentId)) return undefined;
    // pane input and direct transport calls cannot bypass closed admission
    const releaseUpdate = this.updateGate?.enter(agentId);
    // preserve input and question state while the installer owns this group
    if (this.updateGate !== undefined && releaseUpdate === undefined) return undefined;
    const scope = this.maintenanceTransportScope.getStore();
    const lease = scope?.active === true && scope.agentId === agentId ? undefined : this.maintenance?.enterAdmission();
    // release installation admission if maintenance rejects the mutation
    if (lease !== undefined && !lease.ok) { releaseUpdate?.(); return undefined; }
    this.lifecycleMutationVersion += 1;
    this.mutationVersions.set(agentId, this.mutationVersion(agentId) + 1);
    this.activeMutations.set(agentId, (this.activeMutations.get(agentId) ?? 0) + 1);
    let released = false;
    // release the exact mutation once
    return () => {
      if (released) return;
      released = true;
      if (lease?.ok) lease.release();
      releaseUpdate?.();
      const remaining = (this.activeMutations.get(agentId) ?? 1) - 1;
      // remove empty counters
      if (remaining <= 0) this.activeMutations.delete(agentId);
      else this.activeMutations.set(agentId, remaining);
    };
  }

  // snapshot one agent mutation generation
  mutationVersion(agentId: string): number {
    return this.mutationVersions.get(agentId) ?? 0;
  }

  // whether a direct mutation of this agent is in flight
  mutating(agentId: string): boolean {
    return (this.activeMutations.get(agentId) ?? 0) > 0;
  }

  // snapshot all agent mutations
  mutationGeneration(): number {
    return this.lifecycleMutationVersion;
  }

  // track queue persistence and lifecycle admission together before allowing a handover
  private async withQueueAdmission<T>(scope: string, version: symbol | undefined, refused: T, operation: () => Promise<T>): Promise<T> {
    // retryable refusal cannot leave newly accepted work on an already transferred source
    if (this.handingOver.has(scope) || this.handoverVersions.get(scope) !== version) return refused;
    let release!: () => void;
    const finished = new Promise<void>(resolve => { release = resolve; });
    const pending = this.queueAdmissions.get(scope) ?? new Set<Promise<void>>();
    pending.add(finished);
    this.queueAdmissions.set(scope, pending);
    try { return await operation(); }
    finally {
      pending.delete(finished);
      // leave no completed admissions in the per-scope frontier
      if (pending.size === 0) this.queueAdmissions.delete(scope);
      release();
    }
  }

  // share dispatch reservations with edits and transfers until their effects finish
  private async withQueueClaim<T>(scopes: readonly string[], refused: T, operation: () => Promise<T>, transfer = false): Promise<T> {
    // competing mutations cannot change a snapshot already selected for dispatch
    if (scopes.some(scope => this.dispatching.has(scope))) return refused;
    // reserve both sides before a handover can await storage
    for (const scope of scopes) this.dispatching.add(scope);
    try {
      // only the selected transfer can act while its durable receipt remains pending
      if (!transfer && (await Promise.all(scopes.map(scope => this.queued?.pendingHandover(scope).catch(() => true)))).some(Boolean)) return refused;
      return await operation();
    }
    finally {
      // release only the scopes this synchronous claim acquired
      for (const scope of scopes) this.dispatching.delete(scope);
    }
  }

  async listQueued(agentId: string): Promise<QueuedPromptSummary[] | undefined> {
    const target = await this.target(agentId);
    return target === undefined || this.queued === undefined ? undefined : await this.queued.list(promptScope(agentId));
  }

  // consult the durable structured owner even while the agent is disconnected
  private async guardedAttempt(agentId: string, promptId?: string): Promise<boolean> {
    return await this.structured?.guardedAttempt?.(agentId, promptId).catch(() => true) ?? false;
  }

  // claim replacement before the durable activity stamp runs
  private async reserveOwnerReplacement(agentId: string, transfer = false): Promise<(() => void) | undefined> {
    const reserve = this.structured?.reserveOwnerReplacement;
    // retain ordinary behavior on transports without native send guards
    const scope = promptScope(agentId);
    // a different lifecycle mutation cannot take over a reserved scope
    if (!transfer && await this.queued?.pendingHandover(scope).catch(() => true)) return undefined;
    const release = reserve === undefined ? await this.guardedAttempt(agentId) ? undefined : () => undefined
      : await reserve(agentId).catch(() => undefined);
    // avoid starting a replacement while the queue already owns delivery or transfer
    if (release === undefined) return undefined;
    if (this.dispatching.has(scope) || this.replacingOwners.has(scope)) { release(); return undefined; }
    this.replacingOwners.add(scope);
    return () => { this.replacingOwners.delete(scope); release(); };
  }

  // prefer the provider's durable process identity over a connection-scoped dashboard key
  private async originalStructuredOwner(transport: StructuredTurnTransport, agentId: string): Promise<string | undefined> {
    // compatibility transports can expose only their existing recovery key
    if (transport.originalDeliveryOwner === undefined) return (await transport.target(agentId))?.agent.recoveryProcessKey;
    return await transport.originalDeliveryOwner(agentId);
  }

  // queue edits conflict with an in-flight delivery rather than changing its claimed row
  async updateQueued(agentId: string, promptId: string, text: string): Promise<QueuedPromptSummary | undefined> {
    return await this.withMaintenanceLease(() => undefined, async () => await this.withQueueClaim([promptScope(agentId)], undefined, async () => {
      // an attempted delivery retains the exact original prompt bytes
      if (await this.guardedAttempt(agentId, promptId)) return undefined;
      const target = await this.target(agentId);
      if (target === undefined || this.queued === undefined) return undefined;
      const prompt = await this.queued.update(promptScope(agentId), promptId, text);
      const tracked = this.trackedRequests.get(promptId);
      // changed configured bytes no longer represent the tracked action request
      if (prompt !== undefined && tracked !== undefined && tracked.promptFingerprint !== createHash('sha256').update(text).digest('base64url')) {
        this.settleTrackedRequest(promptId, 'failed', 'queue_updated');
        await this.calendar?.invalid(promptId, 'missing_lifecycle_evidence').catch(() => undefined);
      }
      return prompt;
    }));
  }

  // consume one queued prompt only after its external save succeeds
  async consumeQueuedOnSuccess(agentId: string, promptId: string, use: (queued: QueuedPrompt) => Promise<boolean>): Promise<'missing' | 'failed' | 'consumed'> {
    return await this.withMaintenanceLease(() => 'failed' as const, async () => await this.withQueueClaim([promptScope(agentId)], 'failed' as const, async () => {
      // a possibly delivered prompt cannot become an undelivered Note
      if (await this.guardedAttempt(agentId, promptId)) return 'failed';
      const scope = promptScope(agentId);
      let saved: QueuedPrompt | undefined;
      // retain the exact row consumed by the durable save
      const result = await this.queued?.consumeOnSuccess(scope, promptId, queued => {
        saved = queued;
        return use(queued);
      }) ?? 'missing';
      // a saved Note cannot later complete the original prompt action
      if (result === 'consumed') {
        // publish only after the queue removal commits
        if (saved !== undefined) this.observeAnalyticsTerminal('prompt-failed', scope, saved);
        this.settleTrackedRequest(promptId, 'failed', 'queue_saved');
        await this.calendar?.invalid(promptId, 'missing_lifecycle_evidence').catch(() => undefined);
      }
      return result;
    }));
  }

  // reserve queue order while moving one row around its neighbors
  async moveQueued(agentId: string, promptId: string, direction: 'earlier' | 'later'): Promise<QueuedPromptSummary[] | undefined> {
    return await this.withMaintenanceLease(() => undefined, async () => await this.withQueueClaim([promptScope(agentId)], undefined, async () => {
      const target = await this.target(agentId);
      return target === undefined || this.queued === undefined ? undefined : await this.queued.move(promptScope(agentId), promptId, direction);
    }));
  }

  // remove a queued prompt; `withdrawn` when its own sender took it back, which it need not hear of
  async removeQueued(agentId: string, promptId: string, withdrawn = false): Promise<boolean> {
    return await this.withMaintenanceLease(() => false, async () => await this.withQueueClaim([promptScope(agentId)], false, async () => {
      // leave delivery and all linked outcomes with the native owner
      if (await this.guardedAttempt(agentId, promptId)) return false;
      const target = await this.target(agentId);
      const scope = promptScope(agentId);
      const removed = target === undefined ? undefined : await this.queued?.remove(scope, promptId);
      // removed tracked work can never be dispatched
      if (removed !== undefined) {
        this.observeAnalyticsTerminal('prompt-cancelled', scope, removed);
        this.settleTrackedRequest(promptId, 'failed', withdrawn ? 'queue_withdrawn' : 'queue_removed');
        await this.calendar?.invalid(promptId, 'missing_lifecycle_evidence').catch(() => undefined);
      }
      return removed !== undefined;
    }));
  }

  // advance managed prompt completion over the Transport's Turn feed
  async observe(agent: Pick<Agent, 'id' | 'displayLabel' | 'home' | 'attention' | 'kind' | 'transport' | 'structured' | 'stale' | 'manualInputOnly'>): Promise<void> {
    // settle existing observed work, but never run observation across a closed epoch
    return await this.withMaintenanceLease(() => undefined, async () => {
      const scope = promptScope(agent.id);
      const transport = await this.transportFor(agent.id);
      const gate = await transport.gate(agent.id);
      // pause observation during restart handoffs and in-flight delivery
      if (this.restartLocks.has(scope) || this.dispatching.has(scope) || this.replacingOwners.has(scope) || this.cancelling.has(scope)) return;
      // duplicate agents cannot settle, expire, or dispatch another pane's reset
      if (gate === 'foreign') return;
      // resume an interrupted transfer before observing work on either endpoint
      const handover = await this.queued?.pendingHandover(scope).catch(() => false as const);
      if (handover === false) return;
      if (handover !== undefined) {
        // the active restart owns transfer until it releases its source lock
        if (handover.restartToken !== undefined && this.restartLocks.has(handover.from)) return;
        // after ownership moves, cleanup can safely retry without a native owner
        if (handover.to !== undefined && handover.finishing === true && handover.completed !== true) {
          await this.resumeHandoverCleanup(handover);
          return;
        }
        // pre-receipt terminal restarts cannot safely adopt work from a reusable pane id
        if (agent.transport === 'tmux' && handover.restartToken !== undefined && handover.tmux === undefined) return;
        // a reserved replacement must become a live managed agent before taking ownership
        if (handover.restartToken !== undefined && (agent.stale || agent.manualInputOnly === true || agent.transport === 'structured'
          && (agent.structured?.lifecycle !== 'live' || agent.structured.preparing || agent.structured.resyncing))) return;
        // only the original bound destination can resume the transfer
        if (handover.to === scope) await this.handOver(handover.from.slice(promptScope('').length), agent.id).catch(() => false);
        return;
      }
      // a controller can restart after queue commit and before native acknowledgment
      if (transport === this.structured) {
        // the provider can adopt an accepted prompt after the initial write failed
        const confirmed = await this.withQueueClaim([scope], false, async () => {
          // finish the previous exact release even after answer reconciliation already ran
          if (!await this.retryHistoryRelease(scope)) return false;
          await this.structured?.restoreUnsentGuardedPrompt?.(agent.id, id => this.restoreUnsentHistory(scope, id)).catch(() => false);
          return await this.finishGuardedSend(this.structured!, agent.id, scope);
        });
        if (!confirmed) return;
        await this.acknowledgeDurableConsumption(this.structured, agent.id, scope);
      }
      const restartPhase = this.phases.get(scope);
      // anonymous queue observation cannot own or suppress exact restart recovery
      if (transport === this.structured && restartPhase?.requestId === undefined && restartPhase?.historyEntryId === undefined
        && await this.recoverOwnedTerminal(this.structured, agent.id, scope) && this.phases.get(scope) === restartPhase) this.phases.delete(scope);
      // an Adapter without Turn capture cannot read an answer back: complete on
      // working -> finished, store the prompt alone, and skip the grace/halt path
      const adapter = this.resolveAdapter(agent.kind);
      // reconcile durable correlations even when process-local prompt phases were lost on restart
      await this.reconcileCalendar(undefined, agent.id);
      // a reset spinner is not a model turn and must never enter answer recovery
      if (!this.phases.has(scope) && transport.held(agent.id)) {
        // use fresh reset readiness rather than a possibly stale dashboard attention snapshot
        const settled = await transport.gate(agent.id, 'settle');
        if (settled === 'expired') await this.holdFailedSubmission(scope);
        if (settled === 'anchored') await this.dispatch(transport, agent.id, scope);
        return;
      }
      // a tmux Adapter without Turn capture; a structured Transport reports its Turns itself
      if (transport === this.transport && adapter !== undefined && adapter.turns === undefined) return this.observeTurnless(transport, agent, scope, reportsOwnState(adapter));
      // check retained idle evidence before processing stale working attention
      if (transport === this.structured && this.structured.reconcileUnownedIdle !== undefined) {
        const phase = this.phases.get(scope);
        let emptyCurrent: (() => boolean) | undefined;
        const recovered = await this.structured.reconcileUnownedIdle(agent.id, async processGeneration => {
          emptyCurrent = await this.proveEmptyScope(agent.id, scope, processGeneration, phase);
          return emptyCurrent;
        });
        // let the next observation read fresh attention after the recovery write
        if (recovered) {
          // clear old observation bookkeeping only while no newer work owns the scope
          if (emptyCurrent?.() === true) {
            this.phases.delete(scope);
            this.resetDelivered(scope);
          }
          return;
        }
      }
      const busy = agentAttentionState(agent) !== 'finished';
      const phase = this.phases.get(scope);
      // retire a previous launch before accepting the successor's state
      if (phase?.launchOwnership !== undefined && !await this.confirmLaunchPhase(scope, phase)) return;
      // retry failed queue transfers without dispatching
      if (phase?.state === 'halted') {
        // retain halted evidence and queued bytes throughout a drain
        if (this.maintenance !== undefined && this.maintenance.snapshot().phase !== 'open') return;
        // clear abandoned native input before final note recovery
        if (!busy && await this.clearHaltedDraft(phase) && await this.saveQueued(scope)) this.phases.delete(scope);
        return;
      }
      // wait through active agent work
      if (busy) {
        this.recoveredQuiet.delete(agent.id);
        // recover one submitted prompt after a server restart
        const unanswered = phase === undefined && !this.observedWorking.has(scope) ? await this.latestUnanswered(scope) : undefined;
        const restartedEntry = unanswered !== undefined && await this.canAdoptHistory(transport, agent.id, unanswered) ? unanswered : undefined;
        // work seen: restart recovery starts over once it finishes
        this.observedWorking.add(scope);
        this.reconciled.delete(scope);
        this.reconciliationPendingSince.delete(scope);
        // mark the prompt as started
        if (phase?.state === 'awaiting-start' || phase?.state === 'awaiting-answer') {
          const started = await transport.observe(agent, phase);
          // an asynchronous read may have crossed a native owner change
          if (phase.launchOwnership !== undefined && !await this.confirmLaunchPhase(scope, phase)) return;
          const mark = started?.type === 'started' ? started.mark : undefined;
          this.phases.set(scope, { ...phase, state: 'working', changedAt: Date.now(), ...(mark ?? {}) });
          await this.baselineTransportObservation(transport, agent, true, mark);
        }
        const waiting = phase === undefined ? await this.queued?.list(scope) : undefined;
        // inspect queued or restart-orphaned work
        if (phase === undefined && ((waiting?.length ?? 0) > 0 || restartedEntry !== undefined || await this.operations?.activitySnapshot(agent.id) !== undefined)) {
          const mark = await transport.mark(agent);
          const davoRecovered = restartedEntry?.operationKey === undefined ? undefined : await this.recoverDavoOwnership(agent, restartedEntry, mark);
          // keep rollout answer recovery separate from sender ownership
          const recoveringEntry = restartedEntry?.operationKey !== undefined ? davoRecovered ? restartedEntry : undefined : mark.rolloutBaseline === undefined ? undefined : restartedEntry;
          // a concurrent delivery or handover owns the current scope
          if (this.phases.get(scope) !== phase || this.dispatching.has(scope) || this.replacingOwners.has(scope)) return;
          // retain terminal reconciliation when rollout tracking is unavailable
          if ((waiting?.length ?? 0) > 0 || recoveringEntry !== undefined) this.phases.set(scope, { state: 'working', changedAt: Date.now(), ...(recoveringEntry === undefined ? {} : { historyEntryId: recoveringEntry.id, historyPrompt: recoveringEntry.text, adoptedHistory: recoveringEntry, ...(recoveringEntry.operationKey === undefined || recoveringEntry.davoRequestId === undefined ? {} : { requestId: recoveringEntry.id, sender: senderOf(recoveringEntry), operationKey: recoveringEntry.operationKey, davoRequestId: recoveringEntry.davoRequestId }) }), ...(davoRecovered?.lifecycle?.exactTerminal === true ? { exactTerminal: true } : {}), ...mark });
          // correlated restart recovery and managed queued work keep their own baseline
          if (recoveringEntry?.operationKey !== undefined) await this.baselineTransportObservation(transport, agent, true, mark, true);
          else if (restartedEntry?.operationKey === undefined) await this.observeTransportActivity(transport, agent, true, mark);
        }
        return;
      }
      // finish tracked work before releasing its queue
      if (phase !== undefined) {
        const native = transport === this.structured && phase.requestId !== undefined
          ? await this.structured.ownedTerminal?.(agent.id, phase.requestId) : undefined;
        let exact = native;
        let guardedReceipt: PromptHistoryEntry | undefined;
        let durableOwned = false;
        // guarded phases settle only after committing the prompt's exact terminal receipt
        if (phase.exactTerminal === true) {
          exact = undefined;
          // only the exact saved history row can discharge the protected phase
          if (transport === this.structured && phase.requestId !== undefined && phase.historyEntryId !== undefined) {
            const receipt = await this.history?.findDispatchEntry(scope, phase.historyEntryId, phase.requestId).catch(() => undefined);
            const terminal = receipt === undefined ? undefined : await this.recordOwnedTerminal(this.structured, agent.id, scope, receipt, native);
            guardedReceipt = terminal;
            const authority = terminal === undefined ? undefined : this.guardedOperation(agent.id, terminal);
            // the active phase may only settle with its original history epoch
            if (phase.terminalOperation !== undefined && (authority === undefined || !sameOperationReceipt(phase.terminalOperation, authority))) return;
            exact = terminal === undefined ? undefined : this.ownedTurn(terminal);
            durableOwned = exact !== undefined;
          }
        }
        // guarded work waits for its exact native terminal despite idle or grace expiry
        if (phase.exactTerminal === true && exact === undefined) return;
        const event = exact ?? await transport.observe(agent, phase);
        // a phase replaced while reading native evidence is no longer ours to settle
        if (this.phases.get(scope) !== phase) return;
        // reject a terminal owned by a different native selection
        if (phase.launchOwnership !== undefined && !await this.confirmLaunchPhase(scope, phase)) return;
        // a stale native failure must not drain a successor's waiting queue
        if (guardedReceipt !== undefined && phase.requestId !== undefined && !this.guardedRequestCurrent(phase.requestId, agent.id, guardedReceipt)) {
          this.phases.delete(scope);
          return;
        }
        // the Agent's process exited under the Turn: it failed, and the queue waits for a resume
        if (event?.type === 'exited') {
          const original = phase.structuredOwner !== undefined && transport === this.structured
            && await this.structured.attestTerminalOwner?.(agent.id, phase.structuredOwner, 'exited') === true;
          // an exited replacement cannot settle the original structured dispatch
          if (this.phases.get(scope) !== phase || !original && phase.sender?.from !== undefined
            && (transport === this.structured || phase.structuredOwner !== undefined)) return;
          this.settleTrackedRequest(phase.requestId, 'failed', 'agent_exited', undefined, original ? agent.id : undefined);
          this.phases.delete(scope);
          await this.baselineTransportObservation(transport, agent, false);
          return;
        }
        let terminalOwner = exact === undefined ? undefined : agent.id;
        // attribute an ordinary structured terminal only to the still-selected original delivery owner
        if (terminalOwner === undefined && phase.structuredOwner !== undefined && transport === this.structured
          && (event?.type === 'settled' || event?.type === 'failed' || event?.type === 'aborted')) {
          const current = await this.originalStructuredOwner(this.structured, agent.id);
          // a handover or process replacement cannot authorize the old dispatch's result
          if (this.phases.get(scope) !== phase) return;
          if (current === phase.structuredOwner) terminalOwner = agent.id;
        }
        // a replacement's observed terminal must never write to the original dispatch history
        if ((transport === this.structured || phase.structuredOwner !== undefined) && phase.sender?.from !== undefined && terminalOwner === undefined
          && (event?.type === 'settled' || event?.type === 'failed' || event?.type === 'aborted')) return;
        // revalidate adopted history before any text can become its durable answer
        if (event?.type === 'settled' && !durableOwned && phase.adoptedHistory !== undefined) {
          const eligible = await this.canAdoptHistory(transport, agent.id, phase.adoptedHistory);
          // leave a changed scope to its current observer
          if (this.phases.get(scope) !== phase || this.replacingOwners.has(scope)) return;
          // retire only the abandoned observation when its history requires other evidence
          if (!eligible) { this.phases.delete(scope); return; }
        }
        const completion: PromptCompletion = event === undefined || event.type === 'started' ? 'pending'
          : event.type === 'settled' ? durableOwned ? 'completed' : await this.persistAnswer(scope, phase.historyEntryId, event.message) : 'failed';
        const answer = event?.type === 'settled' && event.message !== '' ? event.message : undefined;
        // wait for durable persistence of a proven answer or a structured dispatch's real terminal
        if (completion === 'pending' && (exact !== undefined || transport === this.structured && phase.sender?.from !== undefined)) return;
        // allow terminal output to finish rendering
        if (completion === 'pending' && phase.state === 'working') {
          this.phases.set(scope, { ...phase, state: 'awaiting-answer', changedAt: Date.now() });
          return;
        }
        // retry capture and persistence during the grace window
        if (completion === 'pending' && Date.now() - phase.changedAt < answerCaptureGraceMs) return;
        // external resets can spin without a turn; never fail work we have not attempted
        if (completion === 'pending' && phase.historyPrompt === undefined && phase.historyEntryId === undefined) {
          // reserve the adopted phase while the pane is read and its reset boundary written;
          // the queue waits until the actual pane is ready
          if (this.dispatching.has(scope)) return;
          this.dispatching.add(scope);
          let anchored = false;
          try {
            anchored = await transport.externalReset(agent.id, () => this.phases.get(scope) === phase);
            if (anchored) {
              this.phases.delete(scope);
              this.resetDelivered(scope);
              await this.baselineTransportObservation(transport, agent, false);
            }
          } finally { this.dispatching.delete(scope); }
          if (anchored) await this.dispatch(transport, agent.id, scope);
          return;
        }
        // save the queue after failed, cancelled, or unrecordable work
        if (completion !== 'completed') {
          // only a vetted native terminal can attest an exact failure or interruption
          if (event?.type === 'aborted' && terminalOwner !== undefined) this.settleTrackedRequest(phase.requestId, 'interrupted', 'prompt_interrupted', undefined, terminalOwner, guardedReceipt);
          else this.settleTrackedRequest(phase.requestId, 'failed', 'prompt_failed', undefined, event?.type === 'failed' ? terminalOwner : undefined, guardedReceipt);
          this.phases.set(scope, { ...phase, state: 'halted', changedAt: Date.now() });
          await this.baselineTransportObservation(transport, agent, false);
          // clear the halt after every queued prompt is durable
          if (await this.saveQueued(scope)) this.phases.delete(scope);
          return;
        }
        // reconcile adopted work before releasing its queue
        if (phase.historyEntryId === undefined) {
          // wait for restart recovery before releasing queued work
          if (!await this.reconcile(transport, agent.id, scope)) return;
        }
        // release completed prompts
        this.settleTrackedRequest(phase.requestId, 'complete', undefined, answer, event?.type === 'settled' ? terminalOwner : undefined, guardedReceipt);
        this.phases.delete(scope);
        await this.baselineTransportObservation(transport, agent, false);
      }
      // recover answer tracking lost across restarts
      if (phase === undefined) {
        if (!this.reconciled.has(scope) && !await this.reconcile(transport, agent.id, scope)) return;
        await this.interruptUnresolvedTerminal(agent.id);
        // idle history alone cannot prove which native turn just ended
        await this.observeTransportActivity(transport, agent, false);
      }
      await this.dispatch(transport, agent.id, scope);
    }, true);
  }

  // prove that no app-managed work owns the retained agent's prompt scope
  private async proveEmptyScope(agentId: string, scope: string, processGeneration: number, phase: PromptPhase | undefined): Promise<(() => boolean) | undefined> {
    // a queue-only working projection does not own a submitted turn
    if (phase !== undefined && (phase.state !== 'working' || phase.requestId !== undefined || phase.historyEntryId !== undefined
      || phase.historyPrompt !== undefined || phase.adoptedHistory !== undefined || phase.failedDraft !== undefined || phase.sender !== undefined || phase.operationKey !== undefined
      || phase.davoRequestId !== undefined || phase.exactTerminal !== undefined || phase.structuredOwner !== undefined)) return undefined;
    const operations = this.operations ?? this.recovery?.operations;
    const calendar = this.calendar ?? this.recovery?.calendar;
    const dispatches = this.dispatchHooks;
    const policy = this.recovery?.policy;
    // require all configured store owners to support a strict read
    if (typeof this.queued?.proveUnattempted !== 'function' || typeof this.history?.proveSettled !== 'function'
      || typeof operations?.proveNoPendingWork !== 'function'
      || typeof dispatches?.proveNoIncomingDispatch !== 'function' || typeof policy?.proveNoLifecycleClaim !== 'function'
      || calendar !== undefined && typeof calendar.proveNoPendingWork !== 'function') return undefined;
    const version = this.mutationVersion(agentId);
    const handover = this.handoverVersions.get(scope);
    const sender = this.senders.get(agentId);
    let unattempted: ReadonlySet<string> | undefined;
    // recheck reservations and ownership after every asynchronous proof step
    const isUnowned = () => this.mutationVersion(agentId) === version
      && this.handoverVersions.get(scope) === handover
      && (this.operations ?? this.recovery?.operations) === operations
      && this.dispatchHooks === dispatches
      && this.phases.get(scope) === phase
      && !this.dispatching.has(scope)
      && !this.replacingOwners.has(scope)
      && !this.handingOver.has(scope)
      && !this.queueAdmissions.has(scope)
      && !this.restartLocks.has(scope)
      && !this.lockedAgentIds.has(agentId)
      && !this.cancelling.has(scope)
      && !this.ownedTurnMutations.has(agentId)
      && !this.mutating(agentId)
      && !this.activitySerializers.has(agentId)
      && !this.davoOwnedTurns.has(agentId)
      && this.senders.get(agentId) === sender
      && ![...this.trackedRequests.values()].some(request => request.agentId === agentId
        && (request.state === 'running' || request.state === 'queued' && unattempted?.has(request.id) === false))
      && ![...this.pendingTerminalOperations.values()].some(operation => operation.agentId === agentId);
    // do not start a durable proof over a competing owner
    if (!isUnowned()) return undefined;
    const queue = await this.queued.proveUnattempted(scope).catch(() => undefined);
    // only currently unsent exact rows may explain another store's pre-admission receipt
    if (queue === undefined || !queue.current()) return undefined;
    unattempted = new Set(queue.rows.map(row => row.id));
    // only an absent calendar owner makes its proof unnecessary
    const proofs = await Promise.all([
      queue.current,
      this.history.proveSettled(scope),
      operations.proveNoPendingWork(agentId),
      dispatches.proveNoIncomingDispatch(agentId, queue.rows),
      policy.proveNoLifecycleClaim(agentId, processGeneration),
      calendar === undefined ? () => true : calendar.proveNoPendingWork?.(agentId, unattempted)
    ]).catch(() => undefined);
    // refuse missing results, including failed strict reads
    if (proofs === undefined) return undefined;
    // require the complete proof to stay current until the transport commits
    const current = () => isUnowned() && proofs.every(proof => proof?.() === true);
    return current() ? current : undefined;
  }

  // Recover an answer the Agent finished while the console was down, retrying through the grace
  // window while the pane renders; true once recovery is done and queued work may go out.
  private async reconcile(transport: TurnTransport, agentId: string, scope: string): Promise<boolean> {
    // a crash after native acknowledgment may leave a protected terminal pin
    if (transport === this.structured && typeof this.history?.unreleasedTerminal === 'function') {
      const retained = await this.history.unreleasedTerminal(scope).catch(() => false as const);
      if (retained === false || retained !== undefined
        && await this.recordOwnedTerminal(this.structured, agentId, scope, retained, undefined, true) === undefined) return false;
    }
    const result = await this.recoverAnswer(transport, agentId, scope);
    // wait briefly for terminal rendering or storage recovery
    if (result === 'pending') {
      const startedAt = this.reconciliationPendingSince.get(scope) ?? Date.now();
      this.reconciliationPendingSince.set(scope, startedAt);
      // retain queued work during the recovery window
      if (Date.now() - startedAt < answerCaptureGraceMs) return false;
    }
    this.reconciliationPendingSince.delete(scope);
    this.reconciled.add(scope);
    this.observedWorking.delete(scope);
    return true;
  }

  // record the answer the Transport reads back for the latest matching unanswered entry
  private async recoverAnswer(transport: TurnTransport, agentId: string, scope: string): Promise<'pending' | 'settled' | 'recorded'> {
    const mutationVersion = this.mutationVersion(agentId);
    const senderUnowned = !this.senders.has(agentId);
    const recoveryPhase = this.phases.get(scope);
    // require prompt history
    if (this.history === undefined || typeof this.history.list !== 'function') return 'settled';
    let entries: Awaited<ReturnType<PromptHistoryService['list']>>;
    // contain history read failures
    try { entries = await this.history.list(scope, true); }
    catch { entries = undefined; }
    // retry failed history reads
    if (entries === undefined) return 'pending';
    const latest = entries.find(candidate => candidate.answer === undefined && candidate.nativeOutcome === undefined);
    // stop when no response needs recovery
    if (latest === undefined) return 'settled';
    // guarded history cannot acquire a durable answer from matching text or a different turn
    if (latest.exactTerminal === true) {
      if (transport !== this.structured || latest.promptId === undefined) return 'pending';
      const exact = await this.structured.ownedTerminal?.(agentId, latest.promptId);
      const receipt = await this.recordOwnedTerminal(this.structured, agentId, scope, latest, exact);
      return receipt === undefined ? 'pending' : 'recorded';
    }
    const eligible = [];
    // apply the dispatch contract before exposing history to transport recovery
    for (const candidate of entries) {
      // guarded receipts are handled through their native prompt id above
      if (candidate.exactTerminal === true) continue;
      // a replacement cannot recover another owner's output by matching prompt text
      if (!await this.canAdoptHistory(transport, agentId, candidate)) continue;
      eligible.push(candidate);
    }
    const recovered = await transport.recoverAnswer(agentId, eligible, this.observedWorking.has(scope));
    if (typeof recovered === 'string') return recovered;
    // exact non-Davo prompt identity may restore ownership only before newer work starts
    const recoveredEntry = eligible.find(candidate => candidate.id === recovered.entryId);
    // a result outside the verified owner scope cannot become a durable answer
    if (recoveredEntry === undefined || !await this.canAdoptHistory(transport, agentId, recoveredEntry)) return 'pending';
    if (recoveredEntry.operationKey === undefined
      && senderUnowned
      && !this.senders.has(agentId)
      && this.mutationVersion(agentId) === mutationVersion
      && !this.mutating(agentId)
      && this.phases.get(scope) === recoveryPhase) {
      const sender = senderOf(recoveredEntry);
      // only independently correlated recovery can restore sender authority
      if (recovered.correlation === 'exact') this.senders.set(agentId, sender);
      // keep heuristic classification attached only to the recovered turn
      else if (recovered.quietCurrent !== undefined && (sender.from !== undefined || sender.label !== undefined)) this.recoveredQuiet.set(agentId, { sender, current: recovered.quietCurrent });
    }
    const recorded = await this.history.recordAnswer(scope, recovered.entryId, recovered.text).catch(() => undefined);
    return recorded === undefined ? 'pending' : 'recorded';
  }

  // keep exact-outcome dispatch history outside a replacement's answer capture
  private async canAdoptHistory(transport: TurnTransport, agentId: string, entry: PromptHistoryOwner): Promise<boolean> {
    // a known different or unavailable selection cannot adopt a stamped delivery
    if (entry.selectionStamp !== undefined && (entry.selectionStamp === null || transport !== this.structured
      || await this.structured.deliverySelectionStamp?.(agentId).catch(() => undefined) !== entry.selectionStamp)) return false;
    const recovery = await this.dispatchHooks?.historyRecovery?.(agentId, entry).catch(() => 'foreign' as const);
    // preserve ordinary unmoved recovery and entries without a matching dispatch
    if (recovery === undefined || recovery === 'ordinary') return true;
    return recovery === 'exact' && entry.structuredOwner !== undefined && transport === this.structured
      && await this.originalStructuredOwner(this.structured, agentId) === entry.structuredOwner;
  }

  // reconstruct only the terminal shape named by a durable exact history receipt
  private ownedTurn(receipt: PromptHistoryEntry): OwnedTurn | undefined {
    // preserve success even when the native turn had no visible answer
    if (receipt.nativeOutcome === 'completed') return { type: 'settled', message: receipt.answer ?? '' };
    if (receipt.nativeOutcome === 'failed') return { type: 'failed' };
    if (receipt.nativeOutcome === 'interrupted') return { type: 'aborted' };
    return undefined;
  }

  // publish the exact history result before allowing the provider to release its receipt
  private async recordOwnedTerminal(transport: StructuredTurnTransport, agentId: string, scope: string, receipt: PromptHistoryEntry, native?: OwnedTurn, requireRelease = false): Promise<PromptHistoryEntry | undefined> {
    const promptId = receipt.promptId;
    // neither an unbound row nor unconfirmed legacy text can acknowledge the native owner
    if (receipt.exactTerminal !== true || promptId === undefined) return undefined;
    // only the original epoch's unresolved dequeue can hold its native terminal
    const operation = this.guardedOperation(agentId, receipt);
    if (await this.queued?.terminalDequeuePending(scope, promptId, operation).catch(() => true)) return undefined;
    const outcome: NativePromptOutcome | undefined = native === undefined ? receipt.nativeOutcome
      : native.type === 'settled' ? 'completed' : native.type === 'aborted' ? 'interrupted' : 'failed';
    // absent evidence remains pending when reopening a holder
    if (outcome === undefined) return undefined;
    const bounded = native?.type === 'settled' ? native.message.slice(0, 64_000).replace(/\0/gu, '\uFFFD') : '';
    const answer = native === undefined ? receipt.answer : bounded.trim().length === 0 ? undefined : bounded;
    // a post-rename failure can leave readable bytes without a confirmed directory sync
    const confirmed = await this.history?.recordOwnedTerminal(scope, receipt.id, promptId, outcome, answer).catch(() => undefined);
    // retain the provider receipt until the serialized history write confirms durability
    if (confirmed === undefined) return undefined;
    // retain the protected history row until the provider confirms release
    const acknowledged = await transport.acknowledgeOwnedTerminal?.(agentId, promptId).catch(() => false) === true;
    // retain the exact acknowledged release while the history write is unavailable
    if (acknowledged) this.pendingHistoryReleases.set(scope, { entryId: receipt.id, promptId });
    const released = acknowledged && await this.retryHistoryRelease(scope);
    // retention cleanup retries independently of reporting the durable terminal
    if (requireRelease && !released) return undefined;
    return confirmed;
  }

  // retry a confirmed native release without requiring the provider to remember the old turn
  private async retryHistoryRelease(scope: string): Promise<boolean> {
    const pending = this.pendingHistoryReleases.get(scope);
    // an empty scope has no release to retry
    if (pending === undefined) return true;
    if (await this.history?.releaseOwned(scope, pending.entryId, pending.promptId).then(() => true, () => false) !== true) return false;
    // a concurrent recovery may have reserved a different exact result
    if (this.pendingHistoryReleases.get(scope) !== pending) return false;
    this.pendingHistoryReleases.delete(scope);
    return true;
  }

  // recover an exact outstanding result without relying on the displayed history page
  private async recoverOwnedTerminal(transport: StructuredTurnTransport, agentId: string, scope: string): Promise<boolean> {
    const promptId = await transport.pendingOwnedTerminal?.(agentId).catch(() => undefined);
    // ordinary sessions have no outstanding guarded receipt
    if (promptId === undefined) return false;
    const receipt = await this.history?.findOwnedEntry(scope, promptId).catch(() => undefined);
    // a durable result cannot attest a missing history owner
    if (receipt === undefined) return false;
    const exact = receipt.nativeOutcome === undefined ? await transport.ownedTerminal?.(agentId, promptId).catch(() => undefined) : undefined;
    return await this.recordOwnedTerminal(transport, agentId, scope, receipt, exact) !== undefined;
  }

  // a new Conversation started on the Agent: its earlier answers need no recovery
  private resetDelivered(scope: string): void {
    this.recoveredQuiet.delete(scope.slice(promptScope('').length));
    this.reconciled.add(scope);
    this.observedWorking.delete(scope);
    this.reconciliationPendingSince.delete(scope);
  }

  // split departed-owner recovery from each live agent's observation
  async reconcileCalendar(liveAgentIds?: readonly string[], onlyAgentId?: string): Promise<void> {
    const pending = await this.calendar?.pending().catch(() => []) ?? [];
    const live = liveAgentIds === undefined ? undefined : new Set(liveAgentIds);
    for (const activity of pending) {
      // live agents reconcile once through their own observation path
      if (live?.has(activity.agentId)) continue;
      // process-local observation does not rescan sibling native evidence
      if (onlyAgentId !== undefined && activity.agentId !== onlyAgentId) continue;
      const capability = this.resolveAdapter(activity.kind as AgentKind)?.managedPromptLifecycleV1;
      await this.calendar?.observe(activity.id, capability).catch(() => undefined);
      if (live !== undefined && !live.has(activity.agentId)) await this.calendar?.missing(activity.id).catch(() => undefined);
    }
  }

  // advance a Turn-less prompt: no answer to capture, so completion is the
  // working -> finished transition and the durable queue is released on finished
  private async observeTurnless(transport: TurnTransport, agent: Pick<Agent, 'id' | 'attention' | 'kind'>, scope: string, reported: boolean): Promise<void> {
    const busy = agentAttentionState(agent) !== 'finished';
    const phase = this.phases.get(scope);
    // retry a failed queue transfer without dispatching
    if (phase?.state === 'halted') {
      // clear abandoned native input before final note recovery
      if (!busy && await this.clearHaltedDraft(phase) && await this.saveQueued(scope)) this.phases.delete(scope);
      return;
    }
    if (busy) {
      // managed work was already counted at its mutation boundary
      if (phase !== undefined) await this.baselineTransportObservation(transport, agent, true);
      else await this.observeTransportActivity(transport, agent, true);
      // the working report the reported-state machine was waiting for
      if (phase?.state === 'awaiting-start') this.phases.set(scope, { ...phase, state: 'working', changedAt: Date.now() });
      // adopt externally started work once prompts are queued
      else if (phase === undefined && (await this.queued?.list(scope))?.length) this.phases.set(scope, { state: 'working', changedAt: Date.now() });
      return;
    }
    if (phase !== undefined) {
      // a reported-state Agent must report `working` before `finished` counts as
      // completion; a paste that landed in a trust or fork prompt never does, so
      // fail the dispatch once the window elapses rather than release its queue
      if (reported && phase.state === 'awaiting-start') {
        if (Date.now() - phase.changedAt < reportedWorkingGraceMs) return;
        this.settleTrackedRequest(phase.requestId, 'failed', 'prompt_did_not_start');
        this.phases.set(scope, { ...phase, state: 'halted', changedAt: Date.now() });
        await this.baselineTransportObservation(transport, agent, false);
        if (await this.saveQueued(scope)) this.phases.delete(scope);
        return;
      }
      // working -> finished: the prompt completed; its history entry stays answerless
      this.settleTrackedRequest(phase.requestId, 'complete');
      this.phases.delete(scope);
      await this.baselineTransportObservation(transport, agent, false);
    }
    // an idle native mark can prove a whole externally completed turn was missed
    if (phase === undefined) {
      await this.interruptUnresolvedTerminal(agent.id);
      await this.observeTransportActivity(transport, agent, false);
    }
    await this.dispatch(transport, agent.id, scope);
  }

  // an Agent's queue and history end with it: once it has been absent from discovery for the
  // grace window, its queued prompts drain into Notes and its history is dropped. Scopes from
  // before prompts were per-Agent (keyed by Worktree id) have no live owner and drain the same way.
  async retireDeparted(liveAgentIds: readonly string[]): Promise<void> {
    return await this.withMaintenanceLease(() => undefined, async () => {
      if (this.queued === undefined || Date.now() - this.sweptAt < departedSweepMs) return;
      this.sweptAt = Date.now();
      // a moved journal can finish source cleanup even after the destination exits
      for (const receipt of await this.queued.pendingHandoverCompletions().catch(() => [])) await this.resumeHandoverCleanup(receipt);
      const live = new Set(liveAgentIds.map(promptScope));
      const stored = new Set([...await this.queued.scopes(), ...await this.history?.scopes() ?? []]);
      for (const scope of this.departedSince.keys()) if (live.has(scope) || !stored.has(scope)) this.departedSince.delete(scope);
      const now = Date.now();
      for (const scope of stored) {
        // a restarting Agent is briefly absent; its restart hands the scope over
        if (live.has(scope) || this.restartLocks.has(scope)) continue;
        const since = this.departedSince.get(scope) ?? now;
        if (now - since < departedAgentGraceMs) {
          this.departedSince.set(scope, since);
          continue;
        }
        // a prompt with nowhere to go stays queued; retry after another grace window
        if (!await this.saveQueued(scope)) {
          this.departedSince.set(scope, now);
          continue;
        }
        await this.history?.clearScope(scope);
        await this.forget(scope);
      }
    });
  }

  // save source work before an exact restart is allowed to close its agent
  async prepareRestartHandover(agentId: string): Promise<RestartHandover | undefined> {
    const from = promptScope(agentId);
    const queue = this.queued;
    // the restart route must already own this source
    if (queue === undefined || !this.restartLocks.has(from)) return undefined;
    return await this.withQueueClaim([from], undefined, async () => {
      this.handingOver.add(from);
      this.handoverVersions.set(from, Symbol('restart handover'));
      const intent = { from, restartToken: randomBytes(18).toString('base64url') };
      try {
        await Promise.all(this.queueAdmissions.get(from) ?? []);
        // never reserve a source whose protected send or terminal cleanup still owns it
        if (await this.guardedAttempt(agentId) || !await this.retryHistoryRelease(from)) return undefined;
        const historyIds = await this.history?.handoverIds(from) ?? [];
        const dispatchIds = await this.dispatchHooks?.handoverDispatchIds?.(agentId) ?? [];
        return await queue.reserveRestartHandover(intent, historyIds, dispatchIds) ? intent : undefined;
      } catch {
        // a failed initial publication never grants a source close
        await queue.cancelRestartHandover(intent).catch(() => undefined);
        return undefined;
      } finally { this.handingOver.delete(from); }
    }, true);
  }

  // the launch boundary owns the only authority to name a replacement
  async bindRestartHandover(intent: RestartHandover, toAgentId: string, tmux?: RestartTmuxReceipt): Promise<boolean> {
    const to = promptScope(toAgentId);
    return await this.withQueueClaim([intent.from, to], false,
      async () => await this.queued?.bindRestartHandover(intent, to, tmux).catch(() => false) === true, true);
  }

  // release the reservation when the route has proved the source never closed
  async cancelRestartHandover(intent: RestartHandover): Promise<void> {
    await this.queued?.cancelRestartHandover(intent);
  }

  // dashboard state identifies only exact endpoints of outstanding transfers
  async pendingRestartHandovers(): Promise<readonly string[]> {
    return (await this.queued?.pendingHandoverScopes() ?? []).filter(scope => scope.startsWith(promptScope(''))).map(scope => scope.slice(promptScope('').length));
  }

  // a restarted Agent carries on in its replacement pane: queued prompts and history follow it.
  // Call while the restart lock still holds the departing Agent's scope.
  async handOver(fromAgentId: string, toAgentId: string): Promise<boolean> {
    // reserve both native and queue sides before stamping the source
    if (fromAgentId === toAgentId) return true;
    const from = promptScope(fromAgentId);
    const to = promptScope(toAgentId);
    const releaseSource = await this.reserveOwnerReplacement(fromAgentId, true);
    // leave the previous owner unchanged if either admission is busy
    if (releaseSource === undefined) return false;
    try {
      const releaseDestination = await this.reserveOwnerReplacement(toAgentId, true);
      // the source claim is released on every destination refusal
      if (releaseDestination === undefined) return false;
      try {
        return await this.withQueueClaim([from, to], false, async () => await this.runPromptSource(fromAgentId,
          () => this.handOverNow(fromAgentId, toAgentId, from, to), moved => moved, false), true);
      } finally { releaseDestination(); }
    } finally { releaseSource(); }
  }

  // move the two reserved scopes after the source activity stamp
  private async handOverNow(fromAgentId: string, toAgentId: string, from: string, to: string): Promise<boolean> {
    this.handingOver.add(from);
    this.handingOver.add(to);
    const version = Symbol('queue handover');
    this.handoverVersions.set(from, version);
    this.handoverVersions.set(to, version);
    try {
      // finish already accepted queue and Calendar writes before moving their ownership
      await Promise.all([...(this.queueAdmissions.get(from) ?? []), ...(this.queueAdmissions.get(to) ?? [])]);
      // an attempted prompt and its receipts still belong to the original holder
      if (await this.guardedAttempt(fromAgentId)) return false;
      // freeze the exact source and destination before the first owner moves
      let receipt: QueueHandover | undefined;
      if (this.queued !== undefined) {
        const pending = await this.queued.pendingHandover(from);
        // even cleanup cannot release a journal addressed to a reusable pane
        if (!this.exactHandoverScope(to, pending?.tmux)) return false;
        // no reusable pane identity may address a new ownership transfer
        if (pending?.finishing !== true) {
          const tmux = pending?.tmux;
          if (tmux !== undefined && (to !== pending?.to || await this.recovery?.verifyRestartDestination?.(tmux).catch(() => false) !== true)) return false;
        }
        const historyIds = pending?.historyIds ?? await this.history?.handoverIds(from) ?? [];
        const dispatchIds = pending?.dispatchIds ?? await this.dispatchHooks?.handoverDispatchIds?.(fromAgentId) ?? [];
        receipt = await this.queued.prepareHandover(from, to, historyIds, dispatchIds);
        if (receipt === undefined) return false;
        // preparation awaits storage, so recheck the original birth before moving work
        if (receipt.finishing !== true && receipt.tmux !== undefined
          && await this.recovery?.verifyRestartDestination?.(receipt.tmux).catch(() => false) !== true) return false;
      }
      // finish owner moves once before publishing the durable completion phase
      if (receipt?.finishing !== true) {
        // prompts that cannot move stay with the departed scope and drain into Notes
        if (receipt !== undefined && !await this.queued!.moveScope(from, to, receipt)) return false;
        // publish the dispatch target durably before history is visible on the replacement
        await this.dispatchHooks?.handedOver(fromAgentId, toAgentId, receipt?.dispatchIds);
        // an existing transfer keeps its local Calendar owner when capture is disabled
        const calendar = this.calendar ?? (receipt === undefined ? undefined : this.recovery?.calendar);
        await calendar?.handOver(fromAgentId, toAgentId, receipt?.promptIds);
        await this.history?.moveScope(from, to, receipt?.historyIds);
      }
      await this.completeHandover(fromAgentId, toAgentId, from, receipt);
      return true;
    } finally {
      this.handingOver.delete(from);
      this.handingOver.delete(to);
    }
  }

  // terminal ownership always uses the immutable launch-derived scope
  private exactHandoverScope(to: string, tmux?: RestartTmuxReceipt): boolean {
    return tmux === undefined ? !/^agent:[A-Za-z0-9_-]+:%\d+(?::[A-Za-z0-9_-]+)?$/u.test(to)
      : to === promptScope(restartTerminalAgentId(tmux.socket, tmux.paneId, tmux.generation, tmux.pane));
  }

  // retry only durable owner moves and leave unfinished transfers with their launch
  private async resumeHandoverCleanup(receipt: QueueHandover): Promise<void> {
    // avoid racing a route that still owns the source reservation
    if (this.restartLocks.has(receipt.from) || !this.exactHandoverScope(receipt.to, receipt.tmux)) return;
    await this.withQueueClaim([receipt.from, receipt.to], undefined, async () => {
      const current = await this.queued?.pendingHandover(receipt.from);
      // no native destination authority is needed after all work moved
      if (current?.to !== receipt.to || current.from !== receipt.from || current.finishing !== true || current.completed === true) return;
      const prefix = promptScope('').length;
      await this.completeHandover(current.from.slice(prefix), current.to.slice(prefix), current.from, current);
    }, true).catch(() => undefined);
  }

  // keep the journal pending through source cleanup and final publication
  private async completeHandover(fromAgentId: string, toAgentId: string, from: string, receipt?: QueueHandover): Promise<void> {
    const finish = receipt === undefined ? undefined : await this.queued!.finishHandover(receipt);
    // only queued requests have exact transfer identity during a restart handoff
    for (const [requestId, request] of this.trackedRequests) {
      if (request.agentId !== fromAgentId || request.terminalAt !== undefined) continue;
      if (request.submitted) this.settleTrackedRequest(requestId, 'interrupted', 'agent_handover');
      else this.trackedRequests.set(requestId, { ...request, agentId: toAgentId });
    }
    await this.forget(from);
    await finish?.();
    await this.notifyLifecycle('handedOver', { fromAgentId, toAgentId });
  }

  private async forget(scope: string): Promise<void> {
    this.departedSince.delete(scope);
    this.davoOwnedTurns.delete(scope.slice(promptScope('').length));
    this.senders.delete(scope.slice(promptScope('').length));
    this.recoveredQuiet.delete(scope.slice(promptScope('').length));
    const phase = this.phases.get(scope);
    // departure cannot settle a retained native turn without its exact terminal
    if (phase?.exactTerminal !== true) this.settleTrackedRequest(phase?.requestId, 'interrupted', 'agent_departed');
    this.phases.delete(scope);
    for (const state of [this.reconciled, this.observedWorking, this.reconciliationPendingSince]) state.delete(scope);
    await this.transport.forget(scope);
  }

  // drain a halted queue's prompts into Notes, in order, one Note per prompt
  private async saveQueued(scope: string, settlement: PromptSettlement = false): Promise<boolean> {
    return await this.withMaintenanceLease(() => false, async () => {
      if (this.dispatching.has(scope) || this.queued === undefined || this.drainUndelivered === undefined) return false;
      this.dispatching.add(scope);
      try {
        // ordinary departure cannot scavenge a pending transfer's rows
        if (await this.queued.pendingHandover(scope)) return false;
        // leave an ambiguous native attempt and its linked history in its original scope
        if (scope.startsWith(promptScope('')) && await this.guardedAttempt(scope.slice(promptScope('').length))) return false;
        // preserve every prompt until its Note is durable
        while (true) {
          const prompt = await this.queued.next(scope);
          if (prompt === undefined) return true;
          const result = await this.queued.consumeOnSuccess(scope, prompt.id, queued => this.drainUndelivered!(scope, queued));
          if (result === 'failed') return false;
          // a durable note recovery is terminal failure for the requested action
          if (result === 'consumed') {
            this.observeAnalyticsTerminal('prompt-failed', scope, prompt);
            this.settleTrackedRequest(prompt.id, 'failed', 'prompt_not_delivered');
            await this.calendar?.invalid(prompt.id, 'missing_lifecycle_evidence').catch(() => undefined);
          }
        }
      } catch {
        return false;
      } finally {
        this.dispatching.delete(scope);
      }
    }, settlement);
  }

  // retry only the exact committed dequeue and keep its preimage until native retirement
  private async acknowledgeDurableConsumption(transport: StructuredTurnTransport, agentId: string, scope: string): Promise<void> {
    // both sides must support exact receipt acknowledgment
    if (transport.acknowledgeConsumed === undefined || transport.guardedAttempt === undefined || this.queued === undefined) return;
    const promptId = await this.queued.committedConsumption(scope).catch(() => undefined);
    // an absent or unconfirmed commit cannot acknowledge a native owner
    if (promptId === undefined) return;
    const acknowledged = await transport.acknowledgeConsumed(agentId, promptId).catch(() => false);
    // a failed acknowledgment cannot release the recovery bytes
    if (!acknowledged) return;
    const owner = await Promise.all([transport.owns(agentId), transport.guardedAttempt(agentId, promptId)]).catch(() => undefined);
    // acknowledgment can precede adoption, which still owns the guarded attempt
    if (owner?.[0] === true && owner[1] === false) await this.queued.retireConsumption(scope, promptId).catch(() => undefined);
  }

  // finish only the rollback of a provider-proved no-wire attempt
  private async restoreUnsentHistory(scope: string, promptId: string): Promise<boolean> {
    try {
      await this.history?.releaseReserved(scope, promptId);
      return this.queued === undefined || await this.queued.setUnattempted(scope, promptId, true);
    } catch {
      return false;
    }
  }

  // complete the accepted send's missing receipts without delivering its input again
  private async finishGuardedSend(transport: StructuredTurnTransport, agentId: string, scope: string, expectedId?: string): Promise<boolean> {
    const queued = this.queued;
    // deployments without durable queue storage have no retained dequeue to resume
    if (queued === undefined || transport.acceptedGuardedPrompt === undefined) return expectedId === undefined;
    try {
      const accepted = await transport.acceptedGuardedPrompt(agentId);
      // a response without exact durable echo adoption cannot consume the row
      if (accepted === undefined) return expectedId === undefined;
      if (expectedId !== undefined && expectedId !== accepted.promptId) return false;
      const prompt = await queued.findQueued(scope, accepted.promptId);
      // the provider acknowledgment is retried separately for committed queue writes
      if (prompt === undefined) return true;
      const sender = senderOf(prompt);
      const identity = prompt.operationKey === undefined || prompt.davoRequestId === undefined ? undefined
        : { id: prompt.id, operationKey: prompt.operationKey, davoRequestId: prompt.davoRequestId };
      const prior = await this.history?.findGuardedEntry(scope, prompt.id);
      // an adopted echo cannot dequeue a newly admitted operation epoch
      if (prompt.operationExpiresAt !== undefined && prompt.operationExpiresAt !== prior?.operationExpiresAt) return false;
      const phase = this.phases.get(scope);
      // an accepted echo cannot overwrite a different delivery
      if (phase?.requestId !== undefined && phase.requestId !== prompt.id) return false;
      const owner = prior === undefined ? phase?.structuredOwner : prior.structuredOwner;
      const entry = await this.history?.record(scope, accepted.text, sender, identity, prompt.id, true, owner, undefined, false, prior?.operationExpiresAt);
      // fsync exact history and delegated ownership before consuming anything
      if (entry?.promptId !== prompt.id || entry.exactTerminal !== true || sender.from !== undefined && this.dispatchHooks === undefined) return false;
      let operation: 'recorded' | 'expired' = 'recorded';
      // durable classification cannot fall through to a live receipt for a different deadline
      if (identity !== undefined) {
        if (entry.operationExpiresAt === undefined) return false;
        const confirmed = await (this.operations ?? this.recovery?.operations)?.confirmGuardedDelivery({ agentId, promptId: prompt.id,
          operationKey: identity.operationKey, davoRequestId: identity.davoRequestId, expiresAt: entry.operationExpiresAt }, entry.id);
        if (confirmed !== 'recorded' && confirmed !== 'expired') return false;
        operation = confirmed;
      }
      await this.dispatchHooks?.delivered(agentId, prompt.id, sender, entry.id, true);
      // expire automation reporting without stranding its already accepted native input
      if (operation === 'recorded') await this.notifyLifecycle('delivered', { agentId, promptId: prompt.id, sender, historyEntryId: entry.id,
        ...(identity === undefined ? {} : { operationKey: identity.operationKey, davoRequestId: identity.davoRequestId }) });
      // keep exact terminal ownership even after an uncertain dequeue publication
      this.markTrackedRequestSubmitted(prompt.id, true);
      this.senders.set(agentId, sender);
      const terminalOperation = this.guardedOperation(agentId, entry);
      this.phases.set(scope, { ...(phase?.requestId === prompt.id ? phase : { state: 'awaiting-start' as const, changedAt: Date.now() }),
        requestId: prompt.id, historyPrompt: entry.text, historyEntryId: entry.id, sender, exactTerminal: true,
        ...(terminalOperation === undefined ? {} : { terminalOperation }),
        ...(owner === undefined ? {} : { structuredOwner: owner }), ...(identity === undefined ? {} : { operationKey: identity.operationKey, davoRequestId: identity.davoRequestId }) });
      const consumed = await queued.remove(scope, prompt.id, true);
      // a failed dequeue leaves the provider and full original row fenced
      if (consumed === undefined) return false;
      await this.acknowledgeDurableConsumption(transport, agentId, scope);
      return true;
    } catch {
      // a later observation resumes the same publication
      return false;
    }
  }

  // scheduled runs may supply a reset instant; interactive resets retain their own
  // return the exact consumed prompt id only when no turn was started
  private async dispatch(transport: TurnTransport, agentId: string, scope: string, resetAt?: number, waited = true): Promise<string | undefined> {
    // claim selection through consumption so queue mutations cannot replace the selected row
    if (this.dispatching.has(scope) || this.replacingOwners.has(scope) || this.phases.has(scope) || this.restartLocks.has(scope) || transport.held(agentId)) return;
    this.dispatching.add(scope);
    try {
      // pending ownership cannot be re-sent through a fresh native selection
      if (await this.queued?.pendingHandover(scope).catch(() => true)
        || transport === this.structured && (!await this.retryHistoryRelease(scope) || await this.guardedAttempt(agentId))) return;
      const hooks = this.dispatchHooks;
      const prompt = await this.queued?.next(scope, hooks === undefined ? undefined : candidate => hooks.admits(agentId, candidate));
      // consume only after the adapter confirms submission
      if (prompt !== undefined) {
        const lease = this.maintenance?.enterDispatch({ scope, promptId: prompt.id });
        // the exact frozen queue identity gates the final send and durable consume
        if (lease !== undefined && !lease.ok) return;
        try {
          // a moved queue row must wait for its exact dispatch owner before native delivery
          if (await hooks?.confirmQueuedDelivery?.(agentId, prompt,
            async () => transport === this.structured && await this.guardedAttempt(agentId, prompt.id)).catch(() => false) === false) return;
          // make this row ineligible as unsent before any possible native or pane write
          if (!await this.queued?.setUnattempted(scope, prompt.id, false).catch(() => false)) return;
          const identity = prompt.operationKey === undefined || prompt.davoRequestId === undefined ? undefined : { id: prompt.id, operationKey: prompt.operationKey, davoRequestId: prompt.davoRequestId, operationExpiresAt: prompt.operationExpiresAt };
          // only the structured protected transport can redeem this durable accepted queue proof
          const operatorPrompt = transport === this.structured && prompt.browserProof !== undefined ? { promptId: prompt.id, proof: prompt.browserProof } : undefined;
          const delivery = await this.send(transport, agentId, prompt.text, prompt.attachments ?? [], { durable: true, resetAt, queuedPromptId: prompt.id, sender: senderOf(prompt), analyticsActor: prompt.analyticsActor ?? (prompt.from !== undefined ? 'agent' : prompt.label === undefined ? 'unknown' : 'automation'),
            ...(operatorPrompt === undefined ? {} : { operatorPrompt }), ...(identity === undefined ? {} : { identity }),
            ...(prompt.operatorAction === undefined ? {} : { operatorAction: prompt.operatorAction, ...(lease?.ok ? { maintenanceDispatch: lease } : {}) }), ...(waited ? { waited: true as const } : {}) });
          // exact tracked failures halt instead of replaying on a later observation; a busy Agent
          // keeps the prompt queued for its next settle
          if (delivery.status !== 'submitted' && delivery.status !== 'busy' && this.trackedRequests.has(prompt.id)) {
            const phase = this.phases.get(scope);
            this.settleTrackedRequest(prompt.id, 'failed', 'prompt_submission_failed');
            this.phases.set(scope, { ...(phase ?? { state: 'halted' as const, changedAt: Date.now() }), state: 'halted', changedAt: Date.now(), requestId: prompt.id });
          }
          // only consumed instant commands need a receipt without a visible prompt
          if (delivery.status === 'submitted') {
            const guarded = transport === this.structured && await this.guardedAttempt(agentId, prompt.id);
            // guarded sends require the exact durable echo even after a matched start reply
            if (guarded && transport === this.structured) {
              await this.finishGuardedSend(this.structured, agentId, scope, prompt.id);
              return;
            }
            await this.queued?.remove(scope, prompt.id);
            return delivery.instant ? prompt.id : undefined;
          }
        } finally { if (lease?.ok) lease.release(); }
      }
    } finally { this.dispatching.delete(scope); }
  }

  // deliver one prompt over the Transport and track the Turn it started
  private async send(transport: TurnTransport, agentId: string, prompt: string, attachments: PromptAttachment[], options: TurnDeliveryOptions): Promise<TurnDelivery> {
    const releaseUpdate = this.updateGate?.enter(agentId);
    // leave queued work pending rather than consume it during installation
    if (this.updateGate !== undefined && releaseUpdate === undefined) return { status: 'busy' };
    try {
    const scope = promptScope(agentId);
    // a reset transferred to a non-native target must never become terminal input
    if (options.operatorAction !== undefined && transport !== this.structured) {
      await this.holdFailedSubmission(scope);
      return { status: 'held' };
    }
    const requestId = options.queuedPromptId;
    // remember the original structured delivery selection independently of dashboard attention
    const structuredOwner = requestId !== undefined && options.sender?.from !== undefined && transport === this.structured
      ? await this.originalStructuredOwner(this.structured, agentId) : undefined;
    const calendar = this.calendar;
    // the Calendar records the exact send intent before the submit keys
    const intent = requestId === undefined || calendar === undefined || transport !== this.transport ? {} : { intent: (send: SendIntent) => calendar.beforeSend({ id: requestId, agentId, submittedAt: send.sentAt, ...send }) };
    // use the owning transport's existing exact delivery receipt
    const observeDelivery = this.analyticsObserver !== undefined && transport === this.transport && requestId !== undefined && options.operatorAction === undefined
      ? (agent: Agent) => this.observeAnalyticsPrompt('prompt-delivered', agent, requestId, options.analyticsActor ?? 'unknown') : undefined;
    const sender = options.sender ?? {};
    // reserve protected history capacity using the actual staged prompt before native I/O
    const guardHistory = requestId === undefined || transport !== this.structured || this.queued === undefined ? {} : {
      reserveGuardedHistory: async (sentText: string): Promise<boolean> => {
        let expiresAt: string | undefined;
        // stable work must have an exact live ledger receipt before native input
        if (options.identity !== undefined) {
          const operation = await this.operations?.lookupByPrompt(requestId);
          if (operation?.agentId !== agentId || operation.operationKey !== options.identity.operationKey
            || operation.davoRequestId !== options.identity.davoRequestId || operation.lifecycle?.state === 'ended'
            || options.identity.operationExpiresAt !== undefined && options.identity.operationExpiresAt !== operation.expiresAt) return false;
          expiresAt = operation.expiresAt;
        }
        return (await this.history?.record(scope, sentText, sender, options.identity, requestId, true, structuredOwner, undefined, true, expiresAt))?.guarded === 'reserved';
      },
      releaseUnsentGuardedHistory: (): Promise<boolean> => this.restoreUnsentHistory(scope, requestId)
    };
    // hold the scope so a quick second submit queues behind this one while its draft renders
    const delivery = await this.withLeasedTransport(agentId, () => transport.deliver(agentId, prompt, attachments, { ...options, ...intent, ...guardHistory,
      ...(observeDelivery === undefined ? {} : { observeDelivery }) }, historyPrompt => {
      this.phases.set(scope, { state: 'awaiting-start', changedAt: Date.now(), ...(requestId === undefined ? {} : { requestId }), historyPrompt, ...(options.sender === undefined ? {} : { sender: options.sender }), ...(options.identity === undefined ? {} : { operationKey: options.identity.operationKey, davoRequestId: options.identity.davoRequestId }) });
    }));
    // a rejected target cannot leave an admitted interval eligible for later delivery
    if (delivery.status === 'held' && delivery.intended === true && requestId !== undefined) await calendar?.invalid(requestId, 'missing_lifecycle_evidence').catch(() => undefined);
    // halt only when a durable prompt is still waiting
    if (delivery.status === 'held') await this.holdFailedSubmission(scope, delivery.failedDraft);
    if (delivery.status !== 'submitted') return delivery;
    const guarded = requestId !== undefined && transport === this.structured && await this.guardedAttempt(agentId, requestId);
    const deferred = guarded && this.queued !== undefined;
    this.markTrackedRequestSubmitted(requestId, guarded);
    // every accepted prompt replaces prior turn ownership
    this.clearDavoOwnership(agentId);
    this.recoveredQuiet.delete(agentId);
    this.senders.set(agentId, sender);
    if (delivery.instant) {
      // a handled structured command has no native turn and cannot invent Calendar execution
      if (transport === this.structured && requestId !== undefined && options.operatorAction === undefined) await calendar?.invalid(requestId, 'missing_lifecycle_evidence').catch(() => undefined);
      this.settleTrackedRequest(requestId, 'complete');
      // release the provisional render phase instead of waiting for a nonexistent answer
      this.phases.delete(scope);
      if (delivery.reset === true) this.resetDelivered(scope);
      return delivery;
    }
    // track real prompts and their answers rather than reset commands
    const launchOwnership = transport === this.structured ? options.launchOwnership : undefined;
    const selectionStamp = !guarded && transport === this.structured && requestId !== undefined && (sender.from !== undefined || launchOwnership !== undefined) ? delivery.selectionStamp : undefined;
    const entry = deferred ? undefined : await this.history?.record(scope, delivery.prompt, sender, options.identity, requestId,
      guarded ? true : undefined, structuredOwner, selectionStamp).catch(() => undefined);
    // monitor managed prompt completion
    if (this.queued !== undefined || requestId !== undefined) this.phases.set(scope, { state: 'awaiting-start', changedAt: Date.now(), ...(requestId === undefined ? {} : { requestId }), historyPrompt: delivery.prompt, ...(entry === undefined ? {} : { historyEntryId: entry.id }), ...(delivery.rolloutBaseline === undefined ? {} : { rolloutBaseline: delivery.rolloutBaseline }), sender, ...(guarded ? { exactTerminal: true } : {}), ...(structuredOwner === undefined ? {} : { structuredOwner }), ...(launchOwnership === undefined ? {} : { launchOwnership }), ...(options.identity === undefined ? {} : { operationKey: options.identity.operationKey, davoRequestId: options.identity.davoRequestId }) });
    // the guarded acceptance path publishes its own exact delivery receipts
    if (requestId !== undefined && !deferred) {
      // direct guarded deliveries still require exact output ownership
      if (guarded && (entry?.promptId !== requestId || entry.exactTerminal !== true)) return { status: 'busy' };
      const reported = await this.dispatchHooks?.delivered(agentId, requestId, sender, entry?.id, guarded ? true : undefined).then(() => true, () => false);
      if (guarded && sender.from !== undefined && reported !== true) return { status: 'busy' };
      if (!await this.notifyDelivered(agentId, requestId, sender, entry?.id, options.identity, guarded)) return { status: 'busy' };
    }
    return delivery;
    } finally { releaseUpdate?.(); }
  }

  // keep failed queues pending while their observed native draft cannot be cleared
  private async clearHaltedDraft(phase: PromptPhase): Promise<boolean> {
    return phase.failedDraft === undefined || await this.transport.clearDraft(phase.failedDraft);
  }

  // halt redispatch only while durable queue state remains
  private async holdFailedSubmission(scope: string, failedDraft?: FailedDraft): Promise<void> {
    const waiting = await this.queued?.list(scope);
    const requestId = this.phases.get(scope)?.requestId;
    // protect queued prompts from duplicate repaste
    if ((waiting?.length ?? 0) > 0) this.phases.set(scope, { state: 'halted', changedAt: Date.now(), ...(requestId === undefined ? {} : { requestId }), ...(failedDraft === undefined ? {} : { failedDraft }) });
    else this.phases.delete(scope);
  }

  // find one durable prompt whose answer tracking may have restarted
  private async latestUnanswered(scope: string) {
    // skip deployments without prompt history
    if (this.history === undefined || typeof this.history.list !== 'function') return undefined;
    const entries = await this.history.list(scope, true);
    const latest = entries?.[0];
    // never attach new work to older unanswered history
    return latest?.answer === undefined && latest?.nativeOutcome === undefined ? latest : undefined;
  }

  // persist one settled Turn's answer to history, retrying transient or missing-entry writes
  private async persistAnswer(scope: string, entryId: string | undefined, answer: string): Promise<PromptCompletion> {
    if (this.history === undefined || entryId === undefined) return 'completed';
    const stored = await this.history.recordAnswer(scope, entryId, answer).catch(() => undefined);
    return stored === undefined ? 'pending' : 'completed';
  }

  // reveal a collapsed native question without choosing or submitting an answer
  async openQueuedQuestion(agentId: string, observedCapture: string, mayOpen: () => boolean): Promise<boolean> {
    return await this.withMaintenanceLease(() => false, async () => {
      return await this.transport.openQueuedQuestion(agentId, observedCapture, mayOpen);
    });
  }

  // answer the current question directly without queueing a new agent turn; only the operator
  // answering in the console itself (`operator`) may grant a tool permission
  async answerQuestion(agentId: string, questionId: string, answer: QuestionAnswer, { mayAnswer = () => true, preserveDavo = false, operator = false }: { mayAnswer?: () => boolean; preserveDavo?: boolean; operator?: boolean } = {}): Promise<boolean> {
    return await this.runPromptSource(agentId, async () => {
      const transport = await this.transportFor(agentId);
      // revalidate actual live consent after durable activity stamping
      if (!mayAnswer()) return false;
      return await this.withLeasedTransport(agentId, () => transport.answer(agentId, questionId, answer, operator));
    }, accepted => accepted, false, preserveDavo, operator);
  }

  // Redirect a working Agent at once, where its Transport can steer. A steer is not queued;
  // history keeps it as its own entry, with no answer.
  async steer(agentId: string, prompt: string, expected?: { promptId: string; from: string }): Promise<'sent' | 'unsupported' | 'refused'> {
    return await this.runPromptSource(agentId, async () => {
      // reserve owned-Turn mutations so a browser input cannot replace their authorized Turn
      if (this.ownedTurnMutations.has(agentId)) return 'refused';
      // expected identity is checked again inside the transport at its final dispatch boundary
      const current = () => expected === undefined || this.inFlight(agentId)?.promptId === expected.promptId && this.inFlight(agentId)?.sender.from === expected.from;
      if (!current()) return 'refused';
      if (expected !== undefined) this.ownedTurnMutations.add(agentId);
      try {
        const transport = await this.transportFor(agentId);
        const outcome = transport.steer === undefined ? 'unsupported' : !current() ? 'refused' : await transport.steer(agentId, prompt, current);
        // record only an actual steer in history
        if (outcome === 'sent') await this.history?.record(promptScope(agentId), prompt).catch(() => undefined);
        return outcome;
      } finally { this.ownedTurnMutations.delete(agentId); }
    }, outcome => outcome === 'sent', 'refused');
  }

  // interrupt a working Agent, holding the in-flight prompt's queue rather than releasing it;
  // `returned` hears the steers it dropped
  async cancel(agentId: string, returned?: (steers: string[]) => void, expected?: { promptId: string; from: string }): Promise<InterruptOutcome> {
    // avoid recursive serialization when pane input already stamped Ctrl+C
    if (this.externalActivityEffects.getStore()?.has(agentId)) return await this.cancelNow(agentId, returned, expected);
    return await this.runPromptSource(agentId, async () => await this.cancelNow(agentId, returned, expected), outcome => outcome === 'ok', 'unavailable');
  }

  // perform one interrupt after its caller owns the activity boundary
  private async cancelNow(agentId: string, returned?: (steers: string[]) => void, expected?: { promptId: string; from: string }): Promise<InterruptOutcome> {
    const scope = promptScope(agentId);
    // refuse concurrent input or a stale dispatch before any interrupt can be sent
    if (this.ownedTurnMutations.has(agentId)) return 'not-working';
    const current = () => expected === undefined || this.inFlight(agentId)?.promptId === expected.promptId && this.inFlight(agentId)?.sender.from === expected.from;
    if (!current()) return 'not-working';
    if (expected !== undefined) this.ownedTurnMutations.add(agentId);
    this.cancelling.add(scope);
    let outcome: InterruptOutcome;
    let structured = false;
    try {
      const transport = await this.transportFor(agentId);
      structured = transport === this.structured;
      outcome = current() ? await transport.interrupt(agentId, returned, current) : 'not-working';
    } finally { this.cancelling.delete(scope); this.ownedTurnMutations.delete(agentId); }
    if (outcome !== 'ok') return outcome;
    const phase = this.phases.get(scope);
    // an accepted structured interrupt must await its actual sender-owned terminal event
    if (phase?.exactTerminal === true || structured && phase?.sender?.from !== undefined) return outcome;
    this.settleTrackedRequest(phase?.requestId, 'interrupted', 'prompt_interrupted');
    if (this.queued !== undefined) this.phases.set(scope, { state: 'halted', changedAt: Date.now(), ...(phase?.requestId === undefined ? {} : { requestId: phase.requestId }) });
    return 'ok';
  }

  // stop one Agent; closing it makes every accepted tracked request terminal. A structured
  // Agent's queue becomes Notes at once; a pane's departs with it after the departure grace.
  async close(agentId: string, restart?: RestartPaneTarget, operator?: PromptCloseOptions): Promise<boolean> {
    // reuse an outer manual activity stamp when one exists
    if (this.externalActivityEffects.getStore()?.has(agentId)) return await this.closeNow(agentId, restart, false, operator);
    return await this.runPromptSource(agentId, async () => await this.closeNow(agentId, restart, false, operator), closed => closed, false, false, false, true, operator?.restartHandover !== undefined);
  }

  // only the scheduler's live settlement context may close without ordinary admission
  async closeScheduledRun(agentId: string): Promise<boolean> {
    return await this.runPromptSource(agentId, async () => await this.closeNow(agentId, undefined, true), closed => closed, false, false, 'scheduled-run', true);
  }

  // preserve exact launch authority through the ordinary or scheduled close admission
  async closeLaunched(agentId: string, ownership: LaunchOwnership, scheduled = false): Promise<boolean> {
    return await this.runPromptSource(agentId, async () => await this.closeNow(agentId, undefined, scheduled, undefined, ownership),
      closed => closed, false, false, scheduled ? 'scheduled-run' : false, true);
  }

  // close one exact transport after its caller owns the activity boundary
  private async closeNow(agentId: string, restart?: RestartPaneTarget, scheduled = false, operator?: PromptCloseOptions, ownership?: LaunchOwnership): Promise<boolean> {
    const scope = promptScope(agentId);
    const pending = await this.queued?.pendingHandover(scope).catch(() => false as const);
    const reserved = operator?.restartHandover;
    const transfer = pending !== undefined && pending !== false && reserved !== undefined && pending.from === scope
      && reserved.from === scope && pending.to === undefined && pending.restartToken === reserved.restartToken;
    // only the original pre-close intent can authorize a pending source close
    if (pending === false || (reserved !== undefined || pending !== undefined) && !transfer) return false;
    // a guarded holder must reconcile before close or replacement
    if (!await this.retryHistoryRelease(scope) || await this.guardedAttempt(agentId)) return false;
    const transport = await this.transportFor(agentId);
    // a structured id cannot borrow a terminal launch receipt or vice versa
    if (ownership !== undefined) {
      const target = await transport.target(agentId);
      if (target === undefined || !ownership.matches(target.agent) || !await launchOwnerCurrent(ownership)
        || (ownership.pane !== undefined) !== (transport === this.transport)) return false;
    }
    // never downgrade an exact restart or scheduled settlement to a different transport
    // a disconnected precondition never falls back to a plain or replacement transport
    const closed = operator?.replacement !== undefined ? restart === undefined && transport === this.structured && await this.structured.closeReplacement?.(agentId, operator.replacement) === true
      : operator !== undefined && reserved === undefined ? restart === undefined && transport === this.structured && await this.structured.closeOperator?.(agentId, operator.recoveryProcessKey) === true
      : restart !== undefined ? transport === this.transport && await this.transport.close(agentId, restart)
      : ownership?.pane !== undefined ? transport === this.transport && await this.transport.closeLaunched(agentId, ownership)
      : ownership?.structuredGeneration !== undefined ? transport === this.structured && await this.structured.closeLaunched?.(agentId, ownership.structuredGeneration, scheduled) === true
      : scheduled && transport === this.structured ? await this.structured.closeScheduledRun(agentId)
      : await transport.close(agentId);
    // preserve prompt ownership after refusal
    if (!closed) return false;
    // the durable restart owns queued work until the one launch binds its replacement
    if (transfer) return true;
    for (const [requestId, request] of this.trackedRequests) {
      if (request.agentId === agentId && request.terminalAt === undefined) this.settleTrackedRequest(requestId, 'interrupted', 'agent_closed');
    }
    // the Turn it was on ends with it, tracked or not
    const phase = this.phases.get(promptScope(agentId));
    // closing the holder does not prove the retained prompt's own terminal
    if (phase?.exactTerminal !== true) this.settleTrackedRequest(phase?.requestId, 'interrupted', 'agent_closed');
    this.davoOwnedTurns.delete(agentId);
    this.senders.delete(agentId);
    this.recoveredQuiet.delete(agentId);
    // preserve the closed holder's undelivered prompts under the same settlement
    if (transport === this.structured) await this.saveQueued(promptScope(agentId), scheduled ? 'scheduled-run' : false);
    return true;
  }
}
