import type { ConductorConfig } from '../config/schema.js';
import type { AgentKind, AttentionState } from '../adapters/types.js';
import type { AgentLifecycle } from '../domain/models.js';
import type { PushMessage } from '../notifications.js';
import type { Place } from '../places/places.js';
import type { StructuredAgents } from '../transports/structured-agents.js';
import type { MaintenanceGate } from '../maintenance/gate.js';

// after this many exits within the window the Conductor stays Exited until the operator resumes it
const maxExits = 3;
const exitWindowMs = 10 * 60_000;
// space out attach retries after a failed connection check
const reconnectRetryMs = 30_000;
const down = (lifecycle: AgentLifecycle | undefined): boolean => lifecycle === 'exited' || lifecycle === 'failed';
// codex cutovers require physical predecessor proof without changing other kinds' stop protocol
const requiresExactRetirement = (current: AgentKind, next: AgentKind | undefined): boolean => current === 'codex' || next === 'codex';
// compacted between Turns once its context holds this many tokens, well before any model's limit, so
// the summary is written with room to spare; a compaction that failed is not retried for a while
const compactAtTokens = 150_000;
const compactRetryMs = 10 * 60_000;
const listed = 30;

/**
 * What the console knows of the Conductor's work when it compacts: the workers it spawned, the
 * prompts it dispatched that are not reported yet, its Watches, and the other Agents in its scope
 * that are working or waiting on the operator. Ids only, never another Agent's text.
 */
export type HandoffState = {
  at: Date;
  workers: Array<{ id: string; worktreeId?: string; state: AttentionState | AgentLifecycle; model?: string }>;
  dispatches: Array<{ promptId: string; to: string; delivered: boolean }>;
  watches: Array<{ id: string; kind: string; description: string }>;
  busy: Array<{ id: string; worktreeId?: string; state: AttentionState }>;
};

// route metadata preflight for the sole protected predecessor, without granting retirement
export type ConductorCutoverPredecessor = Readonly<{ agentId: string; placeId: string }>;
const stateText: Record<AttentionState | AgentLifecycle, string> = { working: 'working', finished: 'idle', question: 'asking the operator a question', live: 'idle', starting: 'starting', exited: 'exited', failed: 'failed to start' };

/** The console's state for the Conductor's summary, said to be a snapshot that goes stale. */
export function handoffStateText({ at, workers, dispatches, watches, busy }: HandoffState): string {
  const section = <T,>(title: string, items: readonly T[], line: (item: T) => string): string[] => [
    '', title,
    ...items.length === 0 ? ['- none'] : items.slice(0, listed).map(item => `- ${line(item)}`),
    ...items.length > listed ? [`- and ${items.length - listed} more`] : []
  ];
  const where = (worktreeId: string | undefined) => worktreeId === undefined ? '' : ` in Worktree ${worktreeId}`;
  return [
    `The console wrote this at ${at.toISOString()}, when this conversation was compacted. It may have changed since: check with list_agents, list_watches or get_agent_status before acting on it.`,
    ...section('Workers you spawned:', workers, worker => `Agent ${worker.id}${where(worker.worktreeId)}: ${stateText[worker.state]}${worker.model === undefined ? '' : `, on ${worker.model}`}`),
    ...section('Prompts you queued whose report has not reached you yet:', dispatches, dispatch => `${dispatch.promptId} to Agent ${dispatch.to}: ${dispatch.delivered ? 'delivered' : 'still in its queue'}`),
    ...section('Your Watches:', watches, watch => `${watch.id} (${watch.kind}): ${watch.description}`),
    ...section('Other Agents in your scope that are working or waiting on the operator:', busy, agent => `Agent ${agent.id}${where(agent.worktreeId)}: ${stateText[agent.state]}`)
  ].join('\n');
}

/**
 * Keeps the one configured Conductor running (ADR 0016 amendment, ADR 0018): launched at console
 * start and again whenever it exits, until it exits 3 times in 10 minutes; then it stays Exited,
 * with one push, and its queue keeps filling. A Conductor no longer configured, or at another
 * Project, is closed (its queue left to become Notes as a departed Agent's does), so removing the
 * configuration turns it off. Nothing here is Pi-shaped: the
 * Conductor is a role on a structured Agent of the configured kind.
 */
export class Conductor {
  private exits: number[] = [];
  private stopped = false;
  private closed = false;
  private removeChangeListener?: () => void;
  private reconnectTimer?: NodeJS.Timeout;
  private reconnectAbort?: AbortController;
  private readonly shutdown = new AbortController();
  // the lifecycle the last reconciliation saw, or `starting` once it (re)started the Conductor
  private seen?: AgentLifecycle;
  private running?: Promise<void>;
  private again = false;
  // the conductors' ids places lifecycles and launch modes last reconciled
  private fingerprint?: string;
  // the Conductor kept, as last reconciled
  private id?: string;
  private compacting = false;
  private compactFailedAt?: number;
  // report unavailable protected startup once without exposing private diagnostics
  private qualificationNotice = false;

  constructor(
    private readonly config: ConductorConfig | undefined,
    private readonly agents: StructuredAgents,
    private readonly placeId: string | undefined,
    private readonly place: () => Promise<Place | undefined>,
    private readonly notify: (message: PushMessage) => void,
    // the console's state for the Conductor's summary when it compacts
    private readonly handoff: (conductorId: string) => Promise<string>,
    private readonly now: () => number = () => Date.now(),
    private readonly maintenance?: MaintenanceGate,
    // the concrete protected provider must qualify before retiring a working predecessor
    private readonly canReplace?: (kind: AgentKind, predecessor?: ConductorCutoverPredecessor) => boolean | Promise<boolean>
  ) {}

  // retain one exact admission through a complete automatic lifecycle effect
  private async withMaintenanceAdmission<T>(operation: () => Promise<T>): Promise<{ admitted: true; value: T } | { admitted: false }> {
    // shutdown fences new lifecycle effects
    if (this.closed) return { admitted: false };
    // legacy construction remains unchanged until the shared gate is injected
    if (this.maintenance === undefined) return { admitted: true, value: await operation() };
    const admitted = await this.maintenance.withAdmission(operation);
    return admitted.ok ? { admitted: true, value: admitted.value } : { admitted: false };
  }

  /** Bring the Conductor up as configured, and keep it up from now on. */
  async start(): Promise<void> {
    // a late startup callback cannot rearm a closed service
    if (this.closed) return;
    if (this.config?.unavailable !== undefined) {
      console.warn(`[conductor] off: ${this.config.unavailable}`);
      this.notify({ kind: 'conductor', title: 'The Conductor is off', body: `Its Project ${this.config.projectId} is unavailable: ${this.config.unavailable}. Fix it and restart the console.`, tag: 'conductor-off', url: '/' });
    }
    // share reconciliation between structured changes and the retry timer
    this.removeChangeListener = this.agents.onChange(() => { void this.keep(); void this.compactWhenFull(); });
    await this.keep();
  }

  // cancel the selected retry and drain its writes before runtime disposal
  async stop(): Promise<void> {
    this.closed = true;
    this.shutdown.abort();
    this.reconnectAbort?.abort();
    this.removeChangeListener?.();
    this.removeChangeListener = undefined;
    this.clearReconnectTimer();
    await this.running;
    await this.agents.saved();
  }

  // cancel the pending retry when its conductor is no longer eligible
  private clearReconnectTimer(): void {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  // recheck the same configured role after one backoff window
  private scheduleReconnect(): void {
    // an in-flight attempt can finish after shutdown
    if (this.closed) return;
    // a fresh observation decides whether the protected holder still needs recovery
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.fingerprint = undefined;
      void this.keep();
    }, reconnectRetryMs).unref();
  }

  /**
   * Compact the Conductor's Conversation between Turns, with the console's state appended to its
   * summary; `instructions` are the operator's for the summary.
   */
  async compact(instructions?: string): ReturnType<StructuredAgents['compact']> {
    const id = this.id;
    if (id === undefined) return 'unavailable';
    return await this.agents.compact(id, { ...(instructions === undefined ? {} : { instructions }), state: async () => await this.handoff(id) });
  }

  // compact once the context passes the threshold; while the Conductor works it refuses as busy, and
  // the next change tries again
  private async compactWhenFull(): Promise<void> {
    // ignore changes already queued at shutdown
    if (this.closed || this.compacting || this.id === undefined || (this.agents.contextTokens(this.id) ?? 0) < compactAtTokens) return;
    if (this.compactFailedAt !== undefined && this.now() - this.compactFailedAt < compactRetryMs) return;
    this.compacting = true;
    try {
      const outcome = await this.compact();
      if (typeof outcome === 'object') {
        this.compactFailedAt = this.now();
        console.warn(`[conductor] compaction failed: ${outcome.refused}`);
      } else if (outcome === 'ok') this.compactFailedAt = undefined;
    } catch (error) {
      this.compactFailedAt = this.now();
      console.error('[conductor] compaction failed:', error);
    } finally { this.compacting = false; }
  }

  // one reconciliation at a time; a change during one runs another after it
  private keep(): Promise<void> {
    // ignore any callback already queued at shutdown
    if (this.closed) return Promise.resolve();
    if (this.running !== undefined) { this.again = true; return this.running; }
    this.running = (async () => {
      // finish the current reconciliation without starting another after shutdown
      do { this.again = false; await this.reconcile().catch(error => { console.error('[conductor]', error); }); } while (this.again && !this.closed);
    })().finally(() => { this.running = undefined; });
    return this.running;
  }

  private async reconcile(): Promise<void> {
    const config = this.config;
    const conductors = (await this.agents.agents()).filter(agent => agent.structured?.role === 'conductor');
    // the inventory may have resolved after shutdown
    if (this.closed) return;
    const targetKind = config?.kind as AgentKind | undefined;
    const kept = conductors.find(agent => agent.placeId === this.placeId && agent.kind === config?.kind);
    const replacing = kept === undefined || conductors.some(agent => agent !== kept);
    const sandboxed = config?.sandbox !== false;
    const disconnected = kept?.kind === 'codex' && kept.structured?.nativeHolderReconnect === true;
    const changingSandbox = kept !== undefined && (kept.sandboxed === true) !== sandboxed;
    // recovery must yield to cutover, mode changes and unavailable projects
    if (!disconnected || replacing || changingSandbox || config?.unavailable !== undefined) this.clearReconnectTimer();
    const sole = conductors.length === 1 ? conductors[0] : undefined;
    // a codex place move can qualify while the exact departing holder still owns its charge
    const predecessor = sole?.kind === 'codex' && sole.placeId !== undefined && sole !== kept ? { agentId: sole.id, placeId: sole.placeId } : undefined;
    // unavailable codex must not close pi or claude merely because configuration changed
    if (targetKind === 'codex' && replacing && (config?.unavailable !== undefined || await this.canReplace?.(targetKind, predecessor) !== true)) {
      // preserve normal service for the one retained owner while replacement is unavailable
      this.id = kept?.id ?? (conductors.length === 1 ? conductors[0]?.id : undefined);
      this.fingerprint = undefined;
      // project failures already have their own actionable startup notification
      if (config?.unavailable === undefined && !this.qualificationNotice) {
        this.qualificationNotice = true;
        this.notify({ kind: 'conductor', title: 'Codex Conductor could not start',
          body: 'Verify the private Codex installation, existing account and selected Allowed model, then restart the console. Any previous Conductor remains unchanged.',
          tag: 'conductor-codex-unavailable', url: '/' });
      }
      return;
    }
    // a successful admission permits a later distinct failure notification
    this.qualificationNotice = false;
    // include recovery because a proved exit can keep the same lifecycle label
    const fingerprint = `${sandboxed}\n${conductors.map(agent => `${agent.id} ${agent.placeId} ${agent.structured?.lifecycle} ${agent.sandboxed === true} ${agent.structured?.nativeHolderReconnect === true}`).join('\n')}`;
    if (fingerprint === this.fingerprint) return;
    this.fingerprint = fingerprint;
    // at most one, at the configured Project; any other is turned off
    this.id = config === undefined ? undefined : kept?.id;
    // every predecessor must confirm retirement before any successor can run
    for (const agent of conductors) {
      // the retained role does not need a cutover
      if (agent === kept) continue;
      const exact = requiresExactRetirement(agent.kind, config?.kind);
      const retired = await this.withMaintenanceAdmission(async () => await this.agents.close(agent.id,
        { retired: true, ...(exact ? { requireConductorRetirement: true as const } : {}) }));
      // admitted work can still refuse while the exact holder remains busy or unreconciled
      if (!retired.admitted || retired.value !== true) { this.fingerprint = undefined; return; }
    }
    if (config === undefined) return;
    const lifecycle = kept?.structured?.lifecycle;
    // an unavailable Project leaves it off: nothing is launched, and one still running (its holder
    // outlived a console restart) is stopped, its record and queue kept for when the Project is back
    if (config.unavailable !== undefined) {
      // one busy with an operation is stopped once that ends (its end is a change)
      if (kept !== undefined && !down(lifecycle)) {
        const stopped = await this.withMaintenanceAdmission(async () => await this.agents.stop(kept.id, `Its Project is unavailable: ${config.unavailable}`));
        // retry both maintenance refusal and an owner-level busy refusal
        if (!stopped.admitted || !stopped.value) this.fingerprint = undefined;
      }
      return;
    }
    const before = this.seen;
    // keep the last observed lifecycle while the retained holder is disconnected
    if (!disconnected) this.seen = lifecycle;
    // qualify and retire the retained idle owner without replacing its actor or thread
    if (changingSandbox) {
      const changed = await this.withMaintenanceAdmission(async () => await this.agents.setConductorSandbox(kept.id, sandboxed,
        kept.kind === 'codex' ? this.shutdown.signal : undefined));
      // a busy turn or an unproved replacement can be retried on the next observed change
      if (!changed.admitted || !changed.value) this.fingerprint = undefined;
      return;
    }
    // keep exact holder reattachment outside the crash restart budget
    if (disconnected) {
      // unrelated changes cannot bypass an already scheduled backoff
      if (this.reconnectTimer !== undefined) return;
      const attempt = new AbortController();
      this.reconnectAbort = attempt;
      try {
        // retry only the retained connection under the normal admission fence
        const result = await this.withMaintenanceAdmission(() => this.agents.recoverConductorConnection(kept.id,
          { signal: attempt.signal, sandboxed }));
        // the updated agent snapshot will reflect successful reconciliation
        if (result.admitted && result.value) return;
      } catch (error) { console.error('[conductor] reconnect failed:', error); }
      finally {
        // only the selected attempt may retire its cancellation handle
        if (this.reconnectAbort === attempt) this.reconnectAbort = undefined;
      }
      this.scheduleReconnect();
      return;
    }
    if (kept !== undefined && !down(lifecycle)) {
      // started again, as the operator resumed it: it is kept up once more
      if (this.stopped) { this.stopped = false; this.exits = []; }
      return;
    }
    if (this.stopped) return;
    // an exit seen happen counts (a launch that started nothing too); one found at console start is
    // relaunched without counting
    if (kept === undefined ? before === 'starting' : before !== undefined && !down(before)) {
      const now = this.now();
      this.exits = [...this.exits.filter(at => now - at < exitWindowMs), now];
      if (this.exits.length >= maxExits) {
        this.stopped = true;
        this.notify(kept === undefined
          ? { kind: 'conductor', title: 'The Conductor could not start', body: `It failed to start ${maxExits} times in ${exitWindowMs / 60_000} minutes. Check adapters.${config.kind} and restart the console.`, tag: 'conductor-stopped', url: '/' }
          : { kind: 'conductor', title: 'The Conductor stopped', body: `It exited ${maxExits} times in ${exitWindowMs / 60_000} minutes and stays down until you resume it. Prompts to it keep queueing.`, tag: 'conductor-stopped', url: `/#agent=${encodeURIComponent(kept.id)}` });
        return;
      }
    }
    const place = kept === undefined ? await this.place() : undefined;
    const started = await this.withMaintenanceAdmission(async () => {
      // launch a missing Conductor or restart the retained exited one
      if (place !== undefined) return await this.agents.launch(place, config.kind,
        { sandboxed, role: 'conductor', ...(config.kind === 'codex' ? { signal: this.shutdown.signal } : {}) });
      // a retained role keeps its existing restart route and shutdown lifetime
      if (kept === undefined) return undefined;
      return kept.kind === 'codex' ? await this.agents.restart(kept.id, { signal: this.shutdown.signal })
        : await this.agents.restart(kept.id);
    });
    // leave reconciliation due when maintenance refused the lifecycle effect
    if (!started.admitted) { this.fingerprint = undefined; return; }
    this.seen = 'starting';
    // what this did is reconciled afresh, even if it changed nothing
    this.fingerprint = undefined;
  }
}
