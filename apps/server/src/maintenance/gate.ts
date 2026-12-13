import { createHash, randomBytes } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { chmod, lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const schemaVersion = 1 as const;
const maximumStateBytes = 1024 * 1024;
// match queued prompt storage's 500 scopes and 50 rows per scope
const maximumQueueEntries = 25_000;
const digestPattern = /^[a-f0-9]{64}$/u;
const tokenPattern = /^[A-Za-z0-9_-]{32}$/u;
const promptIdPattern = /^[A-Za-z0-9_-]{12,64}$/u;

export type MaintenanceGatePhase = 'open' | 'draining' | 'closed';
export type MaintenanceQueueEntry = Readonly<{ scope: string; promptId: string }>;
export type MaintenanceGateRefusalReason =
  | 'maintenance_state_unavailable'
  | 'maintenance_transitioning'
  | 'maintenance_draining'
  | 'maintenance_closed'
  | 'maintenance_invalid_controller'
  | 'maintenance_epoch_stale'
  | 'maintenance_controller_changed'
  | 'maintenance_leases_active'
  | 'maintenance_queue_invalid'
  | 'maintenance_queue_freeze_pending'
  | 'maintenance_queue_not_frozen'
  | 'maintenance_queue_already_frozen'
  | 'maintenance_dispatch_busy'
  | 'maintenance_proof_invalid'
  | 'maintenance_replacement_detected'
  | 'maintenance_receipt_stale';

export type MaintenanceGateRefusal = Readonly<{ ok: false; reason: MaintenanceGateRefusalReason }>;
export type MaintenanceGateLease = Readonly<{
  ok: true;
  kind: 'admission' | 'dispatch' | 'settlement';
  queue?: MaintenanceQueueEntry;
  release(): boolean;
}>;
export type MaintenanceGateEntry = MaintenanceGateLease | MaintenanceGateRefusal;
export type MaintenanceGateOperation<T> = Readonly<{ ok: true; value: T }> | MaintenanceGateRefusal;
export type MaintenanceGateSnapshot = Readonly<{
  version: 1;
  phase: MaintenanceGatePhase;
  revision: number;
  activeAdmissions: number;
  activeDispatches: number;
  activeSettlements: number;
  transitioning: boolean;
  epoch?: string;
  queueDigest?: string;
  reason?: 'maintenance_state_unavailable';
}>;
export type MaintenanceCloseProof = Readonly<{ settledProofDigest: string; holderProofDigest: string }>;
export type MaintenanceVerifiedReceipt = MaintenanceCloseProof & Readonly<{ closeReceipt: string; deploymentProofDigest: string }>;

type FrozenQueue = Readonly<{ digest: string; entries: readonly MaintenanceQueueEntry[] }>;
type OpenState = Readonly<{ version: 1; phase: 'open'; revision: number }>;
type DrainingState = Readonly<{ version: 1; phase: 'draining'; revision: number; epoch: string; controllerDigest: string; queue?: FrozenQueue }>;
type ClosedState = Readonly<{
  version: 1;
  phase: 'closed';
  revision: number;
  epoch: string;
  controllerDigest: string;
  queue: FrozenQueue;
  settledProofDigest: string;
  holderProofDigest: string;
  closeReceipt: string;
}>;
type StoredState = OpenState | DrainingState | ClosedState;
type LeaseRecord = Readonly<{ kind: MaintenanceGateLease['kind']; queueKey?: string }>;
type LeaseAcquisition = Readonly<{ lease: MaintenanceGateLease; token: symbol }>;

/** hash one private identity without retaining its source bytes */
function privateDigest(domain: string, value: string): string {
  return createHash('sha256').update(`${domain}\0${value}`).digest('hex');
}

/** validate one caller identity supplied by an authenticated owner */
function controllerDigest(identity: string): string | undefined {
  return typeof identity === 'string' && identity.length > 0 && identity.length <= 4_096 && !identity.includes('\0')
    ? privateDigest('rac-maintenance-controller-v1', identity)
    : undefined;
}

/** validate one opaque proof digest */
function validDigest(value: string): boolean {
  return digestPattern.test(value);
}

/** compare exact object keys without accepting schema extensions */
function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return keys.length === wanted.length && keys.every((key, index) => key === wanted[index]);
}

/** validate one queue identity without inspecting prompt content */
function validQueueEntry(value: unknown): value is MaintenanceQueueEntry {
  // reject non-record queue identities
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return exactKeys(entry, ['scope', 'promptId'])
    && typeof entry.scope === 'string' && entry.scope.length > 0 && entry.scope.length <= 4_096 && !entry.scope.includes('\0')
    && typeof entry.promptId === 'string' && promptIdPattern.test(entry.promptId);
}

/** form one collision-free in-memory queue key */
function queueKey(entry: MaintenanceQueueEntry): string {
  return `${entry.scope.length}:${entry.scope}${entry.promptId}`;
}

/** normalize queue evidence before hashing or persistence */
function normalizeQueue(entries: readonly MaintenanceQueueEntry[]): FrozenQueue | undefined {
  // enforce storage bounds and canonical fields
  if (!Array.isArray(entries) || entries.length > maximumQueueEntries || entries.some(entry => !validQueueEntry(entry))) return undefined;
  const sorted = entries.map(entry => ({ scope: entry.scope, promptId: entry.promptId })).sort((left, right) => left.scope.localeCompare(right.scope) || left.promptId.localeCompare(right.promptId));
  const keys = new Set(sorted.map(queueKey));
  // reject ambiguous repeated identities
  if (keys.size !== sorted.length) return undefined;
  return { digest: privateDigest('rac-maintenance-queue-v1', JSON.stringify(sorted)), entries: sorted };
}

/** validate one frozen queue snapshot and its digest */
function parseFrozenQueue(value: unknown): FrozenQueue | undefined {
  // reject non-record queue snapshots
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const queue = value as Record<string, unknown>;
  // reject schema extensions and malformed entries
  if (!exactKeys(queue, ['digest', 'entries']) || typeof queue.digest !== 'string' || !Array.isArray(queue.entries)) return undefined;
  const normalized = normalizeQueue(queue.entries as MaintenanceQueueEntry[]);
  return normalized?.digest === queue.digest ? normalized : undefined;
}

/** reject malformed or future persisted state rather than guessing */
function parseState(value: unknown): StoredState | undefined {
  // reject non-record state
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const state = value as Record<string, unknown>;
  // reject future or invalid revisions
  if (state.version !== schemaVersion || !Number.isSafeInteger(state.revision) || (state.revision as number) < 0) return undefined;
  // accept only the exact open schema
  if (state.phase === 'open') return exactKeys(state, ['version', 'phase', 'revision']) ? state as OpenState : undefined;
  // validate the exact draining schema
  if (state.phase === 'draining') {
    const expected = state.queue === undefined ? ['version', 'phase', 'revision', 'epoch', 'controllerDigest'] : ['version', 'phase', 'revision', 'epoch', 'controllerDigest', 'queue'];
    // reject malformed drain authority
    if (!exactKeys(state, expected) || typeof state.epoch !== 'string' || !tokenPattern.test(state.epoch) || typeof state.controllerDigest !== 'string' || !validDigest(state.controllerDigest)) return undefined;
    const queue = state.queue === undefined ? undefined : parseFrozenQueue(state.queue);
    // reject malformed frozen queue evidence
    if (state.queue !== undefined && queue === undefined) return undefined;
    return { version: 1, phase: 'draining', revision: state.revision as number, epoch: state.epoch, controllerDigest: state.controllerDigest, ...(queue === undefined ? {} : { queue }) };
  }
  // validate the exact closed schema
  if (state.phase === 'closed') {
    // reject malformed closure evidence
    if (!exactKeys(state, ['version', 'phase', 'revision', 'epoch', 'controllerDigest', 'queue', 'settledProofDigest', 'holderProofDigest', 'closeReceipt'])
      || typeof state.epoch !== 'string' || !tokenPattern.test(state.epoch)
      || typeof state.controllerDigest !== 'string' || !validDigest(state.controllerDigest)
      || typeof state.settledProofDigest !== 'string' || !validDigest(state.settledProofDigest)
      || typeof state.holderProofDigest !== 'string' || !validDigest(state.holderProofDigest)
      || typeof state.closeReceipt !== 'string' || !tokenPattern.test(state.closeReceipt)) return undefined;
    const queue = parseFrozenQueue(state.queue);
    // require a canonical frozen queue
    if (queue === undefined) return undefined;
    return { version: 1, phase: 'closed', revision: state.revision as number, epoch: state.epoch, controllerDigest: state.controllerDigest, queue, settledProofDigest: state.settledProofDigest, holderProofDigest: state.holderProofDigest, closeReceipt: state.closeReceipt };
  }
  return undefined;
}

/** create a fixed refusal without exposing controller or filesystem state */
function refusal(reason: MaintenanceGateRefusalReason): MaintenanceGateRefusal {
  return { ok: false, reason };
}

/** persist one single-service owner's narrow maintenance epoch across replacement */
export class MaintenanceGate {
  private readonly leases = new Map<symbol, LeaseRecord>();
  private readonly dispatchKeys = new Set<string>();
  private readonly admissionContext = new AsyncLocalStorage<symbol>();
  private readonly dispatchReceipts = new WeakMap<MaintenanceGateLease, { token: symbol; key: string }>();
  private readonly settlementContext = new AsyncLocalStorage<symbol>();
  private mutation = Promise.resolve();
  private pendingTransitions = 0;
  private stateUnavailable = false;

  private constructor(private readonly file: string, private state: StoredState) {}

  /** load exact persisted state or initialize one private open record */
  static async load(file: string): Promise<MaintenanceGate> {
    const fallback = new MaintenanceGate(file, {
      version: 1,
      phase: 'closed',
      revision: 0,
      epoch: randomBytes(24).toString('base64url'),
      controllerDigest: privateDigest('rac-maintenance-unavailable-v1', file),
      queue: normalizeQueue([])!,
      settledProofDigest: privateDigest('rac-maintenance-unavailable-settled-v1', file),
      holderProofDigest: privateDigest('rac-maintenance-unavailable-holder-v1', file),
      closeReceipt: randomBytes(24).toString('base64url'),
    });
    try {
      const status = await lstat(file).catch(error => {
        // only absence permits initialization
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      });
      // initialize a new private open record
      if (status === undefined) {
        const gate = new MaintenanceGate(file, { version: 1, phase: 'open', revision: 0 });
        await gate.persist(gate.state);
        return gate;
      }
      // reject insecure or oversized persisted state
      if (!status.isFile() || status.isSymbolicLink() || (status.mode & 0o777) !== 0o600 || status.size > maximumStateBytes) return fallback.failClosed();
      const serialized = await readFile(file, 'utf8');
      // enforce the byte bound after reading too
      if (Buffer.byteLength(serialized) > maximumStateBytes) return fallback.failClosed();
      const parsed = parseState(JSON.parse(serialized));
      return parsed === undefined ? fallback.failClosed() : new MaintenanceGate(file, parsed);
    } catch {
      return fallback.failClosed();
    }
  }

  /** expose only operator-safe phase and lease counts */
  snapshot(): MaintenanceGateSnapshot {
    const activeAdmissions = [...this.leases.values()].filter(lease => lease.kind === 'admission').length;
    const activeDispatches = [...this.leases.values()].filter(lease => lease.kind === 'dispatch').length;
    const activeSettlements = this.leases.size - activeAdmissions - activeDispatches;
    return {
      version: 1,
      phase: this.stateUnavailable ? 'closed' : this.state.phase,
      revision: this.state.revision,
      activeAdmissions,
      activeDispatches,
      activeSettlements,
      transitioning: this.pendingTransitions > 0,
      ...(this.stateUnavailable || this.state.phase === 'open' ? {} : { epoch: this.state.epoch }),
      ...(this.stateUnavailable || this.state.phase === 'open' || this.state.queue === undefined ? {} : { queueDigest: this.state.queue.digest }),
      ...(this.stateUnavailable ? { reason: 'maintenance_state_unavailable' as const } : {}),
    };
  }

  /** admit one effect only before draining starts */
  enterAdmission(): MaintenanceGateEntry {
    const acquisition = this.acquireAdmission();
    return acquisition.ok ? acquisition.value.lease : acquisition;
  }

  /** run one admitted effect and safely reuse its exact live lease in nested calls */
  async withAdmission<T>(operation: () => T | Promise<T>): Promise<MaintenanceGateOperation<T>> {
    const inherited = this.admissionContext.getStore();
    // reuse is valid only while the exact parent admission remains live
    if (inherited !== undefined && this.leases.get(inherited)?.kind === 'admission') {
      const nested = this.lease({ kind: 'admission' });
      try {
        return await this.admissionContext.run(nested.token, async () => ({ ok: true as const, value: await operation() }));
      } finally {
        nested.lease.release();
      }
    }
    const acquisition = this.acquireAdmission();
    // a detached context must reacquire under the current phase
    if (!acquisition.ok) return acquisition;
    try {
      return await this.admissionContext.run(acquisition.value.token, async () => ({ ok: true as const, value: await operation() }));
    } finally {
      acquisition.value.lease.release();
    }
  }

  /** acquire one top-level admission with its private context token */
  private acquireAdmission(): Readonly<{ ok: true; value: LeaseAcquisition }> | MaintenanceGateRefusal {
    // unavailable storage grants no work
    if (this.stateUnavailable) return refusal('maintenance_state_unavailable');
    // transitions fence new admissions
    if (this.pendingTransitions > 0) return refusal('maintenance_transitioning');
    // draining grants no fresh admissions
    if (this.state.phase === 'draining') return refusal('maintenance_draining');
    // closed grants no work
    if (this.state.phase === 'closed') return refusal('maintenance_closed');
    return { ok: true, value: this.lease({ kind: 'admission' }) };
  }

  /** admit delivery while open or for one exact frozen row during drain */
  enterDispatch(entry?: MaintenanceQueueEntry): MaintenanceGateEntry {
    // unavailable storage grants no delivery
    if (this.stateUnavailable) return refusal('maintenance_state_unavailable');
    // transitions fence new delivery
    if (this.pendingTransitions > 0) return refusal('maintenance_transitioning');
    // supplied queue identities are always canonical
    if (entry !== undefined && !validQueueEntry(entry)) return refusal('maintenance_queue_invalid');
    // closed grants no delivery
    if (this.state.phase === 'closed') return refusal('maintenance_closed');
    // drain delivery is limited to the frozen queue
    if (this.state.phase === 'draining') {
      // queue delivery waits for the exact freeze
      if (this.state.queue === undefined) return refusal('maintenance_queue_freeze_pending');
      // malformed identities cannot match frozen work
      if (entry === undefined || !validQueueEntry(entry)) return refusal('maintenance_queue_not_frozen');
      const key = queueKey(entry);
      // new queue rows cannot enter the drain
      if (!this.state.queue.entries.some(candidate => queueKey(candidate) === key)) return refusal('maintenance_queue_not_frozen');
      // one frozen row has one active delivery
      if (this.dispatchKeys.has(key)) return refusal('maintenance_dispatch_busy');
      return this.lease({ kind: 'dispatch', queueKey: key }, entry).lease;
    }
    return this.lease({ kind: 'dispatch' }, entry).lease;
  }

  // reuse only one exact live dispatch receipt for its queued operator effect
  async withDispatchAdmission<T>(receipt: MaintenanceGateLease, entry: MaintenanceQueueEntry, operation: () => Promise<T>): Promise<MaintenanceGateOperation<T>> {
    const owned = this.dispatchReceipts.get(receipt);
    // caller fields and copied or released receipts cannot authorize a reset
    if (this.stateUnavailable || this.state.phase === 'closed' || !validQueueEntry(entry) || owned === undefined || owned.key !== queueKey(entry) || this.leases.get(owned.token)?.kind !== 'dispatch') return refusal('maintenance_queue_not_frozen');
    const nested = this.lease({ kind: 'admission' });
    try {
      return await this.admissionContext.run(nested.token, async () => ({ ok: true as const, value: await operation() }));
    } finally { nested.lease.release(); }
  }

  /** settle pre-existing work without granting ordinary admission */
  enterSettlement(): MaintenanceGateEntry {
    const acquisition = this.acquireSettlement();
    return acquisition.ok ? acquisition.value.lease : acquisition;
  }

  /** keep a single exact lease across an awaited compound settlement */
  async withSettlement<T>(operation: () => Promise<T>): Promise<MaintenanceGateOperation<T>> {
    const acquisition = this.acquireSettlement();
    // an unavailable gate never enters the settlement effect
    if (!acquisition.ok) return acquisition;
    try {
      return await this.settlementContext.run(acquisition.value.token, async () => ({ ok: true as const, value: await operation() }));
    } finally {
      acquisition.value.lease.release();
    }
  }

  /** distinguish this effect's live settlement from unrelated or released leases */
  hasSettlement(): boolean {
    const token = this.settlementContext.getStore();
    return token !== undefined && this.leases.get(token)?.kind === 'settlement';
  }

  /** issue the lease only while settlement is allowed */
  private acquireSettlement(): MaintenanceGateOperation<LeaseAcquisition> {
    // unavailable storage grants no settlement
    if (this.stateUnavailable) return refusal('maintenance_state_unavailable');
    // transitions fence new settlement
    if (this.pendingTransitions > 0) return refusal('maintenance_transitioning');
    // closed grants no settlement
    if (this.state.phase === 'closed') return refusal('maintenance_closed');
    return { ok: true, value: this.lease({ kind: 'settlement' }) };
  }

  /** begin one durable drain bound to the validated controller */
  async beginDrain(identity: string): Promise<Readonly<{ ok: true; epoch: string }> | MaintenanceGateRefusal> {
    return await this.transition(async () => {
      // unavailable storage cannot start a drain
      if (this.stateUnavailable) return refusal('maintenance_state_unavailable');
      const owner = controllerDigest(identity);
      // invalid identities never bind an epoch
      if (owner === undefined) return refusal('maintenance_invalid_controller');
      // an active drain must finish or abort
      if (this.state.phase === 'draining') return refusal('maintenance_draining');
      // closed requires an exact release path
      if (this.state.phase === 'closed') return refusal('maintenance_closed');
      const epoch = randomBytes(24).toString('base64url');
      const next: DrainingState = { version: 1, phase: 'draining', revision: this.state.revision + 1, epoch, controllerDigest: owner };
      // failed persistence permanently fences this instance
      if (!await this.publish(next)) return refusal('maintenance_state_unavailable');
      return { ok: true as const, epoch };
    });
  }

  /** freeze exact pre-existing queue identities after every owner lease settles */
  async freezeQueue(epoch: string, identity: string, readQueue: () => readonly MaintenanceQueueEntry[] | Promise<readonly MaintenanceQueueEntry[]>): Promise<Readonly<{ ok: true; queueDigest: string }> | MaintenanceGateRefusal> {
    return await this.transition(async () => {
      const draining = this.draining(epoch, identity);
      // exact drain authority is required
      if (!draining.ok) return draining;
      // trusted reads wait for all admitted effects
      if (this.leases.size > 0) return refusal('maintenance_leases_active');
      let entries: readonly MaintenanceQueueEntry[];
      try {
        entries = await readQueue();
      } catch {
        return refusal('maintenance_queue_invalid');
      }
      const queue = normalizeQueue(entries);
      // reject malformed owner queue evidence
      if (queue === undefined) return refusal('maintenance_queue_invalid');
      // a frozen queue is immutable within its epoch
      if (draining.state.queue !== undefined) return draining.state.queue.digest === queue.digest ? { ok: true as const, queueDigest: queue.digest } : refusal('maintenance_queue_already_frozen');
      const next: DrainingState = { ...draining.state, revision: draining.state.revision + 1, queue };
      // failed persistence permanently fences this instance
      if (!await this.publish(next)) return refusal('maintenance_state_unavailable');
      return { ok: true as const, queueDigest: queue.digest };
    });
  }

  /** enter the closed epoch only with settled and holder proof */
  async close(epoch: string, identity: string, readProof: () => MaintenanceCloseProof | Promise<MaintenanceCloseProof>): Promise<Readonly<{ ok: true; closeReceipt: string }> | MaintenanceGateRefusal> {
    return await this.transition(async () => {
      const draining = this.draining(epoch, identity);
      // exact drain authority is required
      if (!draining.ok) return draining;
      // closing requires an immutable queue snapshot
      if (draining.state.queue === undefined) return refusal('maintenance_queue_freeze_pending');
      // trusted proof waits for all admitted effects
      if (this.leases.size > 0) return refusal('maintenance_leases_active');
      let proof: MaintenanceCloseProof;
      try {
        proof = await readProof();
      } catch {
        return refusal('maintenance_proof_invalid');
      }
      // both owner digests are mandatory
      if (!validDigest(proof.settledProofDigest) || !validDigest(proof.holderProofDigest)) return refusal('maintenance_proof_invalid');
      const closeReceipt = randomBytes(24).toString('base64url');
      const next: ClosedState = { version: 1, phase: 'closed', revision: draining.state.revision + 1, epoch, controllerDigest: draining.state.controllerDigest, queue: draining.state.queue, settledProofDigest: proof.settledProofDigest, holderProofDigest: proof.holderProofDigest, closeReceipt };
      // failed persistence permanently fences this instance
      if (!await this.publish(next)) return refusal('maintenance_state_unavailable');
      return { ok: true as const, closeReceipt };
    });
  }

  /** abort only the pre-replacement draining phase */
  async abortDrain(epoch: string, identity: string): Promise<Readonly<{ ok: true }> | MaintenanceGateRefusal> {
    return await this.transition(async () => {
      const draining = this.draining(epoch, identity);
      // exact drain authority is required
      if (!draining.ok) return draining;
      // abort waits for every admitted effect
      if (this.leases.size > 0) return refusal('maintenance_leases_active');
      const next: OpenState = { version: 1, phase: 'open', revision: draining.state.revision + 1 };
      // failed persistence permanently fences this instance
      if (!await this.publish(next)) return refusal('maintenance_state_unavailable');
      return { ok: true as const };
    });
  }

  /** reopen a closed epoch only when trusted inventory proves replacement never began */
  async abortClosedBeforeReplacement(epoch: string, identity: string, closeReceipt: string, validateNoReplacement: () => Promise<boolean>): Promise<Readonly<{ ok: true }> | MaintenanceGateRefusal> {
    return await this.transition(async () => {
      // unavailable storage cannot authorize abort
      if (this.stateUnavailable) return refusal('maintenance_state_unavailable');
      const owner = controllerDigest(identity);
      // invalid identities never authorize abort
      if (owner === undefined) return refusal('maintenance_invalid_controller');
      // only closed epochs use this abort path
      if (this.state.phase !== 'closed') return refusal(this.state.phase === 'draining' ? 'maintenance_draining' : 'maintenance_epoch_stale');
      // stale epochs cannot affect closure
      if (this.state.epoch !== epoch) return refusal('maintenance_epoch_stale');
      // controller changes fail closed
      if (this.state.controllerDigest !== owner) return refusal('maintenance_controller_changed');
      // the exact close receipt binds abort
      if (this.state.closeReceipt !== closeReceipt) return refusal('maintenance_receipt_stale');
      // inventory proof waits for all effects
      if (this.leases.size > 0) return refusal('maintenance_leases_active');
      let safeToAbort: boolean;
      try {
        safeToAbort = await validateNoReplacement();
      } catch {
        return refusal('maintenance_proof_invalid');
      }
      // any replacement evidence forbids abort
      if (!safeToAbort) return refusal('maintenance_replacement_detected');
      const next: OpenState = { version: 1, phase: 'open', revision: this.state.revision + 1 };
      // failed persistence permanently fences this instance
      if (!await this.publish(next)) return refusal('maintenance_state_unavailable');
      return { ok: true as const };
    });
  }

  /** release closed state only after exact post-replacement verification */
  async releaseClosed(epoch: string, identity: string, readVerifiedReceipt: () => MaintenanceVerifiedReceipt | Promise<MaintenanceVerifiedReceipt>): Promise<Readonly<{ ok: true }> | MaintenanceGateRefusal> {
    return await this.transition(async () => {
      // unavailable storage cannot authorize release
      if (this.stateUnavailable) return refusal('maintenance_state_unavailable');
      const owner = controllerDigest(identity);
      // invalid identities never authorize release
      if (owner === undefined) return refusal('maintenance_invalid_controller');
      // only closed epochs use verified release
      if (this.state.phase !== 'closed') return refusal(this.state.phase === 'draining' ? 'maintenance_draining' : 'maintenance_epoch_stale');
      // stale epochs cannot affect closure
      if (this.state.epoch !== epoch) return refusal('maintenance_epoch_stale');
      // controller changes fail closed
      if (this.state.controllerDigest !== owner) return refusal('maintenance_controller_changed');
      // verified release waits for all effects
      if (this.leases.size > 0) return refusal('maintenance_leases_active');
      let receipt: MaintenanceVerifiedReceipt;
      try {
        receipt = await readVerifiedReceipt();
      } catch {
        return refusal('maintenance_proof_invalid');
      }
      // exact close evidence binds verified release
      if (receipt.closeReceipt !== this.state.closeReceipt || receipt.settledProofDigest !== this.state.settledProofDigest || receipt.holderProofDigest !== this.state.holderProofDigest) return refusal('maintenance_receipt_stale');
      // deployment proof must be a digest
      if (!validDigest(receipt.deploymentProofDigest)) return refusal('maintenance_proof_invalid');
      const next: OpenState = { version: 1, phase: 'open', revision: this.state.revision + 1 };
      // failed persistence permanently fences this instance
      if (!await this.publish(next)) return refusal('maintenance_state_unavailable');
      return { ok: true as const };
    });
  }

  /** create one exact process-local lease */
  private lease(record: LeaseRecord, queue?: MaintenanceQueueEntry): LeaseAcquisition {
    const token = Symbol(record.kind);
    this.leases.set(token, record);
    // track exact frozen rows independently
    if (record.queueKey !== undefined) this.dispatchKeys.add(record.queueKey);
    let released = false;
    const lease: MaintenanceGateLease = {
      ok: true,
      kind: record.kind,
      ...(queue === undefined ? {} : { queue: { ...queue } }),
      release: () => {
        // release is exact and idempotent
        if (released || !this.leases.delete(token)) return false;
        released = true;
        // clear only this lease's frozen row
        if (record.queueKey !== undefined) this.dispatchKeys.delete(record.queueKey);
        return true;
      },
    };
    // capture queue identity privately rather than trusting the public receipt fields
    if (record.kind === 'dispatch' && queue !== undefined) this.dispatchReceipts.set(lease, { token, key: queueKey(queue) });
    return { lease, token };
  }

  /** validate an exact draining epoch and controller */
  private draining(epoch: string, identity: string): Readonly<{ ok: true; state: DrainingState }> | MaintenanceGateRefusal {
    // unavailable storage grants no authority
    if (this.stateUnavailable) return refusal('maintenance_state_unavailable');
    const owner = controllerDigest(identity);
    // invalid identities never authorize transition
    if (owner === undefined) return refusal('maintenance_invalid_controller');
    // closed epochs have separate exact paths
    if (this.state.phase === 'closed') return refusal('maintenance_closed');
    // only the current drain epoch is mutable
    if (this.state.phase !== 'draining' || this.state.epoch !== epoch) return refusal('maintenance_epoch_stale');
    // controller changes fail closed
    if (this.state.controllerDigest !== owner) return refusal('maintenance_controller_changed');
    return { ok: true, state: this.state };
  }

  /** serialize a durable transition and refuse new leases while it runs */
  private async transition<T>(operation: () => Promise<T>): Promise<T> {
    this.pendingTransitions += 1;
    const run = this.mutation.then(operation);
    this.mutation = run.then(() => undefined, () => undefined);
    try {
      return await run;
    } finally {
      this.pendingTransitions -= 1;
    }
  }

  /** publish one state or retain a permanent fail-closed process view */
  private async publish(next: StoredState): Promise<boolean> {
    try {
      await this.persist(next);
      this.state = next;
      return true;
    } catch {
      this.failClosed();
      return false;
    }
  }

  /** mark storage uncertainty without modifying its evidence */
  private failClosed(): this {
    this.stateUnavailable = true;
    return this;
  }

  /** atomically replace one private state record */
  private async persist(next: StoredState): Promise<void> {
    const directory = dirname(this.file);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = join(directory, `.maintenance-${randomBytes(12).toString('hex')}.tmp`);
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(temporary, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify(next)}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temporary, this.file);
      await chmod(this.file, 0o600);
      const parent = await open(directory, 'r');
      try { await parent.sync(); } finally { await parent.close(); }
    } finally {
      await handle?.close().catch(() => undefined);
      await unlink(temporary).catch(() => undefined);
    }
  }
}
