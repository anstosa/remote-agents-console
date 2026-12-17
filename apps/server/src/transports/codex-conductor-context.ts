import { createHash, randomUUID } from 'node:crypto';
import type { HandoffState } from '../conductor/service.js';
import type { CodexRpcId, CodexRpcNotification, CodexServerRequest } from './codex.js';
import { isObject } from './structured.js';

export const codexConductorContextSource = 'rac.console';
export const codexConductorRefreshRequest = 'thread/contextRefresh/request';
export const codexConductorRefreshApplied = 'thread/contextRefresh/applied';
export const codexConductorCachedReadback = 'thread/contextRefresh/readback';

const maxRows = 20;
const maxSnapshotBytes = 8 * 1024;
const maxRefreshesPerTurn = 64;
const maxCapturesInFlight = 2;
const agentId = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z0-9_-]{22}:%[0-9]{1,16})$/u;
const promptId = /^(?:[A-Za-z0-9_-]{24}|davo-[0-9a-f]{40})$/u;
const watchId = /^watch-[0-9a-f]{12}$/u;
const agentStates = new Set(['working', 'finished', 'question', 'live', 'starting', 'exited', 'failed']);
const watchKinds = new Set(['pull_request', 'process', 'review_requests', 'command']);

// use only server-generated identifiers and fixed enums in the developer source
export function codexConductorApplicationContext(state: HandoffState): string {
  const value = JSON.stringify({
    capturedAt: state.at.toISOString(),
    reminder: 'This is a snapshot. Check current console state before acting.',
    // omit model and worktree text from worker rows
    workers: boundedRows(state.workers, row => controlledId(row.id, agentId) && agentStates.has(row.state) ? { id: row.id, state: row.state } : undefined),
    // do not carry report or prompt bodies
    dispatches: boundedRows(state.dispatches, row => controlledId(row.promptId, promptId) && controlledId(row.to, agentId) && typeof row.delivered === 'boolean' ? { promptId: row.promptId, to: row.to, delivered: row.delivered } : undefined),
    // descriptions can come from model tool input
    watches: boundedRows(state.watches, row => controlledId(row.id, watchId) && watchKinds.has(row.kind) ? { id: row.id, kind: row.kind } : undefined),
    // keep legacy and structured agent ids without their worktree paths
    busy: boundedRows(state.busy, row => controlledId(row.id, agentId) && agentStates.has(row.state) ? { id: row.id, state: row.state } : undefined)
  });
  // refuse rather than deliver a partially serialized record
  if (Buffer.byteLength(value) > maxSnapshotBytes) throw new Error('Conductor context snapshot exceeds the bound');
  return value;
}

// do not coerce unexpected provider fields into an identifier
function controlledId(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && value.length <= 64 && pattern.test(value);
}

// bound processing as well as rendered rows and say how much is omitted
function boundedRows<T, U>(rows: readonly T[], project: (row: T) => U | undefined): { entries: U[]; omitted: number } {
  const entries: U[] = [];
  // do not scan arbitrarily large inventories looking for valid rows
  for (const row of rows.slice(0, maxRows)) {
    const entry = project(row);
    // only fully controlled rows reach this source
    if (entry !== undefined) entries.push(entry);
  }
  return { entries, omitted: rows.length - entries.length };
}

type WindowBinding = { threadId: string; windowId: string; sourceId: typeof codexConductorContextSource } & ({ turnId: string; reason?: never } | { turnId: null; reason: 'resume' });
export type CodexConductorRefreshResult = { generation: string; context: { kind: 'application'; value: string }; historicalContext?: { kind: 'untrusted'; value: string } };
type Refresh = WindowBinding & { requestId: CodexRpcId; request: CodexServerRequest; abort: AbortController; generation?: string; applied?: true;
  liveDigest?: string; historicalDigest?: string };
type Turn = { id: string | null; seen: Map<CodexRpcId, string>; windows: Set<string>; refresh?: Refresh };
// only a pre-write refusal may receive a bounded rpc error from the holder
type RequestOutcome = 'sent' | 'ignored' | 'refused' | 'write-uncertain';
type Options = {
  owner: symbol;
  conductorId: string;
  threadId: string;
  capture: (conductorId: string, signal: AbortSignal) => HandoffState | Promise<HandoffState>;
  respond: (request: CodexServerRequest, result: CodexConductorRefreshResult) => undefined;
  // the trusted journal supplies prepared historical data and a pre-dispatch generation when needed
  restoration?: (binding: Readonly<WindowBinding>, request: CodexServerRequest) =>
    { generation?: string; historicalContext?: { kind: 'untrusted'; value: string } }
    | Promise<{ generation?: string; historicalContext?: { kind: 'untrusted'; value: string } }>;
};

// bound opaque protocol identifiers without using them as owner authority
function nativeId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

// preserve the native request id type across the callback and receipt
function rpcId(value: unknown): value is CodexRpcId {
  return nativeId(value) || typeof value === 'number' && Number.isSafeInteger(value);
}

// project just the exact scope of the candidate protocol
function windowBinding(value: unknown): WindowBinding | undefined {
  // a partial or foreign source does not identify a RAC refresh
  if (!isObject(value) || !nativeId(value.threadId) || !nativeId(value.windowId) || value.sourceId !== codexConductorContextSource) return undefined;
  const common = { threadId: value.threadId, windowId: value.windowId, sourceId: codexConductorContextSource } as const;
  // cold restoration has no active turn and cannot masquerade as compaction
  if (value.turnId === null && value.reason === 'resume') return { ...common, turnId: null, reason: 'resume' };
  // the native compaction callback has no reason extension
  if (nativeId(value.turnId) && value.reason === undefined) return { ...common, turnId: value.turnId };
  return undefined;
}

/** candidate only: the holder must establish the owner and live turn outside RPC payloads */
export class CodexConductorContextRefresh {
  private closed = false;
  private turn?: Turn;
  private capturesInFlight = 0;
  private resumeStarted = false;
  private readonly options: Readonly<Options>;

  // one scope and writer for the lifetime of an exact verified connection
  constructor(options: Options) {
    this.options = { ...options };
  }

  // arm one cold restoration only after the owner has admitted exact native resume
  beginResume(owner: symbol): boolean {
    // a wire callback cannot create its own restoration phase
    if (!this.owns(owner) || this.resumeStarted || this.turn !== undefined) return false;
    this.resumeStarted = true;
    this.turn = { id: null, seen: new Map(), windows: new Set() };
    return true;
  }

  // accept turn transitions only from the already bound holder
  observeTurn(owner: symbol, turnId: string | undefined): boolean {
    // a repeated observation must not clear replay protection
    if (!this.owns(owner) || turnId !== undefined && !nativeId(turnId)) return false;
    // a pending cold restoration must apply before any new role turn
    if (this.turn?.id === null && this.turn.refresh?.applied !== true) return false;
    // only a new or retired native turn changes the latch
    if (this.turn?.id === turnId) return true;
    const previous = this.turn;
    this.turn = turnId === undefined ? undefined : { id: turnId, seen: new Map(), windows: new Set() };
    this.clear(previous);
    return true;
  }

  // claim an authenticated callback before capture and send only if still current
  async handleRequest(owner: symbol, request: CodexServerRequest): Promise<RequestOutcome> {
    // do not route other methods or connections through this controller
    if (request.method !== codexConductorRefreshRequest || !this.owns(owner)) return 'ignored';
    const turn = this.turn;
    const binding = windowBinding(request.params);
    // unrelated scope and stale turns cannot capture or change the latch
    if (binding === undefined || !rpcId(request.id) || turn === undefined || binding.threadId !== this.options.threadId || binding.turnId !== turn.id) return 'ignored';
    // identical callback replays must not send a second result
    if (turn.seen.get(request.id) === binding.windowId) return 'ignored';
    // mutated bindings and exhausted replay capacity clear current readiness
    if (turn.seen.has(request.id) || turn.windows.has(binding.windowId) || turn.seen.size >= maxRefreshesPerTurn) {
      this.clear(turn);
      return 'refused';
    }
    turn.seen.set(request.id, binding.windowId);
    turn.windows.add(binding.windowId);
    const previous = turn.refresh;
    const refresh: Refresh = { ...binding, requestId: request.id, request, abort: new AbortController() };
    turn.refresh = refresh;
    // a newer authenticated window immediately invalidates previous readiness
    previous?.abort.abort();
    // do not enqueue unlimited provider reads when a canceled read is uncooperative
    if (!this.current(turn, refresh) || this.capturesInFlight >= maxCapturesInFlight) {
      this.clear(turn, refresh);
      return 'refused';
    }
    this.capturesInFlight++;
    let writeAttempted = false;
    // never disclose provider or writer failures through context
    try {
      const restoration = this.options.restoration === undefined ? undefined
        : await this.options.restoration(Object.freeze({ ...binding }), refresh.request);
      // journal persistence may yield while this owner or window is retired
      if (!this.current(turn, refresh)) return 'ignored';
      const snapshot = await this.options.capture(this.options.conductorId, refresh.abort.signal);
      // a transition can happen while the provider is awaiting console state
      if (!this.current(turn, refresh)) return 'ignored';
      const value = codexConductorApplicationContext(snapshot);
      const generation = restoration?.generation ?? randomUUID();
      const historicalContext = restoration?.historicalContext;
      // malformed journal output cannot become role text or an unbounded source
      if (!nativeId(generation) || Buffer.byteLength(generation) > 128 || /[\x00-\x1f\x7f\p{Cs}]/u.test(generation)
        || historicalContext !== undefined && (historicalContext.kind !== 'untrusted' || typeof historicalContext.value !== 'string'
          || historicalContext.value.length === 0 || Buffer.byteLength(historicalContext.value) > 16 * 1024 || /[\u0000\p{Cs}]/u.test(historicalContext.value))) throw new Error('Conductor restoration unavailable');
      // send only the still-current claim
      if (!this.current(turn, refresh)) return 'ignored';
      writeAttempted = true;
      this.options.respond(refresh.request, { generation, context: { kind: 'application', value },
        ...(historicalContext === undefined ? {} : { historicalContext: { kind: 'untrusted', value: historicalContext.value } }) });
      // a writer can synchronously signal disconnect
      if (!this.current(turn, refresh)) return 'ignored';
      refresh.generation = generation;
      refresh.liveDigest = createHash('sha256').update(value).digest('hex');
      refresh.historicalDigest = historicalContext === undefined ? undefined : createHash('sha256').update(historicalContext.value).digest('hex');
      return 'sent';
    } catch {
      // retire an uncertain connection rather than attempting a second reply
      if (writeAttempted) {
        this.disconnect(owner);
        return 'write-uncertain';
      }
      // a superseded claim cannot send an error for the current window
      if (!this.current(turn, refresh)) return 'ignored';
      this.clear(turn, refresh);
      return 'refused';
    } finally {
      this.capturesInFlight--;
    }
  }

  // accept only the runtime's applied receipt, not generic request resolution
  handleApplied(owner: symbol, notification: CodexRpcNotification): boolean {
    const refresh = this.turn?.refresh;
    const params = notification.params;
    const binding = windowBinding(params);
    // correlate the complete sent generation within the same owner and window
    if (!this.owns(owner) || notification.method !== codexConductorRefreshApplied || refresh?.generation === undefined
      || refresh.applied === true || !isObject(params) || binding === undefined || params.requestId !== refresh.requestId
      || binding.threadId !== refresh.threadId || binding.turnId !== refresh.turnId || binding.reason !== refresh.reason || binding.windowId !== refresh.windowId
      || params.generation !== refresh.generation) return false;
    refresh.applied = true;
    return true;
  }

  // context readiness is not permission to execute a tool or dequeue a prompt
  appliedGeneration(owner: symbol, turnId: string | null, windowId: string): string | undefined {
    const refresh = this.turn?.refresh;
    return this.owns(owner) && refresh?.applied === true && refresh.turnId === turnId && refresh.windowId === windowId ? refresh.generation : undefined;
  }

  // disclose commitments only for bytes sent by this owner and positively applied in this exact window
  appliedDigests(owner: symbol, turnId: string | null, windowId: string): Readonly<{ liveDigest: string; historicalDigest?: string }> | undefined {
    const refresh = this.turn?.refresh;
    if (this.appliedGeneration(owner, turnId, windowId) === undefined || refresh?.liveDigest === undefined) return undefined;
    return Object.freeze({ liveDigest: refresh.liveDigest,
      ...(refresh.historicalDigest === undefined ? {} : { historicalDigest: refresh.historicalDigest }) });
  }

  // invalidate a failed or uncertain reply only for the exact observed request
  fail(owner: symbol, request: CodexServerRequest): boolean {
    const turn = this.turn;
    const refresh = turn?.refresh;
    // a stale failure cannot clear a new window
    if (!this.owns(owner) || turn === undefined || refresh?.request !== request) return false;
    this.clear(turn, refresh);
    return true;
  }

  // reconnect requires a newly verified binding and a new refresh
  disconnect(owner: symbol): void {
    // reconnect is never inferred from a payload or reused session id
    if (!this.owns(owner)) return;
    this.closed = true;
    const turn = this.turn;
    this.turn = undefined;
    this.clear(turn);
  }

  // compare the local owner token by identity, not by a wire claim
  private owns(owner: symbol): boolean {
    return !this.closed && owner === this.options.owner;
  }

  // exact object comparison fences an asynchronous completion
  private current(turn: Turn, refresh: Refresh): boolean {
    return this.turn === turn && turn.refresh === refresh;
  }

  // remove readiness before invoking cancellation listeners
  private clear(turn: Turn | undefined, expected?: Refresh): void {
    const refresh = turn?.refresh;
    // do not touch a replacement window after an earlier request fails
    if (turn === undefined || refresh === undefined || expected !== undefined && refresh !== expected) return;
    turn.refresh = undefined;
    refresh.abort.abort();
  }
}
