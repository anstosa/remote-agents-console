import { spawnSync } from 'node:child_process';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, opendirSync, readSync, realpathSync,
  readFileSync, renameSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { CodexConductorBirth } from './codex-conductor-containment.js';
import type { ActiveCodexConductorHolderRecord, CodexConductorNativeWrite } from './codex-conductor-holder.js';
import { takeCodexConductorControlAdmission, takeCodexConductorNativeSettlement, takeCodexConductorSidecarAdmission, type CodexConductorControlAdmission,
  type CodexConductorSidecarAdmission, type CodexConductorSidecarAdmissionProjection,
  type CodexConductorNativeSettlement, type CodexConductorNativeSettlementSource } from './codex-conductor-holder-control.js';
import { readCodexConductorControlPeer, type CodexConductorControlPeer } from './codex-conductor-control-socket.js';
import { snapshotCodexConductorHostSelf } from './codex-conductor-host-self.js';
import { codexConductorSidecarFrameHash, codexConductorSidecarMutation, codexConductorSidecarMutationSchema, codexConductorSidecarSettlementState,
  takeCodexConductorSidecarSettlement,
  type CodexConductorSidecarActorSource, type CodexConductorSidecarDispatch, type CodexConductorSidecarFrame,
  type CodexConductorSidecarMutation, type CodexConductorSidecarSettlement } from './codex-conductor-sidecar-control.js';

const filename = 'admission-head.json';
const stageName = '.admission-head.pending';
const maximumBytes = 128 * 1024;
const maximumGrants = 64;
const nativeCallbackWindow = 128;
const hostLockWait = '0.5';
const refused = 'Conductor admission head unavailable';
const domain = 'rac-conductor/admission-head/document/v5\0';
const maximumSidecarGrants = 32;
const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/u);
const placeId = z.string().min(1).max(4096).refine(value => Buffer.byteLength(value) <= 4096 && !/[\x00-\x1f\x7f\p{Cs}]/u.test(value));
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const decimal = z.string().regex(/^(?:0|[1-9]\d{0,19})$/u);
const counter = z.number().nonnegative().int().safe();
const revision = counter.positive();
const inode = z.object({ device: decimal, inode: decimal }).strict();
const directoryIdentity = inode.extend({ uid: counter }).strict();
const birth = z.object({ pid: z.number().int().min(2).max(0x7fff_ffff), startTime: z.string().regex(/^\d{1,24}$/u),
  bootId: z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u) }).strict();
const scopeSchema = z.object({ instanceId: id, ownerAgentId: id, placeId, projectId: id, holderId: id, generation: id,
  descriptorSha256: digest, evidenceSha256: digest, policySha256: digest, accountDigest: digest, catalogSha256: digest, selectionSha256: digest,
  selection: z.discriminatedUnion('method', [
    z.object({ method: z.literal('thread/start') }).strict(),
    z.object({ method: z.literal('thread/resume'), threadId: id }).strict(),
  ]),
}).strict();
const holderSchema = z.object({ owner: birth, native: birth, endpoint: inode, mountsSha256: digest }).strict();
const leaseSchema = z.object({ epoch: revision, cut: counter }).strict();
const anchorSchema = z.object({ rac: birth, lease: leaseSchema, slot: z.union([z.literal(0), z.literal(1)]) }).strict();
const bootProposalSchema = z.object({ rac: birth, lease: leaseSchema, headRevision: revision }).strict();
const grantInputSchema = z.object({
  method: z.string().regex(/^[A-Za-z][A-Za-z0-9_./:-]{0,159}$/u).nullable(),
  id: z.union([id, counter]), lineSha256: digest,
}).strict();
const refreshClaimSchema = z.object({ threadId: id, sourceId: z.literal('rac.console'), requestId: counter, windowId: id }).strict();
// only boot refreshes use this schema and can attest an intentionally absent history payload
const preparedRefreshSchema = refreshClaimSchema.extend({ generation: id, checkpointSha256: digest.nullable(), decisionSha256: digest }).strict();
const bootRefreshSchema = z.object({ observed: refreshClaimSchema, prepared: preparedRefreshSchema,
  reply: z.object({ requestId: counter, generation: id, lineSha256: digest }).strict() }).strict();
const grantSchema = grantInputSchema.omit({ lineSha256: true }).extend({ lineCommitment: digest, lease: leaseSchema, decisionSha256: digest,
  status: z.enum(['dispatch-unknown', 'spent']), refresh: preparedRefreshSchema.nullable() }).strict();
const selectionProofSchema = z.object({ threadId: id, receiptSha256: digest }).strict();
const settledCallbacksSchema = z.object({ highId: counter, ids: z.array(counter).max(nativeCallbackWindow + 1) }).strict();
const sidecarGrantSchema = codexConductorSidecarMutationSchema.omit({ requestSha256: true }).extend({ frameCommitment: digest,
  lease: leaseSchema, decisionSha256: digest, status: z.enum(['dispatch-unknown', 'spent']), helperInferenceCommitment: digest.optional() }).strict();
const retirementIdle = z.object({ headRevision: revision, frontier: counter }).strict();
const terminalSchema = z.object({ rac: birth, nonce: digest, idle: retirementIdle.optional() }).strict();
const stateSchema = z.object({
  schema: z.literal('rac-codex-conductor-admission-head/v5'), revision,
  scope: scopeSchema, directory: directoryIdentity.extend({ pathSha256: digest }), file: inode, rac: birth,
  phase: z.enum(['boot-selection', 'effects-released', 'held', 'retiring']),
  controller: z.enum(['detached', 'observer', 'active']),
  holder: holderSchema.nullable(), lease: leaseSchema.nullable(), activeAnchor: anchorSchema.nullable(), bootProposal: bootProposalSchema.nullable(),
  selected: selectionProofSchema.nullable(), grants: z.array(grantSchema).max(maximumGrants),
  requestGrantHigh: counter, nativeSettlementFrame: counter, settledCallbacks: settledCallbacksSchema.nullable(),
  sidecarGrants: z.array(sidecarGrantSchema).max(maximumSidecarGrants), sidecarRequestHigh: counter,
  terminal: terminalSchema.optional(),
}).strict();
const diskSchema = z.object({ state: stateSchema, mac: digest }).strict();
const metadata = new Set(['config/read', 'account/read', 'model/list', 'experimentalFeature/list',
  'thread/loaded/list', 'thread/read', 'thread/turns/list', 'thread/contextRefresh/readback']);
// observers may inspect retained thread data without refreshing auth, catalogs or policy
const observerMetadata = new Set(['thread/loaded/list', 'thread/read', 'thread/turns/list', 'thread/contextRefresh/readback']);
const effects = new Set(['turn/start', 'turn/interrupt', 'thread/compact/start', 'thread/name/set']);
const settleableRequests = new Set(['turn/start', 'turn/interrupt', 'thread/name/set']);

type State = z.infer<typeof stateSchema>;
type HeadFile = Readonly<{ state: State; stamp: BigIntStats }>;
type Marker = { reentered: boolean };
type Locked = Readonly<{ fd: number; anchor: string; marker: Marker }>;
type Failure = 'busy' | 'stale' | 'refused' | 'capacity';
export type CodexConductorAdmissionScope = Readonly<z.infer<typeof scopeSchema>>;
export type CodexConductorAdmissionSnapshot = Readonly<Omit<State, 'schema' | 'file' | 'directory'>>;
export type CodexConductorAdmissionGrant = Readonly<z.infer<typeof grantInputSchema>>;
export type CodexConductorAdmissionLease = Readonly<z.infer<typeof leaseSchema>>;
export type CodexConductorActivationAnchor = Readonly<z.infer<typeof anchorSchema>>;
export type CodexConductorAdmissionBootRefresh = Readonly<z.infer<typeof bootRefreshSchema>>;
export type CodexConductorRetirementIdle = Readonly<z.infer<typeof retirementIdle>>;
type Outcome = Readonly<{ ok: true; head: CodexConductorAdmissionSnapshot }> | Readonly<{ ok: false; reason: Failure }>;
const terminalSnapshots = new WeakMap<CodexConductorAdmissionSnapshot, Readonly<z.infer<typeof terminalSchema>>>();
export type CodexConductorAdmissionHostOptions = Readonly<{
  directory: Readonly<z.infer<typeof directoryIdentity> & { path: string }>;
  scope: CodexConductorAdmissionScope;
  rac: CodexConductorBirth;
  hostProc: string;
  key: Buffer;
}>;
export type CodexConductorAdmissionRacOptions = CodexConductorAdmissionHostOptions & Readonly<{
  /** trusted rac factory revalidates its exact configured role and admitted sources */
  current(scope: CodexConductorAdmissionScope): boolean;
  /** independently verify the selected native thread and effective readback */
  selection(head: CodexConductorAdmissionSnapshot, threadId: string): string | undefined;
  /** independently resolve the already accepted domain receipt for this exact frame */
  dispatch(head: CodexConductorAdmissionSnapshot, frame: CodexConductorAdmissionGrant): string | undefined;
  /** absence disables only the sidecar path; native dispatch cannot substitute for this policy */
  dispatchSidecar?(head: CodexConductorAdmissionSnapshot, frame: CodexConductorSidecarMutation): string | undefined;
}>;
export type CodexConductorAdmissionRac = Readonly<{
  inspect(mode?: 'tool-callback' | 'cold-refresh'): Outcome;
  initialize(): Outcome;
  /** record a prepared restoration for the independently observed exact cold refresh callback */
  recordBootRefreshDispatchUnknown(expectedRevision: number, refresh: CodexConductorAdmissionBootRefresh): Outcome;
  releaseEffects(expectedRevision: number, threadId: string): Outcome;
  recordDispatchUnknown(expectedRevision: number, frame: CodexConductorAdmissionGrant, mode?: 'tool-callback'): Outcome;
  recordSidecarDispatchUnknown(expectedRevision: number, frame: CodexConductorSidecarMutation): Outcome;
  revoke(expectedRevision: number, lease: CodexConductorAdmissionLease): Outcome;
  retire(expectedRevision: number): Outcome;
  close(): undefined;
}>;
export type CodexConductorAdmissionHost = Readonly<{
  /** observe authenticated private state without granting any controller or native write */
  inspect(): Outcome;
  /** bind a kernel-attested peer to an authenticated retained control before native disclosure */
  observeController(holder: ActiveCodexConductorHolderRecord, peer: CodexConductorControlPeer, proof: CodexConductorControlAdmission): boolean;
  /** promote only the current reconciled observer at its exact acknowledged cut */
  activateController(holder: ActiveCodexConductorHolderRecord, peer: CodexConductorControlPeer, proof: CodexConductorControlAdmission): boolean;
  /** commit the first productive lease only after the same physical control selects the admitted native thread */
  confirmEffects(holder: ActiveCodexConductorHolderRecord, peer: CodexConductorControlPeer, proof: CodexConductorControlAdmission): boolean;
  /** fence only this actual old writer after control has already released it */
  detachController(holder: ActiveCodexConductorHolderRecord, peer: CodexConductorControlPeer, proof: CodexConductorControlAdmission): boolean;
  /** check a locally retained observer or active lease before revealing native frames */
  controllerCurrent(holder: ActiveCodexConductorHolderRecord, lease: Readonly<{ epoch: number }>): boolean;
  /** use only from the holder's independently proved source, namespace and peer transaction */
  withNativeWrite(request: CodexConductorNativeWrite, expectedCut: number | undefined, enqueue: () => undefined,
    observerRead?: CodexConductorControlAdmission, expectedPhase?: 'boot-selection' | 'effects-released'): boolean;
  /** reclaim only an exact spent grant after a correlated native frame from the bound control */
  settleNative(holder: ActiveCodexConductorHolderRecord, proof: CodexConductorNativeSettlement): boolean;
  /** validate a scoped active metadata request without spending or holding the lock through actor I/O */
  admitSidecarRead(holder: ActiveCodexConductorHolderRecord, peer: CodexConductorControlPeer,
    proof: CodexConductorSidecarAdmission, frame: CodexConductorSidecarFrame): boolean;
  /** durably spend the exact sidecar grant before the owning actor's synchronous enqueue */
  withSidecarWrite(holder: ActiveCodexConductorHolderRecord, peer: CodexConductorControlPeer, proof: CodexConductorSidecarAdmission,
    frame: CodexConductorSidecarMutation, enqueue: (dispatch: CodexConductorSidecarDispatch) => undefined): boolean;
  /** helper stdio owns the spent begin ticket and never borrows a Main native grant */
  withHelperWrite(holder: ActiveCodexConductorHolderRecord, ticket: CodexConductorSidecarDispatch, kind: 'metadata' | 'inference',
    lineSha256: string, current: (head: CodexConductorAdmissionSnapshot) => boolean, enqueue: () => undefined): boolean;
  /** prune only the retained scoped dispatch recognized by this exact host actor source */
  settleSidecar(holder: ActiveCodexConductorHolderRecord, proof: CodexConductorSidecarSettlement): boolean;
  /** only pre-consumption contention may retry the original actor proof */
  settleSidecarOutcome(holder: ActiveCodexConductorHolderRecord, proof: CodexConductorSidecarSettlement): CodexConductorSidecarSettlementOutcome;
  close(): undefined;
}>;
export type CodexConductorSidecarSettlementOutcome = 'settled' | 'busy' | 'refused';
export type CodexConductorAdmissionHostPolicy = Readonly<{
  /** independently revalidate the exact physical policy and all admitted sources for this RAC */
  current(scope: CodexConductorAdmissionScope, holder: ActiveCodexConductorHolderRecord, rac: CodexConductorBirth): boolean;
  /** independently reconcile selection/readback and durable question/effect journals before promotion */
  reconciled(head: CodexConductorAdmissionSnapshot, lease: CodexConductorAdmissionLease): boolean;
}>;

const locks = new Map<string, Marker>();

// treat only canonical absolute directories as admitted coordinates
function canonicalPath(value: string): boolean {
  return typeof value === 'string' && value !== '/' && !value.endsWith('/') && isAbsolute(value)
    && normalize(value) === value && Buffer.byteLength(value) <= 4096 && !/[\x00-\x1f\x7f\p{Cs}]/u.test(value);
}

// keep exact kernel identities in lossless decimal form
function fileId(value: BigIntStats): z.infer<typeof inode> {
  return { device: String(value.dev), inode: String(value.ino) };
}

// detect an in-place edit or replacement as well as a different inode
function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.ino === b.ino && a.dev === b.dev && a.mode === b.mode && a.uid === b.uid && a.nlink === b.nlink
    && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

// require a local birth from actual proc rather than a descriptor or namespace label
function self(hostProc: string): CodexConductorBirth {
  const { hostPid, startTime, bootId } = snapshotCodexConductorHostSelf(hostProc);
  return { pid: hostPid, startTime, bootId };
}

// distinguish positive death from an inaccessible or malformed task
function taskBirth(proc: string, expected: CodexConductorBirth): 'live' | 'dead' | 'unknown' {
  let fd: number | undefined;
  try {
    fd = openSync(join(proc, String(expected.pid), 'stat'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const bytes = Buffer.alloc(4096);
    const size = readSync(fd, bytes, 0, bytes.length, 0);
    const raw = bytes.subarray(0, size).toString('utf8');
    const close = raw.lastIndexOf(')');
    const fields = raw.slice(close + 2).split(' ');
    // never interpret malformed identity or an unknown state as death
    if (size === 0 || size >= bytes.length || close <= 0 || raw.slice(0, raw.indexOf(' ')) !== String(expected.pid)
        || !/^[RSDZTWtXxKPI]$/u.test(fields[0] ?? '') || !/^\d{1,24}$/u.test(fields[19] ?? '')) return 'unknown';
    return fields[19] !== expected.startTime || ['X', 'x', 'Z'].includes(fields[0]!) ? 'dead' : 'live';
  } catch (error) {
    // ESRCH from a signal-zero check proves absence only in this verified PID namespace
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'unknown';
    const local = snapshotCodexConductorHostSelf(proc);
    const ids = /^NSpid:[\t ]+([\d\t ]+)$/mu.exec(readFileSync(join(proc, 'self', 'status'), 'utf8'))?.[1]?.trim();
    if (local.bootId !== expected.bootId || local.hostPid !== process.pid || ids !== String(process.pid)) return 'unknown';
    try { process.kill(expected.pid, 0); return 'unknown'; }
    catch (probe) { return (probe as NodeJS.ErrnoException).code === 'ESRCH' ? 'dead' : 'unknown'; }
  }
  finally { if (fd !== undefined) closeSync(fd); }
}

// ordinary presence checks remain fail closed across access failures
function liveBirth(proc: string, expected: CodexConductorBirth): boolean { return taskBirth(proc, expected) === 'live'; }

// project the independently observed holder record without storing policy or payload bytes
function holderBinding(holder: ActiveCodexConductorHolderRecord, scope: CodexConductorAdmissionScope) {
  // exact bootstrap selection and catalog must match the admitted generation
  if (holder.phase !== 'active' || holder.holderId !== scope.holderId || holder.generation !== scope.generation
      || holder.selectionSha256 !== scope.selectionSha256 || holder.catalogSha256 !== scope.catalogSha256) throw new Error(refused);
  return holderSchema.parse({ owner: holder.owner, native: holder.active.birth,
    endpoint: { device: holder.socket.dev, inode: holder.socket.ino }, mountsSha256: holder.active.mountsSha256 });
}

// expose a detached status projection that cannot mutate the locked document
function snapshot(state: State): CodexConductorAdmissionSnapshot {
  const { schema: _schema, file: _file, directory: _directory, ...safe } = stateSchema.parse(state);
  const result = Object.freeze(safe);
  // freeze and brand only terminal selectors from verified admission transactions
  if (safe.terminal !== undefined) terminalSnapshots.set(result, Object.freeze({ rac: Object.freeze({ ...safe.terminal.rac }),
    nonce: safe.terminal.nonce, ...(safe.terminal.idle === undefined ? {} : { idle: Object.freeze({ ...safe.terminal.idle }) }) }));
  return result;
}

// recover an authenticated terminal selector rather than trusting assembled head json
export function codexConductorAdmissionTerminal(head: CodexConductorAdmissionSnapshot) {
  return terminalSnapshots.get(head);
}

// a provisional observer always uses the slot that cannot replace the last host-activated receipt
export function codexConductorActivationSlot(head: Pick<CodexConductorAdmissionSnapshot, 'activeAnchor' | 'bootProposal' | 'lease'>): 0 | 1 {
  const prior = head.activeAnchor;
  // an abandoned first confirmation retains its original selection proof as data in slot zero
  return prior == null ? head.bootProposal != null && head.lease?.epoch !== head.bootProposal.lease.epoch ? 1 : 0
    : prior.lease.epoch === head.lease?.epoch ? prior.slot : prior.slot === 0 ? 1 : 0;
}

// a rac-selected phase is only a proposal until the attached host commits this exact lease
function committed(state: State): boolean {
  return state.activeAnchor !== null && isDeepStrictEqual(state.activeAnchor.lease, state.lease)
    && isDeepStrictEqual(state.activeAnchor.rac, state.rac);
}

// return a narrow content-free refusal for unavailable or concurrent operations
function failure(reason: Failure): Outcome { return { ok: false, reason }; }

// the outer holder control still independently validates every allowed metadata parameter
function metadataFrame(state: State, method: string | null): boolean {
  if (method === null) return false;
  return metadata.has(method) || state.phase === 'boot-selection'
    && (method === 'initialize' || method === 'initialized' || method === state.scope.selection.method);
}

// distinguish rac request ids from callbacks generated by the native app server
function frameKey(frame: Pick<CodexConductorAdmissionGrant, 'method' | 'id'>): string {
  return JSON.stringify([frame.method === null, frame.id]);
}

// the holder control exposes these exact bytes only for an actual unattempted native refresh claim
function fixedRefreshRefusal(frame: CodexConductorAdmissionGrant): boolean {
  return frame.method === null && typeof frame.id === 'number' && frame.lineSha256 === createHash('sha256')
    .update(JSON.stringify({ id: frame.id, error: { code: -32000, message: 'Conductor context refresh unavailable' } })).digest('hex');
}

// an unexpected entry cannot be adopted as a fresh generation
function empty(lock: Locked): boolean {
  const entries = opendirSync(lock.anchor, { bufferSize: 1 });
  try { return entries.readSync() === null; }
  finally { entries.closeSync(); }
}

// interpret the sequence only inside the exact current rac epoch's request namespace
function requestSequence(requestId: string | number, epoch: number): number | undefined {
  const prefix = `rac-conductor-${epoch}-`;
  // never infer ordering from independent native callback ids
  if (typeof requestId !== 'string' || !requestId.startsWith(prefix)) return undefined;
  const suffix = requestId.slice(prefix.length);
  const sequence = Number(suffix);
  return /^[1-9]\d{0,15}$/u.test(suffix) && Number.isSafeInteger(sequence) ? sequence : undefined;
}

// distinguish reviewed rac requests from exact native callbacks without a numeric callback floor
function routed(frame: Pick<CodexConductorAdmissionGrant, 'method' | 'id'>, epoch: number): boolean {
  return frame.method === null ? typeof frame.id === 'number' : requestSequence(frame.id, epoch) !== undefined;
}

// validate logical consistency as well as the canonical signed shape
function coherent(state: State): boolean {
  // a terminal actor revokes effects without inheriting their original rac or lease
  if (state.terminal !== undefined && (state.phase !== 'retiring' || state.holder === null
      || state.terminal.rac.bootId !== state.rac.bootId || state.terminal.rac.pid === state.holder.owner.pid
      || state.terminal.rac.pid === state.holder.native.pid)) return false;
  // a reconnect terminal retains the exact detached native cut
  if (state.terminal?.idle !== undefined && (state.controller !== 'detached' || state.selected === null
      || state.lease === null || state.terminal.idle.headRevision >= state.revision
      || state.terminal.idle.frontier < Math.max(state.lease.cut, state.nativeSettlementFrame))) return false;
  // an unbound head has no selected conversation, controller or effects
  if ((state.holder === null) !== (state.lease === null) || state.lease === null && (state.controller !== 'detached'
        || state.grants.length > 0 || state.sidecarGrants.length > 0 || state.sidecarRequestHigh !== 0 || state.selected !== null
        || state.requestGrantHigh !== 0 || state.nativeSettlementFrame !== 0 || state.settledCallbacks !== null)
      || state.phase === 'boot-selection' && state.selected !== null
      || state.phase === 'effects-released' && (state.selected === null || state.lease === null)) return false;
  // the durable active receipt cannot name a future, foreign or unselected controller
  const anchor = state.activeAnchor;
  const boot = state.bootProposal;
  // retain only the exact original selection publication and never call it host admission
  if ((boot === null) !== (state.selected === null) || boot !== null && (state.lease === null || boot.headRevision >= state.revision
      || boot.lease.epoch !== 1 || boot.lease.cut !== 0 || boot.lease.epoch > state.lease.epoch || boot.rac.bootId !== state.rac.bootId)) return false;
  if (anchor !== null && (state.phase === 'boot-selection' || state.selected === null || state.lease === null || state.holder === null
      || anchor.lease.epoch > state.lease.epoch || anchor.lease.cut > state.lease.cut || anchor.rac.bootId !== state.rac.bootId
      || anchor.lease.epoch === state.lease.epoch && !committed(state)
      || state.controller === 'observer' && anchor.lease.epoch === state.lease.epoch
      || state.controller === 'active' && !committed(state))) return false;
  const settled = state.settledCallbacks;
  // the prevalidated native callback window contains canonical unique bounded tombstones
  if (settled !== null && (state.nativeSettlementFrame === 0 || settled.ids.some((value, index) =>
    value > settled.highId || value < settled.highId - nativeCallbackWindow || index > 0 && value <= settled.ids[index - 1]!))) return false;
  const ids = new Set<string>();
  const sidecarIds = new Set<string>();
  // all sidecar rows belong to one selected epoch; activation cannot transfer unresolved operations
  for (const grant of state.sidecarGrants) {
    const identity = JSON.stringify([grant.op, grant.operationId]);
    if (state.phase === 'boot-selection' || !committed(state) || state.lease === null || !isDeepStrictEqual(grant.lease, state.lease)
        || grant.helperInferenceCommitment !== undefined && (grant.op !== 'compact-helper.begin' || grant.status !== 'spent')
        || grant.sequence > state.sidecarRequestHigh || sidecarIds.has(identity)) return false;
    sidecarIds.add(identity);
  }
  let refresh: State['grants'][number] | undefined;
  // one exact id always denotes the same one-use effect for this generation
  for (const grant of state.grants) {
    const key = frameKey(grant);
    const sequence = grant.method === null ? undefined : requestSequence(grant.id, grant.lease.epoch);
    if (ids.has(key) || state.lease === null || grant.lease.epoch > state.lease.epoch || grant.lease.cut > state.lease.cut
        || (grant.method === null ? typeof grant.id !== 'number' || settled?.ids.includes(grant.id)
          : sequence === undefined || grant.lease.epoch === state.lease.epoch && sequence > state.requestGrantHigh)) return false;
    ids.add(key);
    // a nonmetadata boot entry must be the sole exact cold restoration
    if (grant.refresh === null) {
      // an observer can reconcile old effects but cannot lend them to its provisional epoch
      if (state.phase === 'boot-selection' || anchor === null || !isDeepStrictEqual(grant.lease, anchor.lease)
          || grant.method !== null && !effects.has(grant.method)) return false;
    } else {
      if (refresh !== undefined || state.scope.selection.method !== 'thread/resume' || grant.method !== null
          || grant.id !== grant.refresh.requestId || grant.decisionSha256 !== grant.refresh.decisionSha256
          || grant.refresh.threadId !== state.scope.selection.threadId) return false;
      refresh = grant;
    }
  }
  // a spent reply is a prerequisite for cold selection, never its application receipt
  return state.selected === null || state.scope.selection.method === 'thread/start'
    || state.scope.selection.threadId === state.selected.threadId && refresh?.status === 'spent';
}

// authorize only the terminal transition, never observer promotion, model reads or effect grants
export function requestCodexConductorAdmissionRetirement(options: CodexConductorAdmissionHostOptions,
  expected: CodexConductorAdmissionSnapshot, nonce: string, current: (head: CodexConductorAdmissionSnapshot) => boolean,
  idle?: CodexConductorRetirementIdle): boolean {
  const head = new Head(options);
  try {
    return head.locked(lock => {
      const prior = head.read(lock);
      // the signed revision, exact physical holder and parent's current selection must agree under one lock
      if (prior === undefined || prior.state.holder === null || !isDeepStrictEqual(snapshot(prior.state), expected)
          || !digest.safeParse(nonce).success || !head.racCurrent() || !head.holderCurrent(prior.state.holder, false)
          || !current(expected) || lock.marker.reentered || !head.racCurrent()) return failure('refused');
      const before = prior.state.terminal;
      // a retry may only adopt the same terminal nonce, never replace its selected operation
      if (before !== undefined && (before.nonce !== nonce || !isDeepStrictEqual(before.idle, idle))) return failure('refused');
      // keep the approved idle cut bound to the exact pre-retirement head
      if (before === undefined && idle !== undefined && (prior.state.phase !== 'effects-released'
          || idle.headRevision !== prior.state.revision)) return failure('refused');
      if (isDeepStrictEqual(before?.rac, head.rac)) return { ok: true, head: snapshot(prior.state) };
      return head.publish(lock, prior, { ...prior.state, phase: 'retiring',
        terminal: { rac: head.rac, nonce, ...(idle === undefined ? {} : { idle }) } });
    }).ok;
  } finally { head.close(); }
}

// identify only a resume before any controller could have sent a frame
export function codexConductorPristineResumeHead(head: CodexConductorAdmissionSnapshot): boolean {
  return head.revision === 1 && head.scope.selection.method === 'thread/resume' && head.phase === 'boot-selection'
    && head.controller === 'detached' && head.holder === null && head.lease === null && head.selected === null
    && head.activeAnchor === null && head.bootProposal === null && head.terminal === undefined && head.grants.length === 0
    && head.sidecarGrants.length === 0 && head.requestGrantHigh === 0 && head.sidecarRequestHigh === 0
    && head.nativeSettlementFrame === 0 && head.settledCallbacks === null;
}

// attest only the already observed boot holder and stop it without observing or activating it
export function requestCodexConductorUnselectedRetirement(options: CodexConductorAdmissionHostOptions,
  expected: CodexConductorAdmissionSnapshot, holder: ActiveCodexConductorHolderRecord, nonce: string,
  current: (head: CodexConductorAdmissionSnapshot) => boolean): boolean {
  const head = new Head(options);
  try {
    return head.locked(lock => {
      const prior = head.read(lock);
      // the caller independently revalidates the durable attempt and original caller quiescence under this lock
      if (prior === undefined || !codexConductorPristineResumeHead(expected) || !isDeepStrictEqual(snapshot(prior.state), expected)
          || !digest.safeParse(nonce).success || !head.racCurrent() || head.rac.bootId !== prior.state.rac.bootId) return failure('refused');
      const binding = holderBinding(holder, head.scope);
      if (!head.holderCurrent(binding, false) || !current(expected) || lock.marker.reentered
          || !head.racCurrent() || !head.holderCurrent(binding, false)) return failure('refused');
      // v5 requires a cursor with a holder but this terminal origin grants no controller lease
      return head.publish(lock, prior, { ...prior.state, phase: 'retiring', holder: binding, lease: { epoch: 1, cut: 0 },
        terminal: { rac: head.rac, nonce } });
    }).ok;
  } finally { head.close(); }
}

class Head {
  readonly directory: CodexConductorAdmissionHostOptions['directory'];
  readonly scope: CodexConductorAdmissionScope;
  readonly rac: CodexConductorBirth;
  readonly hostProc: string;
  readonly #fd: number;
  readonly #key: Buffer;
  #highestRevision = 0;
  #closed = false;

  constructor(options: CodexConductorAdmissionHostOptions) {
    const { path, ...coordinates } = options.directory;
    // allocation and key come from the independently trusted factory only
    if (!canonicalPath(path) || !canonicalPath(options.hostProc) || !Buffer.isBuffer(options.key) || options.key.length !== 32) throw new Error(refused);
    this.directory = Object.freeze({ path, ...directoryIdentity.parse(coordinates) });
    const scope = scopeSchema.parse(options.scope);
    this.scope = Object.freeze({ ...scope, selection: Object.freeze(scope.selection) });
    this.rac = Object.freeze(birth.parse(options.rac));
    this.hostProc = options.hostProc;
    this.#fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { this.check(this.#fd); } catch { closeSync(this.#fd); throw new Error(refused); }
    this.#key = Buffer.from(options.key);
  }

  // close only this exact owned pin and clear signing authority
  close(): undefined {
    if (!this.#closed) { this.#closed = true; this.#key.fill(0); closeSync(this.#fd); }
    return undefined;
  }

  // validate both the local pin and the current non-alias name around each operation
  check(fd: number): void {
    const { path, device, inode: number, uid } = this.directory;
    const opened = fstatSync(fd, { bigint: true });
    const named = lstatSync(path, { bigint: true });
    // name and mode changes are never repaired by an admission transaction
    if (this.#closed || !opened.isDirectory() || !named.isDirectory() || realpathSync(path) !== path
        || opened.ino !== named.ino || opened.dev !== named.dev || String(opened.dev) !== device || String(opened.ino) !== number
        || named.uid !== opened.uid || Number(opened.uid) !== uid || uid !== process.getuid?.()
        || opened.mode !== named.mode || (opened.mode & 0o7777n) !== 0o700n) throw new Error(refused);
  }

  // keep the process identity check independent of a valid on-disk mac
  racCurrent(): boolean { return isDeepStrictEqual(self(this.hostProc), this.rac); }
  // record the exact canonical name as well as the lock inode and owner
  location(lock: Locked): State['directory'] {
    return { ...fileId(fstatSync(lock.fd, { bigint: true })), uid: this.directory.uid,
      pathSha256: createHash('sha256').update(this.directory.path).digest('hex') };
  }
  // compare real process lifetimes on the actual proc view
  holderCurrent(holder: NonNullable<State['holder']>, host: boolean): boolean {
    const local = self(this.hostProc);
    return holder.owner.pid !== holder.native.pid && holder.owner.bootId === local.bootId && holder.native.bootId === local.bootId
      && (!host || isDeepStrictEqual(local, holder.owner)) && liveBirth(this.hostProc, holder.owner) && liveBirth(this.hostProc, holder.native);
  }

  // flock inherits the fresh description; the parent owns it until finally closes
  locked(use: (lock: Locked) => Outcome, mode: 'try' | 'host-metadata' = 'try'): Outcome {
    const key = `${this.directory.device}:${this.directory.inode}`;
    const prior = locks.get(key);
    // nested calls in this process poison the original transaction
    if (prior !== undefined) { prior.reentered = true; return failure('busy'); }
    const marker = { reentered: false };
    locks.set(key, marker);
    let fd: number | undefined;
    try {
      this.check(this.#fd);
      fd = openSync(`/proc/self/fd/${this.#fd}/.`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      this.check(fd);
      // native callback grants and receipts may wait for a short sibling cas
      const wait = mode === 'host-metadata' ? ['--timeout', hostLockWait] : ['--nonblock'];
      const locked = spawnSync('/usr/bin/flock', ['--exclusive', ...wait, '--conflict-exit-code', '75', '3'],
        { stdio: ['ignore', 'ignore', 'ignore', fd], cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C' },
          timeout: mode === 'host-metadata' ? 1500 : 1000 });
      // only the documented conflict is a retryable lock refusal
      if (locked.status !== 0 || locked.error !== undefined) return failure(locked.status === 75 ? 'busy' : 'refused');
      this.check(fd);
      const anchor = `/proc/self/fd/${fd}`;
      // a stage left under this lock makes even the previous signed head uncertain
      try {
        lstatSync(join(anchor, stageName));
        return failure('refused');
      } catch (error) {
        // anything except confirmed absence is retained without use or repair
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      return use({ fd, anchor, marker });
    } catch { return failure('refused'); }
    finally {
      if (fd !== undefined) closeSync(fd);
      locks.delete(key);
    }
  }

  // protect low entropy native input and answers from offline guessing against a leaked private head
  commitment(frame: CodexConductorAdmissionGrant, lease: CodexConductorAdmissionLease, holder: NonNullable<State['holder']>): string {
    return createHmac('sha256', this.#key).update('rac-conductor/admission-head/native-frame/v3\0')
      .update(JSON.stringify([this.scope, holder, lease, frame.method, frame.id, frame.lineSha256])).digest('hex');
  }

  // a sidecar frame is not a native request and has a separate keyed commitment domain
  sidecarCommitment(frame: CodexConductorSidecarMutation, lease: CodexConductorAdmissionLease, holder: NonNullable<State['holder']>): string {
    return createHmac('sha256', this.#key).update('rac-conductor/admission-head/sidecar-frame/v4\0')
      .update(JSON.stringify([this.scope, holder, lease, codexConductorSidecarFrameHash(frame)])).digest('hex');
  }

  // protect the helper's exact inference bytes independently of Main native effects
  helperCommitment(grant: string, line: string): string {
    return createHmac('sha256', this.#key).update('rac-conductor/admission-head/helper-line/v1\0')
      .update(JSON.stringify([this.scope, grant, line])).digest('hex');
  }

  // sign the canonical state including the head's actual immutable publication inode
  private mac(state: State): string {
    return createHmac('sha256', this.#key).update(domain).update(JSON.stringify(state)).digest('hex');
  }

  // read one exact owned bounded canonical head; absent is distinct from bad evidence
  read(lock: Locked): HeadFile | undefined {
    const path = join(lock.anchor, filename);
    let fd: number | undefined;
    try {
      try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      }
      const stamp = fstatSync(fd, { bigint: true });
      // a symlink, alias, writable inode or oversize file cannot become authority
      if (!stamp.isFile() || stamp.nlink !== 1n || Number(stamp.uid) !== this.directory.uid || (stamp.mode & 0o7777n) !== 0o600n
          || stamp.size < 1n || stamp.size > BigInt(maximumBytes)) throw new Error(refused);
      const bytes = Buffer.alloc(Number(stamp.size) + 1);
      const count = readSync(fd, bytes, 0, bytes.length, 0);
      const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count));
      const signed = diskSchema.parse(JSON.parse(raw));
      const state = signed.state;
      // copied blobs and older observed revisions cannot stand in for the current head
      if (BigInt(count) !== stamp.size || !sameFile(stamp, lstatSync(path, { bigint: true })) || raw !== JSON.stringify(signed) + '\n'
          || !timingSafeEqual(Buffer.from(signed.mac, 'hex'), Buffer.from(this.mac(state), 'hex'))
          || !isDeepStrictEqual(state.file, fileId(stamp)) || !isDeepStrictEqual(state.scope, this.scope)
          || !isDeepStrictEqual(state.directory, this.location(lock))
          || state.revision < this.#highestRevision || !coherent(state)) throw new Error(refused);
      this.#highestRevision = state.revision;
      return { state, stamp };
    } finally { if (fd !== undefined) closeSync(fd); }
  }

  // publish under the same lock and fsync both the head and the exact directory
  publish(lock: Locked, prior: HeadFile | undefined, state: State): Outcome {
    this.check(lock.fd);
    const target = join(lock.anchor, filename);
    // preserve a single failed or interrupted stage without accumulating or adopting it
    const temp = join(lock.anchor, stageName);
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      const next = stateSchema.parse({ ...state, revision: prior === undefined ? 1 : prior.state.revision + 1,
        file: fileId(fstatSync(fd, { bigint: true })) });
      const raw = JSON.stringify({ state: next, mac: this.mac(next) }) + '\n';
      // never publish an unbounded or ambiguously signed document
      if (Buffer.byteLength(raw) > maximumBytes || !coherent(next)) throw new Error(refused);
      writeFileSync(fd, raw);
      fsyncSync(fd);
      const staged = fstatSync(fd, { bigint: true });
      this.check(lock.fd);
      // reread the exact original inode before replacing an existing head
      if (!staged.isFile() || Number(staged.uid) !== this.directory.uid || staged.nlink !== 1n || (staged.mode & 0o7777n) !== 0o600n
          || !sameFile(staged, lstatSync(temp, { bigint: true }))) throw new Error(refused);
      if (prior === undefined) {
        // exclusive initial publication cannot overwrite even an unexpected file
        linkSync(temp, target);
        unlinkSync(temp);
      } else {
        if (!sameFile(prior.stamp, lstatSync(target, { bigint: true }))) throw new Error(refused);
        renameSync(temp, target);
      }
      fsyncSync(lock.fd);
      // confirm final ownership before any caller can treat the update as committed
      if (!sameFile(fstatSync(fd, { bigint: true }), lstatSync(target, { bigint: true }))) throw new Error(refused);
      this.check(lock.fd);
      this.#highestRevision = next.revision;
      return { ok: true, head: snapshot(next) };
    } finally {
      // failed staging never sweeps a pathname or unrelated allocation
      closeSync(fd);
    }
  }
}

// construct the narrow role-owner mutation surface, never from an on-disk label
export function openCodexConductorAdmissionRac(options: CodexConductorAdmissionRacOptions): CodexConductorAdmissionRac {
  const { current, selection, dispatch, dispatchSidecar } = options;
  if (typeof current !== 'function' || typeof selection !== 'function' || typeof dispatch !== 'function') throw new Error(refused);
  const head = new Head(options);
  // verify the independent rac identity both at creation and under every lock
  try { if (!head.racCurrent()) throw new Error(refused); }
  catch { head.close(); throw new Error(refused); }

  // centralized cas reads never infer a new head from a bad or missing record
  const change = (expected: number, use: (prior: HeadFile, lock: Locked) => Outcome, mode?: 'tool-callback' | 'cold-refresh'): Outcome => head.locked(lock => {
    if (!head.racCurrent()) return failure('refused');
    const prior = head.read(lock);
    if (prior === undefined || !isDeepStrictEqual(prior.state.rac, head.rac)) return failure('refused');
    return expected === prior.state.revision ? use(prior, lock) : failure('stale');
  }, mode === 'tool-callback' || mode === 'cold-refresh' ? 'host-metadata' : 'try');
  // external approval callbacks cannot continue after admission or reentry changes
  const admissible = (lock: Locked) => !lock.marker.reentered && current(head.scope) === true
    && !lock.marker.reentered && head.racCurrent();

  return Object.freeze({
    // exact tool and cold callbacks may wait for a short host receipt transaction
    inspect: mode => head.locked(lock => {
      if (!head.racCurrent()) return failure('refused');
      const prior = head.read(lock);
      return prior === undefined || !isDeepStrictEqual(prior.state.rac, head.rac) ? failure('refused') : { ok: true, head: snapshot(prior.state) };
    }, mode === 'tool-callback' || mode === 'cold-refresh' ? 'host-metadata' : 'try'),
    // explicitly initialize only an independently allocated fresh private directory
    initialize: () => head.locked(lock => {
      if (!admissible(lock) || head.read(lock) !== undefined || !empty(lock)) return failure('refused');
      return head.publish(lock, undefined, { schema: 'rac-codex-conductor-admission-head/v5', revision: 1, scope: head.scope, rac: head.rac,
        directory: head.location(lock), file: fileId(fstatSync(lock.fd, { bigint: true })),
        phase: 'boot-selection', controller: 'detached', holder: null, lease: null, activeAnchor: null, bootProposal: null, selected: null, grants: [],
        requestGrantHigh: 0, nativeSettlementFrame: 0, settledCallbacks: null, sidecarGrants: [], sidecarRequestHigh: 0 });
    }),
    // reserve only the precise prepared cold restoration, never a generic boot callback
    recordBootRefreshDispatchUnknown: (expected, input) => change(expected, (prior, lock) => {
      const state = prior.state;
      const { observed, prepared, reply } = bootRefreshSchema.parse(input);
      const { threadId, sourceId, requestId, windowId } = prepared;
      if (state.phase !== 'boot-selection' || state.controller !== 'active' || state.holder === null || state.lease === null || head.scope.selection.method !== 'thread/resume'
          || threadId !== head.scope.selection.threadId || !isDeepStrictEqual(observed, { threadId, sourceId, requestId, windowId })
          || reply.requestId !== requestId || reply.generation !== prepared.generation || state.grants.length !== 0
          || !admissible(lock) || !head.holderCurrent(state.holder, false)) return failure('refused');
      return head.publish(lock, prior, { ...state, grants: [{ method: null, id: requestId,
        lineCommitment: head.commitment({ method: null, id: requestId, lineSha256: reply.lineSha256 }, state.lease, state.holder), lease: state.lease, decisionSha256: prepared.decisionSha256, status: 'dispatch-unknown', refresh: prepared }] });
    }, 'cold-refresh'),
    // only the independently verified exact selection can open the effect phase
    releaseEffects: (expected, threadId) => change(expected, (prior, lock) => {
      const state = prior.state;
      if (state.phase !== 'boot-selection' || state.controller !== 'active' || state.holder === null || state.lease === null || !id.safeParse(threadId).success
          || head.scope.selection.method === 'thread/resume' && (head.scope.selection.threadId !== threadId
            || !state.grants.some(grant => grant.refresh !== null && grant.status === 'spent'))
          || !admissible(lock) || !head.holderCurrent(state.holder, false)) return failure('refused');
      // spending the reply is necessary but does not prove application by native
      const proof = selectionProofSchema.safeParse({ threadId, receiptSha256: selection(snapshot(state), threadId) });
      if (!proof.success || !admissible(lock) || !head.holderCurrent(state.holder, false)) return failure('refused');
      return head.publish(lock, prior, { ...state, phase: 'effects-released', selected: proof.data,
        bootProposal: { rac: state.rac, lease: state.lease, headRevision: state.revision } });
    }),
    // record one verified nonmetadata frame as unknown before any controller can submit it
    recordDispatchUnknown: (expected, input, mode) => change(expected, (prior, lock) => {
      const state = prior.state;
      const frame = Object.freeze(grantInputSchema.parse(input));
      if (state.phase !== 'effects-released' || state.controller !== 'active' || !committed(state) || state.holder === null || state.lease === null
          || frame.method !== null && !effects.has(frame.method)
          || !routed(frame, state.lease.epoch) || state.grants.some(grant => frameKey(grant) === frameKey(frame))
          || !admissible(lock) || !head.holderCurrent(state.holder, false)) return failure('refused');
      const nextSequence = frame.method === null ? undefined : requestSequence(frame.id, state.lease.epoch);
      // pruning never reopens a previously granted rac request or an observed callback still in the native id window
      // outside the window the holder's actual pending callback claim remains required for every numeric write
      if (nextSequence !== undefined ? nextSequence <= state.requestGrantHigh
        : typeof frame.id === 'number' && state.settledCallbacks?.ids.includes(frame.id)) return failure('refused');
      if (state.grants.length === maximumGrants) {
        // no validated settlement has freed capacity; preserve all unresolved and pinned grants
        head.publish(lock, prior, { ...state, phase: 'held' });
        return failure('capacity');
      }
      const decisionSha256 = dispatch(snapshot(state), frame);
      if (typeof decisionSha256 !== 'string' || !digest.safeParse(decisionSha256).success
          || !admissible(lock) || !head.holderCurrent(state.holder, false)) return failure('refused');
      return head.publish(lock, prior, { ...state, requestGrantHigh: nextSequence ?? state.requestGrantHigh,
        grants: [...state.grants, { method: frame.method, id: frame.id, lineCommitment: head.commitment(frame, state.lease, state.holder), lease: state.lease, decisionSha256,
          status: 'dispatch-unknown', refresh: null }] });
    }, mode === 'tool-callback' && input?.method === null ? mode : undefined),
    // sidecar mutations require a distinct fresh parent policy and canonical exact transport grant
    recordSidecarDispatchUnknown: (expected, supplied) => change(expected, (prior, lock) => {
      const state = prior.state;
      const frame = Object.freeze(codexConductorSidecarMutationSchema.parse(supplied));
      if (dispatchSidecar === undefined || state.phase !== 'effects-released' || state.controller !== 'active' || !committed(state) || state.holder === null
          || state.lease === null || frame.sequence <= state.sidecarRequestHigh || !admissible(lock) || !head.holderCurrent(state.holder, false)
          || state.sidecarGrants.some(value => value.op === frame.op && value.operationId === frame.operationId)) return failure('refused');
      if (state.sidecarGrants.length === maximumSidecarGrants) {
        // do not evict any old unresolved actor grant to create capacity
        head.publish(lock, prior, { ...state, phase: 'held' });
        return failure('capacity');
      }
      const decisionSha256 = dispatchSidecar(snapshot(state), frame);
      if (typeof decisionSha256 !== 'string' || !digest.safeParse(decisionSha256).success
          || !admissible(lock) || !head.holderCurrent(state.holder, false)) return failure('refused');
      const { requestSha256: _digest, ...selector } = frame;
      return head.publish(lock, prior, { ...state, sidecarRequestHigh: frame.sequence, sidecarGrants: [...state.sidecarGrants,
        { ...selector, frameCommitment: head.sidecarCommitment(frame, state.lease, state.holder), lease: state.lease,
          decisionSha256, status: 'dispatch-unknown' }] });
    }),
    // a withdrawn role may still revoke its exact epoch without requalifying the role
    revoke: (expected, lease) => change(expected, (prior, lock) => {
      if (prior.state.phase === 'held' || prior.state.phase === 'retiring'
          || !isDeepStrictEqual(prior.state.lease, leaseSchema.parse(lease))) return failure('refused');
      return head.publish(lock, prior, { ...prior.state, phase: 'held' });
    }),
    // retiring is terminal for this head and does not delete evidence
    retire: expected => change(expected, (prior, lock) => prior.state.phase === 'retiring' ? failure('refused')
      : head.publish(lock, prior, { ...prior.state, phase: 'retiring' })),
    close: () => head.close(),
  });
}

// construct the narrower host consumption surface, never a rac mutation capability
export function openCodexConductorAdmissionHost(options: CodexConductorAdmissionHostOptions,
  settlementSource?: CodexConductorNativeSettlementSource, policy?: CodexConductorAdmissionHostPolicy,
  sidecarSource?: CodexConductorSidecarActorSource): CodexConductorAdmissionHost {
  const head = new Head(options);
  let poisoned = false;
  let retained: Readonly<{ peer: CodexConductorControlPeer; epoch: number }> | undefined;
  const dispatches = new WeakMap<CodexConductorSidecarDispatch, { holder: NonNullable<State['holder']>;
    lease: CodexConductorAdmissionLease; frame: CodexConductorSidecarMutation; peer: CodexConductorControlPeer; metadataWrites: number }>();

  // verify the exact physical holder, observed RAC and independently approved policy
  const admissible = (lock: Locked, holder: ActiveCodexConductorHolderRecord, binding: NonNullable<State['holder']>,
    rac: CodexConductorBirth, peer: CodexConductorControlPeer): boolean => !lock.marker.reentered
    && isDeepStrictEqual(readCodexConductorControlPeer(peer), rac)
    && rac.bootId === binding.owner.bootId && rac.pid !== binding.native.pid && head.holderCurrent(binding, true)
    && liveBirth(head.hostProc, rac) && policy?.current(head.scope, holder, rac) === true && !lock.marker.reentered
    && isDeepStrictEqual(readCodexConductorControlPeer(peer), rac) && head.holderCurrent(binding, true);

  // only a bound active or selected observer may expose native frames
  const available = (state: State): boolean => state.phase === 'boot-selection' || state.phase === 'effects-released';

  // bind sidecar admission to the same live attested socket and exact active Head lease
  const sidecarCurrent = (lock: Locked, state: State, holder: ActiveCodexConductorHolderRecord, peer: CodexConductorControlPeer,
    proof: CodexConductorSidecarAdmissionProjection, frame: CodexConductorSidecarFrame): boolean =>
    state.phase === 'effects-released' && state.controller === 'active' && committed(state) && state.holder !== null
    && retained?.peer === peer && retained.epoch === proof.lease.epoch && isDeepStrictEqual(state.lease, proof.lease)
    && proof.holderId === head.scope.holderId && proof.generation === head.scope.generation && isDeepStrictEqual(proof.frame, frame)
    && isDeepStrictEqual(holderBinding(holder, head.scope), state.holder)
    && proof.current() && admissible(lock, holder, state.holder, state.rac, peer) && proof.current();

  const host: CodexConductorAdmissionHost = {
    // host bootstrap can verify the actual parent publication before any native process is staged
    inspect: () => head.locked(lock => {
      const prior = head.read(lock);
      return prior === undefined ? failure('refused') : { ok: true, head: snapshot(prior.state) };
    }, 'host-metadata'),
    observeController(holder, peer, proof) {
      return head.locked(lock => {
        // an already admitted controller cannot be displaced by a new socket
        if (poisoned || retained !== undefined || settlementSource === undefined) return failure('refused');
        const prior = head.read(lock);
        const rac = readCodexConductorControlPeer(peer);
        const observer = takeCodexConductorControlAdmission(settlementSource, proof, 'observe');
        if (prior === undefined || rac === undefined || observer === undefined) return failure('refused');
        const state = prior.state;
        const binding = holderBinding(holder, head.scope);
        const position = leaseSchema.parse(observer.lease);
        // only same-live selected state can cross an exact positively dead RAC birth
        const transfer = !isDeepStrictEqual(state.rac, rac);
        if (!available(state) || state.controller !== 'detached' || state.sidecarGrants.length !== 0 || observer.holderId !== head.scope.holderId
            || observer.generation !== head.scope.generation || state.holder !== null && !isDeepStrictEqual(state.holder, binding)
            || state.lease !== null && (position.epoch <= state.lease.epoch || position.cut < state.lease.cut)
            || state.holder === null && !isDeepStrictEqual(state.rac, head.rac)
            || state.phase === 'boot-selection' && (state.holder !== null || position.cut !== 0)
            // an abandoned fresh selection can be observed but could not issue a productive grant
            || state.phase === 'effects-released' && state.activeAnchor === null
              && (state.bootProposal === null || state.scope.selection.method !== 'thread/start' || state.grants.length !== 0)
            || transfer && (state.phase !== 'effects-released' || state.selected === null || state.holder === null
              || state.rac.bootId !== rac.bootId || taskBirth(head.hostProc, state.rac) !== 'dead')
            || !admissible(lock, holder, binding, rac, peer) || !observer.current()) return failure('refused');
        const result = head.publish(lock, prior, { ...state, rac, holder: binding, lease: position, controller: 'observer',
          requestGrantHigh: 0, sidecarRequestHigh: 0 });
        // keep the accepted descriptor capability in this actual host handle
        retained = { peer, epoch: position.epoch };
        return result;
      }).ok;
    },
    activateController(holder, peer, proof) {
      return head.locked(lock => {
        // a foreign descriptor never promotes a current observer
        if (poisoned || retained?.peer !== peer || settlementSource === undefined) return failure('refused');
        const prior = head.read(lock);
        const active = takeCodexConductorControlAdmission(settlementSource, proof, 'activate');
        if (prior === undefined || active === undefined) return failure('refused');
        const state = prior.state;
        const binding = holderBinding(holder, head.scope);
        const position = leaseSchema.parse(active.lease);
        // unresolved grants cannot be replayed or treated as reconciliation
        if (!available(state) || state.controller !== 'observer' || !isDeepStrictEqual(state.holder, binding)
            || active.holderId !== head.scope.holderId || active.generation !== head.scope.generation
            || position.epoch !== retained.epoch || state.lease?.epoch !== position.epoch || position.cut < state.lease.cut
            || state.phase === 'boot-selection' && position.cut !== 0
            || state.grants.some(grant => grant.refresh === null || grant.status !== 'spent')
            || !admissible(lock, holder, binding, state.rac, peer) || policy?.reconciled(snapshot(state), position) !== true
            || !admissible(lock, holder, binding, state.rac, peer) || !active.current()) return failure('refused');
        // boot selection opens only the control handshake, never a productive recovery anchor
        const activeAnchor = state.phase === 'boot-selection' ? null
          : { rac: state.rac, lease: position, slot: codexConductorActivationSlot(snapshot(state)) };
        return head.publish(lock, prior, { ...state, controller: 'active', lease: position, activeAnchor });
      }).ok;
    },
    confirmEffects(holder, peer, proof) {
      return head.locked(lock => {
        // only the actual already attached control can attest the selected boot thread
        if (poisoned || retained?.peer !== peer || settlementSource === undefined) return failure('refused');
        const prior = head.read(lock);
        const selected = takeCodexConductorControlAdmission(settlementSource, proof, 'confirm-effects');
        if (prior === undefined || selected === undefined) return failure('refused');
        const state = prior.state;
        const binding = holderBinding(holder, head.scope);
        if (state.phase !== 'effects-released' || state.controller !== 'active' || state.activeAnchor !== null || state.lease === null
            || !isDeepStrictEqual(state.holder, binding) || !isDeepStrictEqual(state.lease, selected.lease)
            || selected.holderId !== head.scope.holderId || selected.generation !== head.scope.generation
            || selected.threadId !== state.selected?.threadId || selected.lease.epoch !== retained.epoch
            || state.grants.some(grant => grant.refresh === null || grant.status !== 'spent')
            || !admissible(lock, holder, binding, state.rac, peer) || policy?.reconciled(snapshot(state), state.lease) !== true
            || !admissible(lock, holder, binding, state.rac, peer) || !selected.current()) return failure('refused');
        return head.publish(lock, prior, { ...state, activeAnchor: { rac: state.rac, lease: state.lease, slot: 0 } });
      }).ok;
    },
    detachController(holder, peer, proof) {
      return head.locked(lock => {
        // the closed peer can no longer prove liveness but must be the previously retained peer
        if (retained?.peer !== peer || settlementSource === undefined) return failure('refused');
        const prior = head.read(lock);
        const detached = takeCodexConductorControlAdmission(settlementSource, proof, 'detach');
        if (prior === undefined || detached === undefined) return failure('refused');
        const state = prior.state;
        const binding = holderBinding(holder, head.scope);
        // preserve terminal phases and all old-lease grants
        if (state.lease?.epoch !== retained.epoch || detached.lease.epoch !== retained.epoch
            || detached.lease.cut < state.lease.cut || state.controller === 'detached' || !isDeepStrictEqual(state.holder, binding)
            || detached.holderId !== head.scope.holderId || detached.generation !== head.scope.generation
            || !head.holderCurrent(binding, true) || !detached.current()) return failure('refused');
        // terminal authority keeps its immutable revision even when the old transport closes
        const result: Outcome = state.phase === 'retiring'
          ? { ok: true, head: snapshot(state) }
          : head.publish(lock, prior, { ...state, controller: 'detached' });
        retained = undefined;
        return result;
      }, 'host-metadata').ok;
    },
    controllerCurrent(holder, lease) {
      return head.locked(lock => {
        const prior = head.read(lock);
        const state = prior?.state;
        // a stale or disconnected epoch cannot disclose any retained native payload
        if (poisoned || state === undefined || !available(state) || state.controller === 'detached' || retained === undefined
            || retained.epoch !== lease.epoch || state.lease?.epoch !== lease.epoch) return failure('refused');
        const binding = holderBinding(holder, head.scope);
        return isDeepStrictEqual(state.holder, binding) && admissible(lock, holder, binding, state.rac, retained.peer)
          ? { ok: true, head: snapshot(state) } : failure('refused');
      }, 'host-metadata').ok;
    },
    // enforce the inspected phase again while holding the native effect transaction
    // a numeric reply can wait briefly behind another controller grant before spending its own
    withNativeWrite(request, expectedCut, enqueue, observerRead, expectedPhase) {
      return head.locked(lock => {
        // enter the reentry guard even when this handle was poisoned while spending
        if (poisoned || typeof enqueue !== 'function' || retained === undefined) return failure('refused');
        let current = head.read(lock);
        if (current === undefined) return failure('refused');
        const state = current.state;
        // do not carry a boot-only read or a stale selected-effect decision across a phase change
        if (expectedPhase !== undefined && state.phase !== expectedPhase) return failure('stale');
        const binding = holderBinding(request.holder, head.scope);
        // only the live control proof can name an observer's advancing local cut
        const read = state.controller === 'observer' && observerRead !== undefined && settlementSource !== undefined
          ? takeCodexConductorControlAdmission(settlementSource, observerRead, 'observer-read') : undefined;
        const position = leaseSchema.parse({ epoch: request.lease.epoch, cut: read?.lease.cut ?? expectedCut });
        // freshly check the rac and host lifetimes as well as the exact approved bindings
        const peer = retained.peer;
        const live = () => retained?.peer === peer && retained.epoch === position.epoch
          && admissible(lock, request.holder, binding, state.rac, peer);
        if (!available(state) || state.controller === 'detached' || state.lease?.epoch !== position.epoch
            || position.cut < state.lease.cut || !isDeepStrictEqual(state.holder, binding) || !live()) return failure('refused');
        const method = request.method ?? null;
        const isMetadata = metadataFrame(state, method);
        // never widen the handshake notification into a request
        if (method === 'initialized' && request.id !== undefined) return failure('refused');
        const frame = method === 'initialized' && request.id === undefined
          ? undefined : grantInputSchema.parse({ method, id: request.id, lineSha256: request.lineSha256 });
        // an observer only writes the exact canonical metadata that the retained control validated
        if (state.controller === 'observer'
          ? read === undefined || read.holderId !== head.scope.holderId || read.generation !== head.scope.generation
            || state.phase !== 'effects-released' || method === null || !observerMetadata.has(method) || frame === undefined
            || !isDeepStrictEqual(read.lease, position) || !isDeepStrictEqual(read.frame, frame)
          : observerRead !== undefined || !isDeepStrictEqual(state.lease, position)) return failure('refused');
        // only the single reviewed lifecycle notification can omit a native id
        if (frame === undefined ? !isMetadata || !digest.safeParse(request.lineSha256).success : !routed(frame, position.epoch)) return failure('refused');
        if (!isMetadata) {
          // every effect must be one exact reviewed frame
          if (frame === undefined || state.phase === 'effects-released' && !committed(state)) return failure('refused');
          let next: State;
          // an actual fixed pre-write refresh error may only fence this holder, never release role effects
          if (fixedRefreshRefusal(frame)) {
            // do not replace any possible successful or already settled reply with a refusal
            if (state.grants.some(grant => frameKey(grant) === frameKey(frame))
                || typeof frame.id === 'number' && state.settledCallbacks?.ids.includes(frame.id)) return failure('refused');
            next = { ...state, phase: 'held' };
          } else {
            const index = state.grants.findIndex(grant => grant.status === 'dispatch-unknown' && frameKey(grant) === frameKey(frame)
              && grant.method === frame.method && grant.lineCommitment === head.commitment(frame, position, binding) && isDeepStrictEqual(grant.lease, position)
              && (state.phase === 'boot-selection' ? grant.refresh !== null : grant.refresh === null));
            // normal replies and effects still require their exact durable grant
            if (index < 0) return failure('refused');
            const grants = state.grants.map((grant, i) => i === index ? { ...grant, status: 'spent' as const } : grant);
            next = { ...state, grants };
          }
          // durably spend the accepted grant or fence the fixed refusal before calling the owning writer
          poisoned = true;
          fsyncSync(lock.fd);
          head.publish(lock, current, next);
          current = head.read(lock);
          // absence after publication is uncertainty, not a new writable head
          if (current === undefined) throw new Error(refused);
        }

        try {
          head.check(lock.fd);
          // nothing may enqueue after loss of the exact holder or peer-owned configuration
          if (lock.marker.reentered || !live() || read?.current() === false
              || !sameFile(current.stamp, lstatSync(join(lock.anchor, filename), { bigint: true }))) throw new Error(refused);
          const effect: unknown = enqueue();
          if (effect instanceof Promise) void effect.catch(() => undefined);
          // reject late, nested or drifted enqueue results without retrying a possible effect
          if (effect !== undefined || lock.marker.reentered || !live() || read?.current() === false
              || !sameFile(current.stamp, lstatSync(join(lock.anchor, filename), { bigint: true }))) throw new Error(refused);
          head.check(lock.fd);
          poisoned = false;
          return { ok: true, head: snapshot(current.state) };
        } catch {
          poisoned = true;
          // a fixed refresh refusal already durable in held state cannot be retried or released
          if (current.state.phase !== 'held') head.publish(lock, current, { ...current.state, phase: 'held' });
          return failure('refused');
        }
      }, request?.method === undefined && typeof request?.id === 'number' ? 'host-metadata' : 'try').ok;
    },
    // metadata has no writer; the socket rechecks disclosure when the actor responds
    admitSidecarRead(holder, peer, proof, frame) {
      return head.locked(lock => {
        if (poisoned || settlementSource === undefined || sidecarSource === undefined || codexConductorSidecarMutation(frame)) return failure('refused');
        const prior = head.read(lock);
        const observed = takeCodexConductorSidecarAdmission(settlementSource, proof);
        return prior !== undefined && observed !== undefined && sidecarCurrent(lock, prior.state, holder, peer, observed, frame)
          ? { ok: true, head: snapshot(prior.state) } : failure('refused');
      }, 'host-metadata').ok;
    },
    // write only through the separate spent sidecar commitment, never the native RPC writer
    withSidecarWrite(holder, peer, proof, supplied, enqueue) {
      return head.locked(lock => {
        if (poisoned || settlementSource === undefined || sidecarSource === undefined || typeof enqueue !== 'function') return failure('refused');
        const frame = Object.freeze(codexConductorSidecarMutationSchema.parse(supplied));
        const prior = head.read(lock);
        const observed = takeCodexConductorSidecarAdmission(settlementSource, proof);
        if (prior === undefined || observed === undefined || prior.state.holder === null || prior.state.lease === null
            || !sidecarCurrent(lock, prior.state, holder, peer, observed, frame)) return failure('refused');
        const state = prior.state;
        const binding = prior.state.holder;
        const lease = prior.state.lease;
        const commitment = head.sidecarCommitment(frame, lease, binding);
        const index = state.sidecarGrants.findIndex(value => value.status === 'dispatch-unknown' && value.frameCommitment === commitment
          && value.op === frame.op && value.operationId === frame.operationId && value.sequence === frame.sequence && isDeepStrictEqual(value.lease, lease));
        if (index < 0) return failure('refused');
        const next = { ...state, sidecarGrants: state.sidecarGrants.map((grant, position) =>
          index === position ? { ...grant, status: 'spent' as const } : grant) };
        // from this point ambiguity retains the spent grant even if enqueue is interrupted
        poisoned = true;
        fsyncSync(lock.fd);
        const outcome = head.publish(lock, prior, next);
        if (!outcome.ok) return failure('refused');
        const written = head.read(lock);
        if (written === undefined) return failure('refused');
        try {
          head.check(lock.fd);
          if (!sidecarCurrent(lock, written.state, holder, peer, observed, frame)
              || !sameFile(written.stamp, lstatSync(join(lock.anchor, filename), { bigint: true }))) throw new Error(refused);
          const ticket = Object.freeze(Object.create(null)) as CodexConductorSidecarDispatch;
          dispatches.set(ticket, { holder: binding, lease, frame, peer, metadataWrites: 0 });
          const attempted: unknown = enqueue(ticket);
          if (attempted instanceof Promise) void attempted.catch(() => undefined);
          // a nested or asynchronous operation cannot claim a synchronous enqueue
          if (attempted !== undefined || !sidecarCurrent(lock, written.state, holder, peer, observed, frame)
              || !sameFile(written.stamp, lstatSync(join(lock.anchor, filename), { bigint: true }))) throw new Error(refused);
          head.check(lock.fd);
          poisoned = false;
          return { ok: true, head: snapshot(written.state) };
        } catch {
          // actual actor uncertainty is never repaired by an automatically reissued grant
          head.publish(lock, written, { ...written.state, phase: 'held' });
          return failure('refused');
        }
      }).ok;
    },
    // protect exact helper stdio under the original active peer, holder and spent ticket
    withHelperWrite(holder, ticket, kind, line, current, enqueue) {
      return head.locked(lock => {
        const issued = dispatches.get(ticket);
        let prior = head.read(lock);
        // an unrelated watch ticket, lost lease or arbitrary write kind never acquires the helper writer
        if (poisoned || issued?.frame.op !== 'compact-helper.begin' || prior === undefined || !digest.safeParse(line).success
            || (kind !== 'metadata' && kind !== 'inference') || typeof current !== 'function' || typeof enqueue !== 'function') return failure('refused');
        const binding = holderBinding(holder, head.scope);
        const live = (state: State): boolean => state.phase === 'effects-released' && state.controller === 'active'
          && retained?.peer === issued.peer && retained.epoch === issued.lease.epoch && isDeepStrictEqual(state.lease, issued.lease)
          && isDeepStrictEqual(state.holder, binding) && isDeepStrictEqual(issued.holder, binding)
          && admissible(lock, holder, binding, state.rac, issued.peer) && current(snapshot(state)) === true
          && admissible(lock, holder, binding, state.rac, issued.peer);
        const commitment = head.sidecarCommitment(issued.frame, issued.lease, binding);
        const index = prior.state.sidecarGrants.findIndex(grant => grant.status === 'spent' && grant.frameCommitment === commitment);
        // only the exact current compiled actor may cross either metadata or inference write
        if (index < 0 || !live(prior.state)) return failure('refused');
        if (kind === 'inference') {
          // inference is one shot even if the helper transport or provider result is lost
          if (prior.state.sidecarGrants[index]!.helperInferenceCommitment !== undefined) return failure('refused');
          poisoned = true;
          const updated = head.publish(lock, prior, { ...prior.state, sidecarGrants: prior.state.sidecarGrants.map((grant, i) =>
            i === index ? { ...grant, helperInferenceCommitment: head.helperCommitment(commitment, line) } : grant) });
          prior = updated.ok ? head.read(lock) : undefined;
          // failed durability retains uncertainty and never grants a retry or a new Main writer
          if (prior === undefined) return failure('refused');
          poisoned = false;
        } else {
          // fixed helper metadata has a small lifetime allowance, independent of native Main ids
          if (issued.metadataWrites >= 8) return failure('refused');
          issued.metadataWrites++;
        }
        if (!live(prior.state) || !sameFile(prior.stamp, lstatSync(join(lock.anchor, filename), { bigint: true }))) return failure('refused');
        const effect: unknown = enqueue();
        // a failed helper write keeps its spent sidecar; only proved actual helper retirement may settle it
        if (effect instanceof Promise) void effect.catch(() => undefined);
        return effect === undefined && live(prior.state) && sameFile(prior.stamp, lstatSync(join(lock.anchor, filename), { bigint: true }))
          ? { ok: true, head: snapshot(prior.state) } : failure('refused');
      }).ok;
    },
    // the synchronous adapter accepts only one positively settled receipt
    settleSidecar(holder, proof) {
      return host.settleSidecarOutcome(holder, proof) === 'settled';
    },
    // physical actor settlement can finish an original committed operation after RAC transport loss
    settleSidecarOutcome(holder, proof) {
      const result = head.locked(lock => {
        if (poisoned || sidecarSource === undefined) return failure('refused');
        const prior = head.read(lock);
        const binding = holderBinding(holder, head.scope);
        if (prior === undefined || prior.state.phase !== 'effects-released' || !head.holderCurrent(binding, true)
            || !isDeepStrictEqual(prior.state.holder, binding)) return failure('refused');
        const ticket = takeCodexConductorSidecarSettlement(sidecarSource, proof);
        const issued = ticket === undefined ? undefined : dispatches.get(ticket);
        // an actor receipt still needs the exact ticket issued after this Head spent the grant
        if (ticket === undefined || issued === undefined || !isDeepStrictEqual(issued.holder, binding)) return failure('refused');
        const commitment = head.sidecarCommitment(issued.frame, issued.lease, binding);
        const index = prior.state.sidecarGrants.findIndex(grant => grant.status === 'spent' && grant.frameCommitment === commitment
          && isDeepStrictEqual(grant.lease, issued.lease) && grant.sequence === issued.frame.sequence);
        if (index < 0 || lock.marker.reentered || !head.holderCurrent(binding, true)) return failure('refused');
        // a renamed but unflushed head must not reopen this holder after an uncertain settlement write
        poisoned = true;
        const outcome = head.publish(lock, prior, { ...prior.state, sidecarGrants: prior.state.sidecarGrants.filter((_grant, position) => position !== index) });
        // clear the live fence only after the exact replacement is durably confirmed
        if (outcome.ok) {
          dispatches.delete(ticket);
          poisoned = false;
        }
        return outcome;
      }, 'host-metadata');
      // a failed publication after proof consumption is unknown, not safe to retry
      if (result.ok) return 'settled';
      return result.reason === 'busy' && sidecarSource !== undefined
        && codexConductorSidecarSettlementState(sidecarSource, proof) === 'available' ? 'busy' : 'refused';
    },
    // consume one genuine native proof under the same lock that spent the exact grant
    settleNative(holder, proof) {
      return head.locked(lock => {
        // no proof can repair a held head, an uncertain enqueue or an unbound source
        if (poisoned || settlementSource === undefined) return failure('refused');
        const prior = head.read(lock);
        const state = prior?.state;
        const binding = holderBinding(holder, head.scope);
        // preserve proof and state if this is no longer the exact live host and holder
        const live = () => head.holderCurrent(binding, true);
        // require the same admitted holder while permitting an older lease's exact native outcome
        if (prior === undefined || state?.phase !== 'effects-released' || !isDeepStrictEqual(state.holder, binding) || !live()) return failure('refused');
        const observation = takeCodexConductorNativeSettlement(settlementSource, proof);
        // a plain projection, old frame or proof for a different physical holder is not a settlement
        if (observation === undefined || observation.holderId !== head.scope.holderId || observation.generation !== head.scope.generation
            || !revision.safeParse(observation.nativeFrame).success || observation.nativeFrame <= state.nativeSettlementFrame) return failure('refused');
        const frame = grantInputSchema.parse(observation.frame);
        const position = leaseSchema.parse(observation.lease);
        // a generic rpc result never proves that compaction finished or that a refresh generation was applied
        const kind = observation.kind;
        const eligible = frame.method === null ? kind === 'question-resolved' || kind === 'tool-resolved' || kind === 'refresh-applied'
          : frame.method === 'thread/compact/start' ? kind === 'compact-completed' : kind === 'rpc-result' && settleableRequests.has(frame.method);
        // the proof still must follow the original activation cut in the same request namespace
        if (!eligible || observation.nativeFrame <= position.cut || !routed(frame, position.epoch)) return failure('refused');
        const commitment = head.commitment(frame, position, binding);
        // a cold restore remains pinned even if a matching-looking callback outcome is presented
        const index = state.grants.findIndex(grant => grant.status === 'spent' && grant.refresh === null
          && grant.method === frame.method && grant.id === frame.id && grant.lineCommitment === commitment && isDeepStrictEqual(grant.lease, position));
        // unmatched native results cannot discard unknown or differently bound grants
        if (index < 0) return failure('refused');
        let settledCallbacks = state.settledCallbacks;
        // retain callback replay evidence only within the actual holder's bounded native id window
        if (typeof frame.id === 'number') {
          const observedHigh = counter.parse(observation.callbackHigh);
          // out-of-order callback ids remain valid; only regression of the observed window is inconsistent
          if (observedHigh < frame.id || settledCallbacks !== null && observedHigh < settledCallbacks.highId) return failure('refused');
          const ids = [...(settledCallbacks?.ids ?? []), frame.id]
            .filter(value => value >= observedHigh - nativeCallbackWindow).sort((a, b) => a - b);
          settledCallbacks = { highId: observedHigh, ids };
        }
        // never publish after reentry or loss of the exact host birth
        if (lock.marker.reentered || !live()) return failure('refused');
        return head.publish(lock, prior, { ...state, nativeSettlementFrame: observation.nativeFrame, settledCallbacks,
          grants: state.grants.filter((_grant, i) => i !== index) });
      }, 'host-metadata').ok;
    },
    close: () => head.close(),
  };
  return Object.freeze(host);
}
