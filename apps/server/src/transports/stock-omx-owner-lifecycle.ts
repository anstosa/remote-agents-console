import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isAbsolute, join } from 'node:path';
import type { NativeCodexHostEvidence, NativeCodexMetadataClient, NativeCodexProcessInspection } from '../adapters/native-codex-host-evidence.js';
import type { NativeStockOmxProcessSpec } from '../adapters/native-codex-launch.js';
import type { Place } from '../places/places.js';
import { CodexLineClient } from './codex.js';
import {
  createStockOmxFork,
  type StockOmxForkCreatorIdentity,
  type StockOmxForkCreatorRetirement,
  type StockOmxForkReceipt,
} from './stock-omx-activation.js';
import type { StockOmxConversationRecord, StockOmxConversationStore, StockOmxConversationStoreSnapshot, StockOmxForkCreatorHolder, StockOmxRetirementProof } from './stock-omx-conversation-store.js';
import {
  createStockOmxRetirementProof,
  decodeStockOmxHolderEndpoint,
  retireStockOmxForkCreator,
  retireStockOmxHolder,
  StockOmxHolderRetirementError,
  type StockOmxHolderEndpoint,
} from './stock-omx-holder-control.js';
import type { StockOmxHostCapture } from './stock-omx-host-capture.js';
import {
  stockOmxActiveContainmentDigest,
  type StockOmxHostAttemptRetirementEvidence,
  type StockOmxOwnerHostBaseline,
  type StockOmxOwnerReceipt,
  type StockOmxProcessEvidence,
  type StockOmxVerifiedProcessExitReceipt,
} from './stock-omx-owner.js';
import type { StockOmxOwnerLifecycle } from './stock-omx-provider.js';
import { connectHolder, type HolderHello, type LineChannel, type StockOmxForkBoundary } from './structured.js';
import type { HolderRef, HolderWindows } from './structured-agents.js';
import { acquireStockOmxAttemptController, inspectStockOmxLaunchAttempt, revokeStockOmxLaunchAttempt, stockOmxActiveReceiptBinding, validateStockOmxLaunchAttempt, type StockOmxLaunchAttempt, type StockOmxLaunchAttemptSnapshot } from './stock-omx-launch-attempt.js';
import { isUnissuedStockOmxAttempt } from './stock-omx-attempt-pool.js';

const defaultRequestTimeoutMs = 15_000;

type StockConnection = Readonly<{ holder: HolderRef; connected: { channel: LineChannel; hello: HolderHello } }>;
type ForkClient = Pick<NativeCodexMetadataClient, 'request' | 'notify' | 'close'>;
type PendingOwner = Readonly<{
  rootPath: string;
  endpoint: StockOmxHolderEndpoint;
  holder: HolderRef;
  baseline: StockOmxOwnerHostBaseline;
}>;
export type StockOmxOwnerLifecycleDependencies = Readonly<{
  windows: HolderWindows;
  store: Pick<StockOmxConversationStore, 'snapshot' | 'recordRetirement' | 'stageForkCreator' | 'armForkEffect' | 'recordForkResult'>;
  evidence: Pick<NativeCodexHostEvidence, 'inspectStockOmxChild'>;
  capture: Pick<StockOmxHostCapture, 'baseline' | 'exited'> & Readonly<{
    preparePointer?: (root: StockOmxConversationRecord, workspace: string, attempt: StockOmxLaunchAttempt, wrapperProgram: string) => Promise<boolean>;
    inspectAttempt?: (attempt: StockOmxLaunchAttempt) => Promise<StockOmxLaunchAttemptSnapshot | undefined>;
    retirePreparedAttempt?: (attempt: StockOmxLaunchAttempt) => Promise<StockOmxHostAttemptRetirementEvidence>;
  }>;
  specFor(rootPath: string, place: Place): NativeStockOmxProcessSpec;
  connect?: typeof connectHolder;
  client?: (channel: LineChannel, failed: () => void) => ForkClient;
  retireCreator?: typeof retireStockOmxForkCreator;
  retireOwner?: typeof retireStockOmxHolder;
  retirementProof?: typeof createStockOmxRetirementProof;
  requestTimeoutMs?: number;
}>;

// reduce full host process evidence to the exact public birth accepted by holder retirement
function publicProcess(value: StockOmxProcessEvidence): StockOmxOwnerReceipt['wrapper'] {
  return { pid: value.pid, startTime: value.startTime, bootId: value.bootId, uid: value.uid };
}

// require the detailed absent or stable-reuse shape retained by the host verifier
function exactExitedBirth(
  exit: StockOmxVerifiedProcessExitReceipt['wrapper'],
  expected: StockOmxOwnerReceipt['wrapper'],
): boolean {
  // the receipt cannot redirect the old selector to another stored birth
  if (!isDeepStrictEqual(exit.expected, expected)) return false;
  // absence carries no replacement process identity
  if (exit.state === 'absent') return exit.observed === undefined;
  const replacement = exit.observed;
  // reuse requires the same numeric pid and a different boot-qualified start
  if (exit.state !== 'reused' || replacement === undefined || replacement.pid !== expected.pid
      || !/^\d+$/u.test(replacement.startTime)
      || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(replacement.bootId)
      || !Number.isSafeInteger(replacement.uid) || replacement.uid < 0) return false;
  return replacement.bootId !== expected.bootId || replacement.startTime !== expected.startTime;
}

// convert one independently verified host-exit receipt into the store's bounded owner proof
function processExitRetirementProof(
  exit: StockOmxVerifiedProcessExitReceipt,
  root: StockOmxConversationRecord,
  now = new Date(),
): StockOmxRetirementProof {
  const owner = root.owner;
  const census = exit.census;
  // the legacy reboot proof is still required when no contained owner exists
  const bootChanged = census.state === 'boot-changed' && census.expectedBootId === owner?.wrapper.bootId
    && census.currentBootId !== undefined && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(census.currentBootId)
    && census.currentBootId !== owner?.wrapper.bootId && census.remaining === undefined
    && (exit.wrapper.state !== 'reused' || exit.wrapper.observed?.bootId === census.currentBootId)
    && (exit.child.state !== 'reused' || exit.child.observed?.bootId === census.currentBootId);
  const contained = exit.containment;
  // same-boot retirement is possible only through the exact committed namespace receipt
  const containedExit = owner?.containment !== undefined && root.launchAttempt !== undefined && root.containmentDigest !== undefined
    && contained !== undefined && contained.gate === 'started' && isDeepStrictEqual(contained.attempt, root.launchAttempt)
    && isDeepStrictEqual(contained.attempt, owner.containment.attempt) && isDeepStrictEqual(contained.active, owner.containment.active)
    && stockOmxActiveContainmentDigest(contained.active) === root.containmentDigest
    && ['absent', 'reused'].includes(contained.monitorState) && ['absent', 'reused'].includes(contained.namespaceInitState);
  // every host selector and retained birth must still be the exact committed record
  if (root.phase !== 'committed' || owner === null || exit.schema !== 'rac-stock-omx-verified-process-exit/v1'
      || exit.ownerId !== owner.ownerId || exit.threadId !== owner.threadId
      || exit.rootPath !== root.rootPath || !isDeepStrictEqual(exit.rootIdentity, root.rootIdentity)
      || !exactExitedBirth(exit.wrapper, owner.wrapper)
      || !exactExitedBirth(exit.child, owner.child)
      || (!bootChanged && !containedExit) || census.expectedBootId !== owner.wrapper.bootId
      || census.sessionId !== owner.wrapper.pid || census.processGroupId !== owner.wrapper.pid
      || exit.history.startIndex !== owner.history.startIndex
      || exit.history.reconciledIndex !== owner.history.reconciledIndex
      || !Number.isSafeInteger(root.generation) || root.generation < 1 || Number.isNaN(now.getTime())) {
    throw new Error('Stock OMX verified process-exit proof is invalid');
  }
  return {
    schema: 'rac-stock-omx-retirement-proof/v1', proofId: `retirement-${randomUUID()}`,
    threadId: owner.threadId, rootId: root.rootId, recordGeneration: root.generation,
    ownerId: owner.ownerId, wrapper: structuredClone(owner.wrapper), child: structuredClone(owner.child),
    basis: 'verified-process-exit', retiredAt: now.toISOString(),
  };
}

// bind one preLaunch pointer and independently captured process pair to its holder close identity
function creatorIdentity(baseline: StockOmxOwnerHostBaseline): StockOmxForkCreatorIdentity {
  return {
    stateRoot: baseline.stateRoot, ownerId: baseline.before.value.session_id,
    wrapper: publicProcess(baseline.wrapper), child: publicProcess(baseline.child),
  };
}

// compare the stable fields that identify one exact holder across persisted and live copies
function sameHolder(left: HolderRef, right: HolderRef): boolean {
  return left.agentId === right.agentId && left.socket === right.socket && left.pane === right.pane
    && left.tmuxSocket === right.tmuxSocket && left.host === right.host
    && left.pid === right.pid && left.startTime === right.startTime
    && isDeepStrictEqual(left.stockOmxHolder, right.stockOmxHolder);
}

// limit one native request without manufacturing a response after the deadline
async function bounded<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('stock OMX lifecycle request timed out')), timeoutMs); }),
    ]);
  } finally {
    // a settled request no longer owns its deadline
    if (timer !== undefined) clearTimeout(timer);
  }
}

// provide the minimal no-callback app-server client used only by the no-model fork creator
function defaultForkClient(channel: LineChannel, failed: () => void): ForkClient {
  const client = new CodexLineClient(channel, {
    // fork creation never answers or grants an app-server callback
    request: failed,
    notification: () => {},
    failed: () => failed(),
  });
  return { request: (method, params) => client.request(method, params), notify: (method, params) => client.notify(method, params), close: () => client.close() };
}

/** RAC-owned exact holder lifecycle for opt-in stock OMX. It is inert until supplied to the provider. */
export class StockOmxOwnerLifecycleService implements StockOmxOwnerLifecycle {
  private readonly connect: typeof connectHolder;
  private readonly createClient: (channel: LineChannel, failed: () => void) => ForkClient;
  private readonly retireCreator: typeof retireStockOmxForkCreator;
  private readonly retireOwner: typeof retireStockOmxHolder;
  private readonly createRetirementProof: typeof createStockOmxRetirementProof;
  private readonly requestTimeoutMs: number;
  private readonly pending = new Map<string, PendingOwner>();
  private readonly attemptControllers = new Map<string, { readonly attempt: StockOmxLaunchAttempt; readonly release: () => Promise<void>; retiring?: true; publication?: Promise<boolean> }>();

  // retain only fixed typed collaborators and one bounded RPC deadline
  constructor(private readonly dependencies: StockOmxOwnerLifecycleDependencies) {
    this.connect = dependencies.connect ?? connectHolder;
    this.createClient = dependencies.client ?? defaultForkClient;
    this.retireCreator = dependencies.retireCreator ?? retireStockOmxForkCreator;
    this.retireOwner = dependencies.retireOwner ?? retireStockOmxHolder;
    this.createRetirementProof = dependencies.retirementProof ?? createStockOmxRetirementProof;
    this.requestTimeoutMs = dependencies.requestTimeoutMs ?? defaultRequestTimeoutMs;
    // an unbounded or zero timeout could leave a fork creator holding native writer authority
    if (!Number.isSafeInteger(this.requestTimeoutMs) || this.requestTimeoutMs < 100 || this.requestTimeoutMs > 60_000) {
      throw new RangeError('stock OMX owner lifecycle timeout is invalid');
    }
  }

  // reserve the holder endpoint and kernel controller lease before the durable conversation claim
  async reserve(place: Place, agentId: string, spec: NativeStockOmxProcessSpec): Promise<StockOmxLaunchAttempt | undefined> {
    const attempt = await this.dependencies.windows.reserveStockOmxAttempt?.(place, agentId, spec.stockOmx.stateRoot);
    if (attempt === undefined || attempt.agentId !== agentId || attempt.endpoint.stateRoot !== spec.stockOmx.stateRoot) return undefined;
    const release = await acquireStockOmxAttemptController(attempt);
    if (release === undefined) return undefined;
    this.attemptControllers.set(attempt.attemptId, { attempt, release });
    return attempt;
  }

  // transfer recovery to a host-owned lease and reacquire the exact claim before starting a holder
  async prepareForLaunch(root: StockOmxConversationRecord, place: Place, spec: NativeStockOmxProcessSpec, attempt: StockOmxLaunchAttempt): Promise<boolean> {
    // no process or native effect may precede this exact armed preparation
    const current = async (): Promise<boolean> => {
      const held = this.attemptControllers.get(attempt.attemptId);
      if (held === undefined || held.retiring || !isDeepStrictEqual(held.attempt, attempt) || root.phase !== 'prepared' || root.owner !== null
          || root.claimedBy !== attempt.claimId || !isDeepStrictEqual(root.launchAttempt, attempt)
          || attempt.endpoint.stateRoot !== join(root.rootPath, '.omx', 'state')
          || spec.stockOmx.omxRoot !== root.rootPath || spec.stockOmx.stateRoot !== attempt.endpoint.stateRoot) return false;
      const snapshot = await this.dependencies.store.snapshot();
      return isDeepStrictEqual(snapshot.records.find(record => record.reservationId === root.reservationId), root)
        && await validateStockOmxLaunchAttempt(attempt) === 'armed';
    };
    try {
      // the host helper must acquire its own kernel lease before any remote mutation
      if (!await current() || this.dependencies.capture.preparePointer === undefined) return false;
      const held = this.attemptControllers.get(attempt.attemptId)!;
      this.attemptControllers.delete(attempt.attemptId);
      await held.release();
      let prepared = false;
      try {
        prepared = await this.dependencies.capture.preparePointer(root, place.home, attempt, spec.stockOmx.wrapperProgram);
      } catch { /* a remote deadline cannot release a lease still held by the helper */ }
      const release = await acquireStockOmxAttemptController(attempt);
      // a surviving helper or competing controller must keep this launch closed
      if (release === undefined) return false;
      if (this.attemptControllers.has(attempt.attemptId)) { await release(); return false; }
      this.attemptControllers.set(attempt.attemptId, { attempt, release });
      return prepared && await current();
    } catch { return false; }
  }

  // accept at most one owner publication while this exact launch still holds its lease
  async publishForAttempt(attempt: StockOmxLaunchAttempt, publish: () => Promise<boolean>): Promise<boolean> {
    const held = this.attemptControllers.get(attempt.attemptId);
    // late bootstrap callbacks have no write authority after close begins
    if (held === undefined || held.retiring || held.publication !== undefined || !isDeepStrictEqual(held.attempt, attempt)) return false;
    // register the pending write before running it so retirement cannot overtake it
    held.publication = Promise.resolve().then(() => held.retiring ? false : publish());
    return await held.publication;
  }

  // release only this exact controller lease and revoke a never-started reservation
  async releaseAttempt(attempt: StockOmxLaunchAttempt): Promise<void> {
    const held = this.attemptControllers.get(attempt.attemptId);
    if (held === undefined || !isDeepStrictEqual(held.attempt, attempt)) return;
    // a pending owner write remains protected until it settles
    held.retiring = true;
    await held.publication?.catch(() => false);
    // a concurrent releaser may already have consumed this entry
    if (this.attemptControllers.get(attempt.attemptId) !== held) return;
    this.attemptControllers.delete(attempt.attemptId);
    try {
      // a delayed shell cannot start a writer once the controller abandons its armed attempt
      if (await validateStockOmxLaunchAttempt(attempt) === 'armed') {
        const unused = await isUnissuedStockOmxAttempt(attempt).catch(() => false);
        const snapshot = unused ? await this.dependencies.store.snapshot().catch(() => undefined) : undefined;
        // a proven unreferenced allocation has no delayed command and remains available for exact retry
        const referenced = snapshot === undefined || snapshot.records.some(record => record.launchAttempt?.attemptId === attempt.attemptId
          || record.retiredPreparations?.some(item => item.attempt.attemptId === attempt.attemptId) === true
          || record.archivedOwners.some(item => item.launchAttempt?.attemptId === attempt.attemptId)
          || record.forkEffect?.creatorAttemptId === attempt.attemptId);
        if (!unused || referenced) await revokeStockOmxLaunchAttempt(attempt);
      }
    } finally {
      await held.release();
    }
  }

  // recover only an exact prepared attempt whose previous controller no longer holds its kernel lease
  async recoverPrepared(root: StockOmxConversationRecord, _workspace: string, holder?: HolderRef): Promise<StockOmxLaunchAttemptSnapshot | undefined> {
    const attempt = root.launchAttempt;
    if (root.phase !== 'prepared' || root.owner !== null || attempt === undefined || root.claimedBy !== attempt.claimId) return undefined;
    const release = await acquireStockOmxAttemptController(attempt);
    if (release === undefined) return undefined;
    try {
      // the previous controller may have committed an owner before releasing this lease
      const selected = (await this.dependencies.store.snapshot()).records.find(record => record.reservationId === root.reservationId);
      if (!isDeepStrictEqual(selected, root)) return undefined;
      const gate = await validateStockOmxLaunchAttempt(attempt);
      // retain the window service receiver when recovering its exact pane route
      const cleanupRoute = async (snapshot: StockOmxLaunchAttemptSnapshot): Promise<boolean> => {
        const route = snapshot.holderRoute;
        // attempts interrupted before route publication own no durable pane cleanup coordinate
        if (route === undefined) return true;
        const windows = this.dependencies.windows;
        // a retained route cannot be discarded when its exact tagged pane cannot be addressed
        return windows.closeStockOmxAttemptRoute !== undefined && await windows.closeStockOmxAttemptRoute(attempt, route);
      };
      // no model or writer can pass a durably revoked pre-start gate
      if (gate === 'armed') {
        const revoked = await revokeStockOmxLaunchAttempt(attempt);
        return await cleanupRoute(revoked) ? revoked : undefined;
      }
      if (gate === 'revoked') {
        const revoked = await inspectStockOmxLaunchAttempt(attempt);
        return await cleanupRoute(revoked) ? revoked : undefined;
      }
      const forkOffset = root.operation !== 'fork' || root.forkEffect === undefined ? undefined
        : root.forkEffect.phase === 'intent' ? 0 : root.forkEffect.phase === 'armed' ? 1 : 2;
      const exactRouting = holder?.stockOmx !== undefined && holder.stockOmx.rootId === root.rootId
        && holder.stockOmx.rootPath === root.rootPath && holder.stockOmx.reservationId === root.reservationId
        && (forkOffset === undefined ? holder.stockOmx.generation === root.generation
          : holder.stockOmx.generation + forkOffset === root.generation
            && isDeepStrictEqual(root.forkEffect?.creatorHolder, holder));
      // validate any supplied staged holder before host observation or containment retirement
      if (holder !== undefined && (holder.host !== true || holder.nativeOmx !== undefined || holder.agentId !== attempt.agentId
          || !isDeepStrictEqual(holder.stockOmxAttempt, attempt) || !isDeepStrictEqual(holder.stockOmxHolder, attempt.endpoint)
          || !exactRouting)) return undefined;
      const observed = await this.dependencies.capture.inspectAttempt?.(attempt);
      if (observed === undefined || !isDeepStrictEqual(observed.attempt, attempt)) return undefined;
      const terminal = new Set(['absent', 'reused', 'boot-changed']);
      // process selectors live in the host namespace, not the server container's /proc
      const snapshot = terminal.has(observed.monitorState ?? '') && terminal.has(observed.namespaceInitState ?? '')
        ? observed : (await this.dependencies.capture.retirePreparedAttempt?.(attempt))?.snapshot;
      // only the exact independently terminal namespace permits removal of its pane
      if (snapshot === undefined || !isDeepStrictEqual(snapshot.attempt, attempt)
          || !terminal.has(snapshot.monitorState ?? '') || !terminal.has(snapshot.namespaceInitState ?? '')) return undefined;
      if (holder !== undefined) {
        // a staged holder retains the original exact cleanup branch
        await this.dependencies.windows.closeHolder(holder);
        // same-process recovery releases only the terminal holder's cached baseline
        if (this.pendingOwner(holder, root) !== undefined) this.pending.delete(attempt.endpoint.generation);
      } else {
        // without a staged HolderRef, only the pre-respawn route plus terminal kernel proof may clean the pane
        if (snapshot.holderRoute === undefined || !await cleanupRoute(snapshot)) return undefined;
      }
      return snapshot;
    } finally {
      await release();
    }
  }

  // launch and freeze one exact stock wrapper, child, pointer, endpoint and data controller
  async open(place: Place, agentId: string, spec: NativeStockOmxProcessSpec, attempt?: StockOmxLaunchAttempt): Promise<StockConnection | undefined> {
    let holder: HolderRef | undefined;
    let connected: StockConnection['connected'] | undefined;
    let baseline: StockOmxOwnerHostBaseline | undefined;
    try {
      // only the derived generated state root may select holder lifecycle control
      if (!isAbsolute(spec.stockOmx.omxRoot) || spec.stockOmx.stateRoot !== join(spec.stockOmx.omxRoot, '.omx', 'state')) return undefined;
      // a contained holder can only consume its pre-existing leased attempt
      if (attempt !== undefined && (!isDeepStrictEqual(this.attemptControllers.get(attempt.attemptId)?.attempt, attempt) || attempt.agentId !== agentId || attempt.endpoint.stateRoot !== spec.stockOmx.stateRoot)) return undefined;
      holder = await this.dependencies.windows.openHolderWindow(place, agentId, {
        kind: 'omx', program: spec.program, args: [...spec.args], env: { ...spec.env },
        ...(spec.setup === undefined ? {} : { setup: spec.setup }), stockOmxHolder: { stateRoot: spec.stockOmx.stateRoot, ...(attempt === undefined ? {} : { attempt, spec }) },
      });
      // patched OMX authority and a local or unverified holder can never become stock lifecycle state
      if (holder?.host !== true || holder.nativeOmx !== undefined || holder.stockOmxHolder === undefined
          || decodeStockOmxHolderEndpoint(holder.stockOmxHolder).stateRoot !== spec.stockOmx.stateRoot
          || attempt !== undefined && (!isDeepStrictEqual(holder.stockOmxAttempt, attempt) || !isDeepStrictEqual(holder.stockOmxHolder, attempt.endpoint))
          || !await this.dependencies.windows.holderRunning(holder)) return undefined;
      connected = await this.connect(holder.socket);
      // process evidence starts from one immutable wrapper birth reported by the source holder
      if (connected === undefined || connected.hello.pid <= 1 || connected.hello.startTime === undefined || !/^\d+$/u.test(connected.hello.startTime)) return undefined;
      const process = await this.dependencies.evidence.inspectStockOmxChild(connected.hello, spec.stockOmx);
      baseline = await this.captureBaseline(place, spec, connected.hello, process, attempt);
      const retained = { ...holder, pid: connected.hello.pid, startTime: connected.hello.startTime };
      // holder hello, host process inspection and preLaunch evidence must identify the same wrapper
      if (baseline.wrapper.pid !== retained.pid || baseline.wrapper.startTime !== retained.startTime) return undefined;
      const endpoint = decodeStockOmxHolderEndpoint(retained.stockOmxHolder);
      const previous = this.pending.get(endpoint.generation);
      // a generation cannot be rebound to another holder or root
      if (previous !== undefined && (!sameHolder(previous.holder, retained) || previous.rootPath !== spec.stockOmx.omxRoot)) return undefined;
      this.pending.set(endpoint.generation, { rootPath: spec.stockOmx.omxRoot, endpoint, holder: retained, baseline });
      return { holder: retained, connected };
    } catch {
      return undefined;
    } finally {
      // a partially proved launch cannot keep a hidden native writer when open refuses it
      if (holder !== undefined && (connected === undefined || baseline === undefined || !this.pending.has(holder.stockOmxHolder?.generation ?? ''))) {
        connected?.channel.close();
        // exact preLaunch evidence permits the same graceful EOF before removing the tagged pane
        if (baseline !== undefined && holder.stockOmxHolder !== undefined) {
          await this.retireCreator(decodeStockOmxHolderEndpoint(holder.stockOmxHolder), creatorIdentity(baseline)).catch(() => undefined);
        }
        await this.dependencies.windows.closeHolder(holder);
      }
    }
  }

  // reconnect only the exact surviving persisted holder generation and cursor
  async attach(holder: HolderRef, signal?: AbortSignal): Promise<StockConnection['connected'] | undefined> {
    try {
      // an expired provider cannot race a newer controller to the data socket
      if (signal?.aborted === true) return undefined;
      const endpoint = holder.stockOmxHolder === undefined ? undefined : decodeStockOmxHolderEndpoint(holder.stockOmxHolder);
      // both persisted wrapper identity fields and the host holder proof are mandatory
      if (holder.host !== true || holder.nativeOmx !== undefined || endpoint === undefined
          || holder.pid === undefined || holder.pid <= 1 || holder.startTime === undefined || !/^\d+$/u.test(holder.startTime)
          || holder.stockOmx !== undefined && endpoint.stateRoot !== join(holder.stockOmx.rootPath, '.omx', 'state')
          || !await this.dependencies.windows.holderRunning(holder) || signal?.aborted) return undefined;
      const connected = await this.connect(holder.socket, { from: holder.read ?? 0, pauseUntilSubscribed: true, ...(signal === undefined ? {} : { signal }) });
      // a replacement process or stale data socket is never reattached
      if (signal?.aborted || connected?.hello.pid !== holder.pid || connected.hello.startTime !== holder.startTime) { connected?.channel.close(); return undefined; }
      return connected;
    } catch {
      return undefined;
    }
  }

  // retire an exact owner gracefully or recover verified exit before removing its dead pane
  async close(holder: HolderRef, root: StockOmxConversationRecord, workspace?: string): Promise<void> {
    let stage = 'durable_read';
    try {
      // a provisional contained owner cannot begin graceful eof while activation may still publish
      if (root.phase === 'prepared' && root.launchAttempt !== undefined) {
        const attempt = root.launchAttempt;
        const held = this.attemptControllers.get(attempt.attemptId);
        // a missing local lease requires the independent prepared recovery path
        if (held === undefined || !isDeepStrictEqual(held.attempt, attempt)) throw new Error('Stock OMX prepared close lease unavailable');
        held.retiring = true;
        await held.publication?.catch(() => false);
        const selected = (await this.dependencies.store.snapshot()).records.find(record => record.reservationId === root.reservationId);
        // an already committed owner cannot be retired through stale prepared authority
        if (this.attemptControllers.get(attempt.attemptId) !== held || !isDeepStrictEqual(selected, root)) throw new Error('Stock OMX prepared close changed');
      }
      let durable = await this.durableRetirement(root);
      // a retained proof skips EOF retries after an interrupted pane cleanup
      if (durable === undefined) {
        stage = 'holder_retire';
        let receipt: StockOmxForkCreatorRetirement | undefined;
        let failure: StockOmxHolderRetirementError | undefined;
        try { receipt = await this.retire(holder, root); }
        catch (error) {
          // preserve independent exit recovery after a classified holder refusal
          if (!(error instanceof StockOmxHolderRetirementError)) throw error;
          failure = error;
        }
        // graceful retirement already persisted its proof and removed the exact pane
        if (receipt !== undefined) return;
        stage = 'verified_exit';
        // invalid routing never acquires recovery authority merely because EOF was refused
        if (this.retirementEndpoint(holder, root) !== undefined) durable = await this.retired(root, workspace);
        // no boolean or process disappearance alone substitutes for independently verified exit
        if (durable === undefined) {
          stage = 'receipt_unproved';
          throw failure ?? new StockOmxHolderRetirementError('shutdown_incomplete');
        }
      }
      // a durable proof authorizes cleanup only for the same retained wrapper birth
      if (holder.pid !== durable.wrapper.pid || holder.startTime !== durable.wrapper.startTime) {
        throw new StockOmxHolderRetirementError('process_identity_changed');
      }
      // a recovered durable proof also retires any same-process provisional cache entry
      if (holder.stockOmxHolder !== undefined) this.pending.delete(decodeStockOmxHolderEndpoint(holder.stockOmxHolder).generation);
      stage = 'pane_removal';
      await this.dependencies.windows.closeHolder(holder);
    } catch (error) {
      console.warn(`[native stock OMX close] ${stage}`);
      // storage failures retain the same recovery record and a fixed public reason
      throw StockOmxHolderRetirementError.fromStorage(error) ?? error;
    } finally {
      // an abandoned provisional controller must not indefinitely hold a recoverable launch lease
      if (root.launchAttempt !== undefined) {
        try { await this.releaseAttempt(root.launchAttempt); } catch (error) {
          console.warn('[native stock OMX close] attempt_release');
          throw StockOmxHolderRetirementError.fromStorage(error) ?? error;
        }
      }
    }
  }

  // recover a committed hard crash only from an exact host exit receipt, then publish it durably
  async retired(root: StockOmxConversationRecord, workspace?: string): Promise<StockOmxRetirementProof | undefined> {
    const durable = await this.durableRetirement(root);
    // an already published proof is the sole restart authority and needs no new host observation
    if (durable !== undefined) return durable;
    // old provider call sites and invalid workspaces fail closed for hard-crash recovery
    if (workspace === undefined || !isAbsolute(workspace) || root.phase !== 'committed' || root.owner === null) return undefined;
    const snapshot = await this.dependencies.store.snapshot();
    const current = this.storedRecord(snapshot, root);
    // host capture never runs for a replaced, removed, or generation-shifted record
    if (current === undefined || current.owner === null) return undefined;
    let exit: StockOmxVerifiedProcessExitReceipt | undefined;
    try {
      exit = await this.dependencies.capture.exited({
        receipt: current.owner, rootPath: current.rootPath, rootIdentity: current.rootIdentity,
        stateRoot: join(current.rootPath, '.omx', 'state'), workspace, uid: current.rootIdentity.uid,
      });
    } catch {
      return undefined;
    }
    // alive, changed, or ambiguous host state never becomes a retirement basis
    if (exit === undefined) return undefined;
    const proof = processExitRetirementProof(exit, current);
    try {
      await this.persistRetirement(current, proof);
    } catch (error) {
      const concurrent = await this.durableRetirement(current);
      // another exact CAS publisher may have completed the same owner retirement first
      if (concurrent !== undefined) return concurrent;
      throw error;
    }
    return await this.durableRetirement(current);
  }

  // create one native fork in a separate wrapper and retire it before returning its child lineage
  async forkCreator(place: Place, root: StockOmxConversationRecord, boundary: StockOmxForkBoundary): Promise<StockOmxForkReceipt | undefined> {
    // fork reservations are ownerless and already bound to their source conversation
    if (root.phase !== 'prepared' || root.operation !== 'fork' || root.owner !== null
        || root.threadId !== null || root.forkSource?.threadId !== boundary.sourceThreadId
        || root.forkEffect?.sourceThreadId !== boundary.sourceThreadId || root.forkEffect.lastTurnId !== boundary.lastTurnId
        || root.forkEffect.phase !== 'intent' || !isAbsolute(root.rootPath)) return undefined;
    const spec = this.dependencies.specFor(root.rootPath, place);
    // a spec callback may not redirect the store-generated fork root
    if (spec.stockOmx.omxRoot !== root.rootPath || spec.stockOmx.stateRoot !== join(root.rootPath, '.omx', 'state')) return undefined;
    // a contained fork creator owes the same prepared-pointer gate as an ordinary successor
    if (root.launchAttempt !== undefined && !await this.prepareForLaunch(root, place, spec, root.launchAttempt)) return undefined;
    const opened = root.launchAttempt === undefined ? await this.open(place, `fork-${root.rootId.slice('root-'.length)}`, spec) : await this.open(place, `fork-${root.rootId.slice('root-'.length)}`, spec, root.launchAttempt);
    if (opened === undefined) return undefined;
    const endpoint = decodeStockOmxHolderEndpoint(opened.holder.stockOmxHolder);
    const pending = this.pending.get(endpoint.generation);
    // the same open call must have retained the exact preLaunch identity
    if (pending === undefined || !sameHolder(pending.holder, opened.holder) || pending.rootPath !== root.rootPath) {
      opened.connected.channel.close();
      await this.dependencies.windows.closeHolder(opened.holder);
      return undefined;
    }
    let failed = false;
    let closed = false;
    let current = root;
    let creatorStaged = false;
    let retirement: StockOmxForkCreatorRetirement | undefined;
    const client = this.createClient(opened.connected.channel, () => { failed = true; });
    // close the protocol first, then consume the one-shot EOF receipt exactly once
    const closeCreator = async (): Promise<StockOmxForkCreatorRetirement | undefined> => {
      // repeated finally paths return the first exact outcome without another control action
      if (closed) return retirement;
      closed = true;
      client.close();
      retirement = await this.retirePrepared(opened.holder, current, pending);
      return retirement;
    };
    // publish the exact holder route immediately after open so initialization cannot widen the recovery gap
    const stageCreator = async (): Promise<boolean> => {
      // uncontained diagnostics have no durable attempt and retain their existing lifecycle
      if (current.launchAttempt === undefined) return true;
      if (creatorStaged) return true;
      const holder = opened.holder;
      // incomplete host routing data cannot become durable pane cleanup authority
      if (holder.host !== true || holder.tmuxSocket === undefined || holder.pid === undefined
          || holder.startTime === undefined || holder.stockOmxHolder === undefined
          || holder.stockOmxAttempt === undefined) return false;
      const creatorHolder: StockOmxForkCreatorHolder = {
        agentId: holder.agentId, socket: holder.socket, pane: holder.pane, tmuxSocket: holder.tmuxSocket,
        host: true, pid: holder.pid, startTime: holder.startTime,
        stockOmxHolder: holder.stockOmxHolder, stockOmxAttempt: holder.stockOmxAttempt,
        stockOmx: {
          schema: 'rac-stock-omx-holder/v1', rootId: current.rootId, rootPath: current.rootPath,
          reservationId: current.reservationId, generation: current.generation + 1,
        },
      };
      const snapshot = await this.dependencies.store.snapshot();
      // stage only the exact current journal and creator generation
      const retained = snapshot.records.find(record => record.reservationId === current.reservationId);
      if (retained?.generation !== current.generation || !isDeepStrictEqual(retained.forkEffect, current.forkEffect)) return false;
      const staged = await this.dependencies.store.stageForkCreator({
        reservationId: current.reservationId, effectId: current.forkEffect!.effectId, creatorHolder,
        expectedGeneration: current.generation, expectedRevision: snapshot.revision,
      });
      current = staged.record;
      creatorStaged = true;
      return true;
    };
    try {
      // no native initialization is admitted until cleanup authority is durable
      if (!await stageCreator()) return undefined;
      const initialized = await bounded(client.request('initialize', {
        clientInfo: { name: 'remote-agent-console', title: 'Remote Agent Console', version: '1.0.0' },
        capabilities: { experimentalApi: true, requestAttestation: false },
      }), this.requestTimeoutMs);
      // a protocol failure or non-object initialization cannot authorize a lineage mutation
      if (failed || typeof initialized !== 'object' || initialized === null || Array.isArray(initialized)) return undefined;
      client.notify('initialized');
      const identity = creatorIdentity(pending.baseline);
      return await createStockOmxFork(boundary, place.home, {
        identity,
        request: async (method, params) => {
          const result = await bounded(client.request(method, params), this.requestTimeoutMs);
          // callbacks and protocol failure invalidate even a response-shaped fork
          if (failed) throw new Error('Stock OMX fork creator protocol failed');
          return result;
        },
        stage: stageCreator,
        arm: async baselineThreadIds => {
          const snapshot = await this.dependencies.store.snapshot();
          // arm only the exact still-claimed creator generation selected at entry
          const retained = snapshot.records.find(record => record.reservationId === current.reservationId);
          if (retained?.generation !== current.generation || !isDeepStrictEqual(retained.forkEffect, current.forkEffect)) return false;
          const armed = await this.dependencies.store.armForkEffect({
            reservationId: current.reservationId, effectId: current.forkEffect!.effectId,
            baselineThreadIds, expectedGeneration: current.generation, expectedRevision: snapshot.revision,
          });
          current = armed.record;
          return true;
        },
        persist: async receipt => {
          const snapshot = await this.dependencies.store.snapshot();
          // a changed claim or journal cannot consume this creator's response
          const retained = snapshot.records.find(record => record.reservationId === current.reservationId);
          if (retained?.generation !== current.generation || !isDeepStrictEqual(retained.forkEffect, current.forkEffect)) return false;
          const recorded = await this.dependencies.store.recordForkResult({
            reservationId: current.reservationId, effectId: current.forkEffect!.effectId,
            childThreadId: receipt.childThreadId, expectedGeneration: current.generation,
            expectedRevision: snapshot.revision,
          });
          current = recorded.record;
          return true;
        },
        close: closeCreator,
      });
    } finally {
      // initialize and validation failures still owe exact graceful retirement
      if (!closed) await closeCreator();
    }
  }

  // capture the preLaunch owner only after independent wrapper and child process inspection
  private async captureBaseline(
    place: Place,
    spec: NativeStockOmxProcessSpec,
    hello: HolderHello,
    process: NativeCodexProcessInspection,
    attempt?: StockOmxLaunchAttempt,
  ): Promise<StockOmxOwnerHostBaseline> {
    const stock = process.stockOmx;
    // the evidence collector must bind its native child to this exact wrapper and root
    if (stock === undefined || stock.root !== spec.stockOmx.omxRoot || stock.wrapperPid !== hello.pid
        || stock.wrapperStartTime !== hello.startTime || process.runtime.pid <= 1 || !/^\d+$/u.test(process.runtime.startTime)) {
      throw new Error('Stock OMX preLaunch process identity is unavailable');
    }
    const containment = attempt === undefined ? undefined : await stockOmxActiveReceiptBinding(attempt);
    return await this.dependencies.capture.baseline({
      stateRoot: spec.stockOmx.stateRoot, workspace: place.home,
      wrapperPid: stock.wrapperPid, wrapperStartTime: stock.wrapperStartTime,
      childPid: process.runtime.pid, childStartTime: process.runtime.startTime,
      ...(containment === undefined ? {} : { containment }),
    });
  }

  // validate one holder/root coordinate before any irreversible EOF action
  private pendingOwner(holder: HolderRef, root: StockOmxConversationRecord): PendingOwner | undefined {
    let endpoint: StockOmxHolderEndpoint;
    try { endpoint = decodeStockOmxHolderEndpoint(holder.stockOmxHolder); } catch { return undefined; }
    const pending = this.pending.get(endpoint.generation);
    // a root, endpoint or persisted holder change cannot consume another generation
    if (!isAbsolute(root.rootPath) || endpoint.stateRoot !== join(root.rootPath, '.omx', 'state')
        || pending === undefined || pending.rootPath !== root.rootPath
        || !sameHolder(pending.holder, holder) || !isDeepStrictEqual(pending.endpoint, endpoint)) return undefined;
    return pending;
  }

  // bind both graceful retirement and crash recovery to the same exact holder and root
  private retirementEndpoint(holder: HolderRef, root: StockOmxConversationRecord): StockOmxHolderEndpoint | undefined {
    const endpoint = holder.stockOmxHolder === undefined ? undefined : decodeStockOmxHolderEndpoint(holder.stockOmxHolder);
    // stale routing cannot consume a newer generation or another root's exit proof
    if (endpoint === undefined || endpoint.stateRoot !== join(root.rootPath, '.omx', 'state')
        || holder.stockOmx !== undefined && (holder.stockOmx.rootId !== root.rootId
          || holder.stockOmx.rootPath !== root.rootPath || holder.stockOmx.reservationId !== root.reservationId
          || holder.stockOmx.generation !== root.generation)) return undefined;
    // a committed owner must still identify the holder's retained wrapper birth
    if (root.phase === 'committed' && root.owner !== null
        && (holder.pid !== root.owner.wrapper.pid || holder.startTime !== root.owner.wrapper.startTime)) return undefined;
    return endpoint;
  }

  // consume graceful holder retirement and retain proof only for a committed owner
  private async retire(holder: HolderRef, root: StockOmxConversationRecord): Promise<StockOmxForkCreatorRetirement | undefined> {
    const pending = this.pendingOwner(holder, root);
    const endpoint = this.retirementEndpoint(holder, root);
    // prepared roots still require the original frozen preLaunch baseline
    if (endpoint === undefined) throw new StockOmxHolderRetirementError('process_identity_changed');
    let receipt: StockOmxForkCreatorRetirement | undefined;
    if (root.phase === 'committed' && root.owner !== null) {
      try { receipt = await this.retireOwner(endpoint, root.owner); } catch (error) {
        console.warn('[native stock OMX close] holder_control');
        throw error;
      }
      // publish the exact proof through the store's owner/generation and global revision CAS
      if (receipt !== undefined) {
        const proof = this.createRetirementProof(receipt, root.owner, { rootId: root.rootId, generation: root.generation });
        try { await this.persistRetirement(root, proof); } catch (error) {
          console.warn('[native stock OMX close] proof_persist');
          throw error;
        }
      }
    } else {
      // no owner receipt exists before activation or for the dedicated fork creator
      if (root.phase !== 'prepared' || root.owner !== null || pending === undefined) return undefined;
      receipt = await this.retireCreator(endpoint, creatorIdentity(pending.baseline));
    }
    // an unproved close leaves its exact pane and endpoint available for diagnosis
    if (receipt === undefined) return undefined;
    this.pending.delete(endpoint.generation);
    try { await this.dependencies.windows.closeHolder(holder); } catch (error) {
      console.warn('[native stock OMX close] pane_removal');
      throw error;
    }
    return receipt;
  }

  // retire the already matched prepared creator without manufacturing a conversation owner
  private async retirePrepared(
    holder: HolderRef,
    root: StockOmxConversationRecord,
    pending: PendingOwner,
  ): Promise<StockOmxForkCreatorRetirement | undefined> {
    // an identity supplied from another generation never reaches the control socket
    if (this.pendingOwner(holder, root) !== pending) return undefined;
    return await this.retire(holder, root);
  }

  // resolve the same committed root and owner inside one immutable store snapshot
  private storedRecord(
    snapshot: StockOmxConversationStoreSnapshot,
    root: StockOmxConversationRecord,
  ): StockOmxConversationRecord | undefined {
    const current = snapshot.records.find(record => record.rootId === root.rootId);
    // every routing and owner coordinate must remain the selected committed generation
    if (current?.phase !== 'committed' || current.rootPath !== root.rootPath
        || current.reservationId !== root.reservationId || current.generation !== root.generation
        || !isDeepStrictEqual(current.rootIdentity, root.rootIdentity)
        || !isDeepStrictEqual(current.owner, root.owner)) return undefined;
    return current;
  }

  // publish one exact proof with bounded reread recovery for revision movement or ambiguous writes
  private async persistRetirement(root: StockOmxConversationRecord, proof: StockOmxRetirementProof): Promise<void> {
    let failure: unknown;
    // unrelated store mutations may move the global revision while this root remains unchanged
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const snapshot = await this.dependencies.store.snapshot();
      const current = this.storedRecord(snapshot, root);
      // owner or generation drift can never be repaired by retry
      if (current === undefined || current.owner === null) throw new Error('Stock OMX durable retirement owner changed');
      // a prior ambiguous write is successful only when the complete normalized proof agrees
      if (current.retirement != null) {
        if (isDeepStrictEqual(current.retirement, proof)) return;
        throw new Error('Stock OMX durable retirement proof changed');
      }
      try {
        const recorded = await this.dependencies.store.recordRetirement({
          threadId: current.owner.threadId, expectedGeneration: current.generation,
          expectedRevision: snapshot.revision, retirement: proof,
        });
        // the CAS result itself must still be the selected owner and proof
        if (this.storedRecord({ ...snapshot, records: [recorded.record] }, root) === undefined
            || !isDeepStrictEqual(recorded.record.retirement, proof)) {
          throw new Error('Stock OMX durable retirement publication changed');
        }
        return;
      } catch (error) {
        failure = error;
      }
    }
    // no unproved write outcome is promoted after the fixed recovery budget
    throw failure instanceof Error ? failure : new Error('Stock OMX durable retirement publication failed');
  }

  // reread the store-owned proof and bind it to the caller's exact owner generation
  private async durableRetirement(root: StockOmxConversationRecord): Promise<StockOmxRetirementProof | undefined> {
    // prepared roots have no active owner whose retirement can be consumed
    if (root.phase !== 'committed' || root.owner === null) return undefined;
    const snapshot = await this.dependencies.store.snapshot();
    const current = this.storedRecord(snapshot, root);
    // root replacement, generation drift and owner drift fail closed across process restarts
    if (current?.retirement == null) return undefined;
    return structuredClone(current.retirement);
  }
}
