import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { constants as fsConstants, type BigIntStats } from 'node:fs';
import { lstat, mkdir, open, realpath, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { decodeStockOmxOwnerReceipt, stockOmxActiveContainmentDigest, type StockOmxOwnerReceipt } from './stock-omx-owner.js';
import type { StockOmxHolderEndpoint } from './stock-omx-holder-control.js';
import type { StockOmxHolderControl } from './stock-omx-provider-contract.js';
import { decodeStockOmxLaunchAttempt, observeRevokedStockOmxLaunchAttempt, readStockOmxLaunchAttemptEvidence, validateStockOmxLaunchAttempt, type StockOmxLaunchAttempt, type StockOmxLaunchAttemptSnapshot } from './stock-omx-launch-attempt.js';

const storeSchema = 'rac-stock-omx-conversation-store/v1' as const;
const recordSchema = 'rac-stock-omx-conversation/v1' as const;
const retirementSchema = 'rac-stock-omx-retirement-proof/v1' as const;
// give retained owner history headroom within a fixed byte ceiling
const maxStoreBytes = 4 * 1024 * 1024;
const maxConfiguredRecords = 256;
const maxArchivedOwners = 32;
const maxUnpublishedEntries = 1024;
const temporarySnapshotPattern = /^\.stock-omx-conversations-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/u;
const threadIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const boundedIdPattern = /^[A-Za-z0-9._:-]{1,160}$/u;
const rootIdPattern = /^root-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/iu;
const reservationIdPattern = /^reservation-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/iu;

type DirectoryIdentity = Readonly<{ path: string; device: bigint; inode: bigint; uid: number }>;
// the kernel owns this lock for the exact open file description, not a durable PID marker
type WriterLock = Readonly<{ handle: Awaited<ReturnType<typeof open>>; device: bigint; inode: bigint }>;

export type StockOmxConversationRootIdentity = Readonly<{
  device: string;
  inode: string;
  uid: number;
}>;

export type StockOmxRetirementProof = Readonly<{
  schema: typeof retirementSchema;
  proofId: string;
  threadId: string;
  rootId: string;
  recordGeneration: number;
  ownerId: string;
  wrapper: StockOmxOwnerReceipt['wrapper'];
  child: StockOmxOwnerReceipt['child'];
  basis: 'graceful-stop-receipt' | 'verified-process-exit';
  retiredAt: string;
}>;

type StockOmxLaunchClaim = Readonly<{ reservationId: string; generation: number }>;

export type StockOmxArchivedOwner = Readonly<{
  recordGeneration: number;
  owner: StockOmxOwnerReceipt;
  retirement: StockOmxRetirementProof;
  launchAttempt?: StockOmxLaunchAttempt;
  launchClaim?: StockOmxLaunchClaim;
  containmentDigest?: string;
}>;

export type StockOmxRetiredPreparation = Readonly<{
  attempt: StockOmxLaunchAttempt;
  basis: 'revoked-before-start' | 'contained-exit';
  launchClaim?: StockOmxLaunchClaim;
}>;

export type StockOmxForkSource = Readonly<{
  threadId: string;
  rootId: string;
  rootPath: string;
  recordGeneration: number;
  ownerId: string;
}>;

export type StockOmxForkEffect = Readonly<{
  schema: 'rac-stock-omx-fork-effect/v1';
  effectId: string;
  sourceThreadId: string;
  lastTurnId: string;
  phase: 'intent' | 'armed' | 'result';
  baselineThreadIds?: readonly string[];
  creatorAttemptId?: string;
  creatorHolder?: StockOmxForkCreatorHolder;
  childThreadId?: string;
}>;

export type StockOmxForkCreatorHolder = Readonly<{
  agentId: string;
  socket: string;
  pane: string;
  tmuxSocket: string;
  host: true;
  pid: number;
  startTime: string;
  stockOmxHolder: StockOmxHolderEndpoint;
  stockOmxAttempt: StockOmxLaunchAttempt;
  stockOmx: StockOmxHolderControl;
}>;

export type StockOmxConversationRecord = Readonly<{
  schema: typeof recordSchema;
  reservationId: string;
  threadId: string | null;
  rootId: string;
  rootPath: string;
  rootIdentity: StockOmxConversationRootIdentity;
  generation: number;
  phase: 'prepared' | 'committed';
  preparedAgentId?: string;
  abandonedAgentId?: string;
  claimedBy?: string;
  launchAttempt?: StockOmxLaunchAttempt;
  launchClaim?: StockOmxLaunchClaim;
  containmentDigest?: string;
  retiredPreparations?: readonly StockOmxRetiredPreparation[];
  operation: 'new' | 'fork' | 'cold-resume';
  owner: StockOmxOwnerReceipt | null;
  retirement?: StockOmxRetirementProof | null;
  forkSource: StockOmxForkSource | null;
  forkEffect?: StockOmxForkEffect;
  archivedOwners: readonly StockOmxArchivedOwner[];
}>;

export type StockOmxConversationStoreSnapshot = Readonly<{
  schema: typeof storeSchema;
  revision: number;
  maxRecords: number;
  records: readonly StockOmxConversationRecord[];
}>;

export type StockOmxConversationMutation = Readonly<{
  revision: number;
  record: StockOmxConversationRecord;
}>;

// a private store snapshot can be atomically replaced by another exact writer
export class StockOmxConversationSnapshotChanged extends Error {
  // preserve existing diagnostics while identifying only an inode race
  constructor() { super('stock OMX conversation store file changed'); }
}

const writeConflictMessages = {
  'local-write': 'stock OMX conversation write already in progress',
  'writer-lock': 'stock OMX conversation writer is unresolved',
  revision: 'stock OMX conversation revision changed',
  'attempt-evidence': 'stock OMX prepared attempt evidence changed',
} as const;

// a verified conflict can be retried only with a new snapshot and host evidence
export class StockOmxConversationWriteConflict extends Error {
  // keep the diagnostic independent of the retry classification
  constructor(readonly reason: keyof typeof writeConflictMessages) { super(writeConflictMessages[reason]); }
}

type MutableSnapshot = {
  schema: typeof storeSchema;
  revision: number;
  maxRecords: number;
  records: StockOmxConversationRecord[];
};

// reject path tokens and unbounded identifiers before they reach retained metadata
function requireId(value: unknown, label: string): string {
  // only bounded non-path identifiers are accepted
  if (typeof value !== 'string' || !boundedIdPattern.test(value) || value === '.' || value === '..') {
    throw new Error(`stock OMX ${label} is invalid`);
  }
  return value;
}

// accept only native Codex UUIDv7 thread identifiers
function requireThreadId(value: unknown): string {
  // a mapping cannot be keyed by an inferred or path-shaped thread identifier
  if (typeof value !== 'string' || !threadIdPattern.test(value)) throw new Error('stock OMX thread id is invalid');
  return value;
}

// retain only positive exact CAS counters
function requireGeneration(value: unknown, label: string, allowZero = false): number {
  // generations must remain safe integral counters
  if (!Number.isSafeInteger(value) || (value as number) < (allowZero ? 0 : 1)) {
    throw new Error(`stock OMX ${label} is invalid`);
  }
  return value as number;
}

// copy one bounded process identity from an owner or retirement receipt
function processIdentity(value: unknown, label: string): StockOmxOwnerReceipt['wrapper'] {
  const row = value as Partial<StockOmxOwnerReceipt['wrapper']> | null;
  // boot-qualified process identity is required in persisted evidence
  if (row === null || typeof row !== 'object' || !Number.isSafeInteger(row.pid) || (row.pid as number) <= 1
      || typeof row.startTime !== 'string' || row.startTime.length === 0 || row.startTime.length > 80
      || typeof row.bootId !== 'string' || row.bootId.length === 0 || row.bootId.length > 80
      || !Number.isSafeInteger(row.uid) || (row.uid as number) < 0) {
    throw new Error(`stock OMX ${label} process identity is invalid`);
  }
  return { pid: row.pid as number, startTime: row.startTime, bootId: row.bootId, uid: row.uid as number };
}

// normalize an actual verifier receipt before retaining it as routing evidence
function ownerReceipt(value: StockOmxOwnerReceipt): StockOmxOwnerReceipt {
  return decodeStockOmxOwnerReceipt(value);
}

// compare one exact boot-qualified process identity
function sameProcess(left: StockOmxOwnerReceipt['wrapper'], right: StockOmxOwnerReceipt['wrapper']): boolean {
  return left.pid === right.pid && left.startTime === right.startTime && left.bootId === right.bootId && left.uid === right.uid;
}

// normalize an independent retirement proof without treating it as owner authority
function retirementProof(value: StockOmxRetirementProof): StockOmxRetirementProof {
  const row = value as Partial<StockOmxRetirementProof> | null;
  // only the two independently verifiable retirement bases are accepted
  if (row === null || typeof row !== 'object' || row.schema !== retirementSchema
      || (row.basis !== 'graceful-stop-receipt' && row.basis !== 'verified-process-exit')
      || typeof row.retiredAt !== 'string' || row.retiredAt.length === 0 || row.retiredAt.length > 80
      || Number.isNaN(Date.parse(row.retiredAt))) {
    throw new Error('stock OMX retirement proof is invalid');
  }
  return {
    schema: row.schema,
    proofId: requireId(row.proofId, 'retirement proof id'),
    threadId: requireThreadId(row.threadId),
    rootId: requireRootId(row.rootId),
    recordGeneration: requireGeneration(row.recordGeneration, 'retirement generation'),
    ownerId: requireId(row.ownerId, 'retired owner id'),
    wrapper: processIdentity(row.wrapper, 'retired wrapper'),
    child: processIdentity(row.child, 'retired child'),
    basis: row.basis,
    retiredAt: row.retiredAt,
  };
}

// compare one normalized retirement proof without relying on object key order
function sameRetirement(left: StockOmxRetirementProof, right: StockOmxRetirementProof): boolean {
  return left.schema === right.schema && left.proofId === right.proofId && left.threadId === right.threadId
    && left.rootId === right.rootId && left.recordGeneration === right.recordGeneration
    && left.ownerId === right.ownerId && sameProcess(left.wrapper, right.wrapper)
    && sameProcess(left.child, right.child) && left.basis === right.basis && left.retiredAt === right.retiredAt;
}

// accept only store-generated root basenames
function requireRootId(value: unknown): string {
  // root identifiers cannot select a parent or caller-chosen path
  if (typeof value !== 'string' || !rootIdPattern.test(value)) throw new Error('stock OMX root id is invalid');
  return value;
}

// normalize one persisted generated-root inode identity
function rootIdentity(value: unknown): StockOmxConversationRootIdentity {
  const row = value as Partial<StockOmxConversationRootIdentity> | null;
  // exact decimal inode selectors and one host uid only
  if (row === null || typeof row !== 'object' || typeof row.device !== 'string' || !/^\d+$/u.test(row.device)
      || typeof row.inode !== 'string' || !/^\d+$/u.test(row.inode)
      || !Number.isSafeInteger(row.uid) || (row.uid as number) < 0) {
    throw new Error('stock OMX root identity is invalid');
  }
  return { device: row.device, inode: row.inode, uid: row.uid as number };
}

// bind durable attempt routing to this store's own generated root and sibling namespace
function launchAttempt(value: unknown, rootPath: string, rootDirectory: string): StockOmxLaunchAttempt {
  const attempt = decodeStockOmxLaunchAttempt(value);
  const structuredDirectory = dirname(dirname(rootDirectory));
  if (attempt.baseDirectory !== join(structuredDirectory, 'stock-omx-launch-attempts')
      || dirname(attempt.endpoint.socket) !== join(structuredDirectory, 'holders')
      || attempt.endpoint.stateRoot !== join(rootPath, '.omx', 'state')) throw new Error('stock OMX launch attempt root changed');
  return attempt;
}

// validate an existing durable digest before using it as immutable evidence
function requireContainmentDigest(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) throw new Error('stock OMX containment receipt digest is invalid');
  return value;
}

// normalize the exact contained creator handle needed for terminal pane cleanup
function forkCreatorHolder(value: unknown, rootPath: string, rootDirectory: string): StockOmxForkCreatorHolder {
  const row = value as Partial<StockOmxForkCreatorHolder> | null;
  // arbitrary holder fields, local aliases and incomplete births carry no cleanup authority
  if (row === null || typeof row !== 'object' || row.host !== true
      || typeof row.socket !== 'string' || !isAbsolute(row.socket) || row.socket.length > 4_096
      || typeof row.tmuxSocket !== 'string' || !isAbsolute(row.tmuxSocket) || row.tmuxSocket.length > 4_096
      || typeof row.pane !== 'string' || !/^%\d+$/u.test(row.pane)
      || !Number.isSafeInteger(row.pid) || (row.pid as number) <= 1
      || typeof row.startTime !== 'string' || !/^\d+$/u.test(row.startTime)) {
    throw new Error('stock OMX fork creator holder is invalid');
  }
  const attempt = launchAttempt(row.stockOmxAttempt, rootPath, rootDirectory);
  const control = row.stockOmx as Partial<StockOmxHolderControl> | null;
  const controlKeys = control === null || typeof control !== 'object' ? [] : Object.keys(control).sort();
  // endpoint and agent identity must remain the attempt-selected exact holder
  if (row.agentId !== attempt.agentId || !isDeepStrictEqual(row.stockOmxHolder, attempt.endpoint)) {
    throw new Error('stock OMX fork creator holder changed');
  }
  // exact generated-root routing is retained with the staged holder rather than inferred after a crash
  if (control === null || typeof control !== 'object'
      || !isDeepStrictEqual(controlKeys, ['generation', 'reservationId', 'rootId', 'rootPath', 'schema'])
      || control.schema !== 'rac-stock-omx-holder/v1'
      || control.rootPath !== rootPath || control.rootId !== rootPath.slice(rootDirectory.length + 1)
      || requireRootId(control.rootId) !== control.rootId || requireReservationId(control.reservationId) !== control.reservationId
      || !Number.isSafeInteger(control.generation) || Number(control.generation) < 1 || control.owner !== undefined) {
    throw new Error('stock OMX fork creator routing changed');
  }
  return {
    agentId: attempt.agentId, socket: row.socket, pane: row.pane, tmuxSocket: row.tmuxSocket,
    host: true, pid: row.pid as number, startTime: row.startTime,
    stockOmxHolder: structuredClone(attempt.endpoint), stockOmxAttempt: attempt,
    stockOmx: {
      schema: 'rac-stock-omx-holder/v1', rootId: control.rootId, rootPath,
      reservationId: control.reservationId, generation: control.generation as number,
    },
  };
}

// normalize one bounded fork effect journal without accepting caller paths or unknown phases
function forkEffect(value: unknown, source: StockOmxForkSource | null, rootPath: string, rootDirectory: string): StockOmxForkEffect | undefined {
  // only fork records may retain an effect journal
  if (value === undefined) return undefined;
  const row = value as Partial<StockOmxForkEffect> | null;
  // every effect is bound to the exact source thread and one settled turn
  if (row === null || typeof row !== 'object' || row.schema !== 'rac-stock-omx-fork-effect/v1'
      || source === null || row.sourceThreadId !== source.threadId
      || !['intent', 'armed', 'result'].includes(row.phase ?? '')) {
    throw new Error('stock OMX fork effect is invalid');
  }
  const phase = row.phase as StockOmxForkEffect['phase'];
  const baseline = row.baselineThreadIds;
  // only armed and resolved effects retain a complete bounded pre-effect catalog
  if (phase === 'intent' ? baseline !== undefined || row.childThreadId !== undefined
    : !Array.isArray(baseline) || baseline.length > 64 || new Set(baseline).size !== baseline.length) {
    throw new Error('stock OMX fork effect state is invalid');
  }
  const baselineThreadIds = baseline?.map(requireThreadId);
  const creatorAttemptId = row.creatorAttemptId === undefined ? undefined : requireId(row.creatorAttemptId, 'fork creator attempt');
  const creatorHolder = row.creatorHolder === undefined ? undefined : forkCreatorHolder(row.creatorHolder, rootPath, rootDirectory);
  const childThreadId = row.childThreadId === undefined ? undefined : requireThreadId(row.childThreadId);
  // creator cleanup identity is all-or-nothing and selects the same contained attempt
  if ((creatorAttemptId === undefined) !== (creatorHolder === undefined)
      || creatorHolder !== undefined && creatorHolder.stockOmxAttempt.attemptId !== creatorAttemptId) {
    throw new Error('stock OMX fork creator identity is invalid');
  }
  // only a result has one distinct child outside the frozen baseline
  if (phase === 'result' ? childThreadId === undefined || baselineThreadIds!.includes(childThreadId) || childThreadId === source.threadId
    : childThreadId !== undefined) {
    throw new Error('stock OMX fork effect result is invalid');
  }
  return {
    schema: row.schema, effectId: requireId(row.effectId, 'fork effect id'), sourceThreadId: source.threadId,
    lastTurnId: requireId(row.lastTurnId, 'fork boundary turn'), phase,
    ...(baselineThreadIds === undefined ? {} : { baselineThreadIds }),
    ...(creatorAttemptId === undefined ? {} : { creatorAttemptId }),
    ...(creatorHolder === undefined ? {} : { creatorHolder }),
    ...(childThreadId === undefined ? {} : { childThreadId }),
  };
}

// an exact host observation can establish terminal namespace ownership, never a local pid census
function terminalAttempt(snapshot: StockOmxLaunchAttemptSnapshot): boolean {
  const terminal = new Set(['absent', 'reused', 'boot-changed']);
  // a revoked gate can never admit a delayed writer even if its blocked monitor is still settling
  if (snapshot.gate === 'revoked') return snapshot.active === undefined;
  return snapshot.gate === 'started' && snapshot.prepared !== undefined
    && terminal.has(snapshot.monitorState ?? '') && terminal.has(snapshot.namespaceInitState ?? '');
}

// bind holder-side receipts to one exact durable fork journal and creator attempt
function forkReceiptMatches(
  effect: StockOmxForkEffect,
  attempt: StockOmxLaunchAttempt,
  snapshot: StockOmxLaunchAttemptSnapshot,
): boolean {
  const request = snapshot.forkRequest;
  const result = snapshot.forkResult;
  // a request receipt identifies the exact claim and source frontier before native stdin
  if (request !== undefined && (request.attemptId !== attempt.attemptId || request.claimId !== attempt.claimId
      || request.sourceThreadId !== effect.sourceThreadId || request.lastTurnId !== effect.lastTurnId)) return false;
  // a result receipt must embed that immutable request and return the journaled distinct child
  if (result !== undefined && (request === undefined || !isDeepStrictEqual(result.request, request)
      || result.childThreadId === effect.sourceThreadId)) return false;
  return true;
}

// classify one terminal contained creator without replaying an ambiguous native effect
function settledForkEffect(
  current: StockOmxConversationRecord,
  attempt: StockOmxLaunchAttempt,
  observed: StockOmxLaunchAttemptSnapshot,
  records: readonly StockOmxConversationRecord[],
): StockOmxForkEffect | undefined {
  const effect = current.forkEffect;
  // non-fork preparations retain no effect state
  if (effect === undefined) return undefined;
  if (!forkReceiptMatches(effect, attempt, observed)) throw new Error('stock OMX fork creator receipt changed');
  const request = observed.forkRequest;
  const result = observed.forkResult;
  // request-before-arm would bypass the durable effect boundary and remains unresolved
  if (effect.phase === 'intent') {
    if (request !== undefined || result !== undefined) throw new Error('stock OMX fork effect request preceded arming');
    return {
      schema: effect.schema, effectId: effect.effectId, sourceThreadId: effect.sourceThreadId,
      lastTurnId: effect.lastTurnId, phase: 'intent',
    };
  }
  // a completed journal must retain its exact holder result through terminal recovery
  if (effect.phase === 'result') {
    if (request === undefined || result === undefined || result.childThreadId !== effect.childThreadId) {
      throw new Error('stock OMX fork effect result receipt is unresolved');
    }
    return effect;
  }
  // no native request crossed stdin, so the same durable intent may be retried with a new creator
  if (request === undefined) {
    if (result !== undefined) throw new Error('stock OMX fork effect result lacks a request');
    return {
      schema: effect.schema, effectId: effect.effectId, sourceThreadId: effect.sourceThreadId,
      lastTurnId: effect.lastTurnId, phase: 'intent',
    };
  }
  // request-without-result is effect-unknown and must remain armed permanently
  if (result === undefined) return effect;
  const childThreadId = result.childThreadId;
  // an exact response still cannot collide with the baseline or another retained mapping
  if (effect.baselineThreadIds === undefined || effect.baselineThreadIds.includes(childThreadId)
      || records.some(record => record !== current && record.threadId === childThreadId)) {
    throw new Error('stock OMX recovered fork result changed');
  }
  return { ...effect, phase: 'result', childThreadId };
}

// accept only store-generated preparation identifiers
function requireReservationId(value: unknown): string {
  // reservations cannot be caller-selected path or thread aliases
  if (typeof value !== 'string' || !reservationIdPattern.test(value)) {
    throw new Error('stock OMX reservation id is invalid');
  }
  return value;
}

// prove one supplied base is an exact private canonical directory
async function privateDirectory(path: string): Promise<DirectoryIdentity> {
  const uid = process.getuid?.();
  const metadata = await lstat(path, { bigint: true });
  // mappings are retained only below a private host-owned canonical base
  if (uid === undefined || !isAbsolute(path) || await realpath(path) !== path || metadata.isSymbolicLink()
      || !metadata.isDirectory() || metadata.uid !== BigInt(uid) || (metadata.mode & 0o777n) !== 0o700n) {
    throw new Error('stock OMX conversation base is not private');
  }
  return { path, device: metadata.dev, inode: metadata.ino, uid };
}

// preserve legacy records without assigning them an inferred claim
function launchClaim(value: unknown, latestGeneration: number): StockOmxLaunchClaim | undefined {
  if (value === undefined) return undefined;
  const row = value as Partial<StockOmxLaunchClaim> | null;
  // coordinates have one reservation and a bounded initial claim generation
  if (row === null || typeof row !== 'object') throw new Error('stock OMX launch claim coordinates are invalid');
  const generation = requireGeneration(row.generation, 'launch claim generation');
  // a durable claim predates subsequent owner and retirement writes
  if (generation > latestGeneration) throw new Error('stock OMX launch claim generation changed');
  return { reservationId: requireReservationId(row.reservationId), generation };
}

// decode one record while binding its root to the fixed generated-root directory
function conversationRecord(value: unknown, rootDirectory: string): StockOmxConversationRecord {
  const row = value as Partial<StockOmxConversationRecord> | null;
  // every record has one exact schema and bounded lineage
  if (row === null || typeof row !== 'object' || row.schema !== recordSchema
      || (row.phase !== 'prepared' && row.phase !== 'committed')
      || (row.operation !== 'new' && row.operation !== 'fork' && row.operation !== 'cold-resume')
      || !Array.isArray(row.archivedOwners) || row.archivedOwners.length > maxArchivedOwners) {
    throw new Error('stock OMX conversation record is invalid');
  }
  const threadId = row.threadId === null ? null : requireThreadId(row.threadId);
  const reservationId = requireReservationId(row.reservationId);
  const rootId = requireRootId(row.rootId);
  const rootPath = join(rootDirectory, rootId);
  const retainedRoot = rootIdentity(row.rootIdentity);
  const generation = requireGeneration(row.generation, 'record generation');
  // persisted roots are derived, never accepted as arbitrary paths
  if (row.rootPath !== rootPath) throw new Error('stock OMX conversation root changed');
  const owner = row.owner === null ? null : ownerReceipt(row.owner as StockOmxOwnerReceipt);
  const retirement = row.retirement === undefined || row.retirement === null
    ? null : retirementProof(row.retirement as StockOmxRetirementProof);
  const claimedBy = row.claimedBy === undefined ? undefined : requireId(row.claimedBy, 'launch claim');
  const preparedAgentId = row.preparedAgentId === undefined ? undefined : requireId(row.preparedAgentId, 'prepared agent id');
  const abandonedAgentId = row.abandonedAgentId === undefined ? undefined : requireId(row.abandonedAgentId, 'abandoned agent id');
  const attempt = row.launchAttempt === undefined ? undefined : launchAttempt(row.launchAttempt, rootPath, rootDirectory);
  const claim = launchClaim(row.launchClaim, row.phase === 'prepared' ? generation : generation - 1);
  // coordinates are meaningful only for their exact stored contained attempt
  if (claim !== undefined && (attempt === undefined || claim.reservationId !== reservationId)) throw new Error('stock OMX launch claim coordinates changed');
  // only New carries its original RAC launch intent and any contained attempt must match it
  if (preparedAgentId !== undefined && (row.operation !== 'new' || attempt !== undefined && attempt.agentId !== preparedAgentId)) throw new Error('stock OMX prepared agent identity changed');
  // abandonment is terminal only for one exact unclaimed New reservation
  if (abandonedAgentId !== undefined && (row.operation !== 'new' || row.phase !== 'prepared' || owner !== null
      || preparedAgentId !== undefined || claimedBy !== undefined || attempt !== undefined)) throw new Error('stock OMX abandoned preparation is invalid');
  const containmentDigest = row.containmentDigest === undefined ? undefined : requireContainmentDigest(row.containmentDigest);
  // a contained claim and committed owner retain distinct preparation and active receipt phases
  if (attempt !== undefined && (row.phase === 'prepared' ? claimedBy !== attempt.claimId || containmentDigest !== undefined : containmentDigest === undefined)
      || attempt === undefined && containmentDigest !== undefined) throw new Error('stock OMX contained launch state is invalid');
  const retiredPreparations = row.retiredPreparations === undefined ? undefined : (() => {
    if (!Array.isArray(row.retiredPreparations) || row.retiredPreparations.length > maxArchivedOwners) throw new Error('stock OMX retired preparation metadata is invalid');
    return row.retiredPreparations.map(value => {
      if (value === null || typeof value !== 'object' || !['revoked-before-start', 'contained-exit'].includes(value.basis)) throw new Error('stock OMX retired preparation is invalid');
      const historicalClaim = launchClaim(value.launchClaim, generation - 1);
      return { attempt: launchAttempt(value.attempt, rootPath, rootDirectory), basis: value.basis,
        ...(historicalClaim === undefined ? {} : { launchClaim: historicalClaim }) } as StockOmxRetiredPreparation;
    });
  })();
  // committed records must have evidence and prepared records must not
  if ((row.phase === 'committed') !== (owner !== null) || row.phase === 'committed' && claimedBy !== undefined || (owner !== null && owner.threadId !== threadId)
      || (row.phase === 'committed' && threadId === null)
      || (row.phase === 'prepared' && row.operation === 'cold-resume' && threadId === null)
      || (row.phase === 'prepared' && row.operation === 'new' && threadId !== null)
      || (row.phase === 'prepared' && retirement !== null)) {
    throw new Error('stock OMX conversation owner state is invalid');
  }
  // an active retirement proof belongs only to this exact committed owner generation
  if (retirement !== null && (owner === null || threadId === null || retirement.threadId !== threadId
      || retirement.rootId !== rootId || retirement.recordGeneration !== generation
      || retirement.ownerId !== owner.ownerId || !sameProcess(retirement.wrapper, owner.wrapper)
      || !sameProcess(retirement.child, owner.child))) {
    throw new Error('stock OMX conversation retirement proof is invalid');
  }
  let forkSource: StockOmxForkSource | null = null;
  // a fork source is valid only for fork preparation and its descendants
  if (row.forkSource !== null && row.forkSource !== undefined) {
    const source = row.forkSource as Partial<StockOmxForkSource>;
    const sourceRootId = requireRootId(source.rootId);
    forkSource = {
      threadId: requireThreadId(source.threadId), rootId: sourceRootId,
      rootPath: join(rootDirectory, sourceRootId),
      recordGeneration: requireGeneration(source.recordGeneration, 'fork source generation'),
      ownerId: requireId(source.ownerId, 'fork source owner id'),
    };
    // persisted source paths are fixed derivations too
    if (source.rootPath !== forkSource.rootPath) throw new Error('stock OMX fork source root changed');
  }
  // new mappings cannot smuggle a source and forks require one
  if ((row.operation === 'new' && forkSource !== null) || (row.operation === 'fork' && forkSource === null)) {
    throw new Error('stock OMX fork source is invalid');
  }
  const effect = forkEffect(row.forkEffect, forkSource, rootPath, rootDirectory);
  // active forks require a journal, while cold Resume preserves only an already-resolved fork lineage
  if (row.operation === 'fork' ? effect === undefined
    : row.operation === 'new' ? effect !== undefined
      : forkSource === null ? effect !== undefined : effect?.phase !== 'result') {
    throw new Error('stock OMX fork effect is missing');
  }
  // staged holder routing remains inside this exact reservation and never points at a future CAS generation
  if (effect?.creatorHolder !== undefined && (effect.creatorHolder.stockOmx.rootId !== rootId
      || effect.creatorHolder.stockOmx.rootPath !== rootPath
      || row.operation === 'fork' && effect.creatorHolder.stockOmx.reservationId !== reservationId
      || effect.creatorHolder.stockOmx.generation > generation)) {
    throw new Error('stock OMX fork creator routing changed');
  }
  // a resolved contained effect remains tied to its live or archived creator attempt
  if (effect?.creatorAttemptId !== undefined
      && attempt?.attemptId !== effect.creatorAttemptId
      && !retiredPreparations?.some(entry => entry.attempt.attemptId === effect.creatorAttemptId && entry.basis === 'contained-exit')) {
    throw new Error('stock OMX fork effect creator changed');
  }
  const archivedOwners = row.archivedOwners.map(value => {
    const archived = value as Partial<StockOmxArchivedOwner> | null;
    // every archived generation carries its exact owner and retirement proof
    if (archived === null || typeof archived !== 'object') throw new Error('stock OMX archived owner is invalid');
    const retainedOwner = ownerReceipt(archived.owner as StockOmxOwnerReceipt);
    const retirement = retirementProof(archived.retirement as StockOmxRetirementProof);
    const recordGeneration = requireGeneration(archived.recordGeneration, 'archived generation');
    // the proof must retire the archived owner at that exact archived generation
    if (retirement.threadId !== retainedOwner.threadId || retirement.recordGeneration !== recordGeneration
        || retirement.ownerId !== retainedOwner.ownerId || !sameProcess(retirement.wrapper, retainedOwner.wrapper)
        || !sameProcess(retirement.child, retainedOwner.child)) {
      throw new Error('stock OMX archived owner proof is invalid');
    }
    const historicalAttempt = archived.launchAttempt === undefined ? undefined : launchAttempt(archived.launchAttempt, join(rootDirectory, retirement.rootId), rootDirectory);
    const historicalClaim = launchClaim(archived.launchClaim, recordGeneration - 1);
    const historicalDigest = archived.containmentDigest === undefined ? undefined : requireContainmentDigest(archived.containmentDigest);
    // a committed claim cannot outlive its matching archived attempt identity
    if ((historicalAttempt === undefined) !== (historicalDigest === undefined) || historicalClaim !== undefined && historicalAttempt === undefined) throw new Error('stock OMX archived containment evidence is invalid');
    return { recordGeneration, owner: retainedOwner, retirement, ...(historicalAttempt === undefined ? {} : { launchAttempt: historicalAttempt, containmentDigest: historicalDigest }),
      ...(historicalClaim === undefined ? {} : { launchClaim: historicalClaim }) };
  });
  return {
    schema: recordSchema, reservationId, threadId, rootId, rootPath, rootIdentity: retainedRoot,
    generation, phase: row.phase, operation: row.operation,
    owner, retirement, forkSource, archivedOwners, ...(claimedBy === undefined ? {} : { claimedBy }),
    ...(preparedAgentId === undefined ? {} : { preparedAgentId }), ...(abandonedAgentId === undefined ? {} : { abandonedAgentId }),
    ...(attempt === undefined ? {} : { launchAttempt: attempt }), ...(claim === undefined ? {} : { launchClaim: claim }),
    ...(containmentDigest === undefined ? {} : { containmentDigest }),
    ...(retiredPreparations === undefined ? {} : { retiredPreparations }),
    ...(effect === undefined ? {} : { forkEffect: effect }),
  };
}

// decode the bounded exact store body and reject duplicate thread or root keys
function storeSnapshot(value: unknown, rootDirectory: string): MutableSnapshot {
  const row = value as Partial<MutableSnapshot> | null;
  // the store schema and configured bound are immutable
  if (row === null || typeof row !== 'object' || row.schema !== storeSchema || !Array.isArray(row.records)
      || !Number.isSafeInteger(row.maxRecords) || (row.maxRecords as number) < 1
      || (row.maxRecords as number) > maxConfiguredRecords || row.records.length > (row.maxRecords as number)) {
    throw new Error('stock OMX conversation store is invalid');
  }
  const records = row.records.map(value => conversationRecord(value, rootDirectory));
  const threadIds = records.flatMap(record => record.threadId === null ? [] : [record.threadId]);
  const threads = new Set(threadIds);
  const roots = new Set(records.map(record => record.rootId));
  const reservations = new Set(records.map(record => record.reservationId));
  const preparedAgents = records.flatMap(record => record.phase === 'prepared' && record.preparedAgentId !== undefined ? [record.preparedAgentId] : []);
  // each record must be exact by both thread and generated root
  if (threads.size !== threadIds.length || roots.size !== records.length || reservations.size !== records.length || new Set(preparedAgents).size !== preparedAgents.length) {
    throw new Error('stock OMX conversation store has duplicate mappings');
  }
  return {
    schema: storeSchema,
    revision: requireGeneration(row.revision, 'store revision', true),
    maxRecords: row.maxRecords as number,
    records,
  };
}

export class StockOmxConversationStore {
  private writing = false;

  // retain only the identities created or verified by the factory methods
  private constructor(
    private readonly base: DirectoryIdentity,
    private readonly roots: DirectoryIdentity,
  ) {}

  // create a fresh store and root namespace without adopting prior contents
  static async create(basePath: string, maxRecords = 128): Promise<StockOmxConversationStore> {
    const base = await privateDirectory(basePath);
    // a configured ceiling must remain within the compiled metadata bound
    if (!Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > maxConfiguredRecords) {
      throw new Error('stock OMX max records is invalid');
    }
    const rootsPath = join(base.path, 'stock-omx-roots');
    await mkdir(rootsPath, { mode: 0o700 });
    const roots = await privateDirectory(rootsPath);
    const store = new StockOmxConversationStore(base, roots);
    await store.writeInitial({ schema: storeSchema, revision: 0, maxRecords, records: [] });
    return store;
  }

  // reopen only the fixed store and generated-root namespace below the private base
  static async open(basePath: string): Promise<StockOmxConversationStore> {
    const base = await privateDirectory(basePath);
    const roots = await privateDirectory(join(base.path, 'stock-omx-roots'));
    const store = new StockOmxConversationStore(base, roots);
    await store.snapshot();
    return store;
  }

  // return one bounded routing snapshot without inspecting any live OMX state
  async snapshot(): Promise<StockOmxConversationStoreSnapshot> {
    const snapshot = await this.readSnapshot();
    return structuredClone(snapshot) as StockOmxConversationStoreSnapshot;
  }

  // prepare one fresh New mapping under an exclusively created generated root
  async prepareNew(input: Readonly<{ expectedRevision: number; agentId?: string }>): Promise<StockOmxConversationMutation> {
    const agentId = input.agentId === undefined ? undefined : requireId(input.agentId, 'prepared agent id');
    return this.mutate(input.expectedRevision, async snapshot => {
      // a retried durably selected launch must reuse its exact existing root rather than leak another
      if (agentId !== undefined && snapshot.records.some(record => record.preparedAgentId === agentId && record.phase === 'prepared')) throw new Error('stock OMX prepared agent already exists');
      await this.requireCapacity(snapshot);
      const root = await this.createGeneratedRoot();
      const record: StockOmxConversationRecord = {
        schema: recordSchema, reservationId: this.createReservationId(), threadId: null, ...root,
        generation: 1, phase: 'prepared', operation: 'new',
        ...(agentId === undefined ? {} : { preparedAgentId: agentId }),
        owner: null, retirement: null, forkSource: null, archivedOwners: [],
      };
      snapshot.records.push(record);
      return record;
    });
  }

  // prepare a fresh child root while preserving the source's archived lineage
  async prepareFork(input: Readonly<{
    sourceThreadId: string;
    lastTurnId: string;
    expectedSourceGeneration: number;
    expectedRevision: number;
  }>): Promise<StockOmxConversationMutation> {
    const sourceThreadId = requireThreadId(input.sourceThreadId);
    const lastTurnId = requireId(input.lastTurnId, 'fork boundary turn');
    return this.mutate(input.expectedRevision, async snapshot => {
      const source = this.exactRecord(snapshot, sourceThreadId, input.expectedSourceGeneration);
      // only an evidenced source can seed a fork
      if (source.phase !== 'committed' || source.owner === null) throw new Error('stock OMX fork source is not committed');
      await this.requireCapacity(snapshot);
      const root = await this.createGeneratedRoot();
      const record: StockOmxConversationRecord = {
        schema: recordSchema, reservationId: this.createReservationId(), threadId: null, ...root,
        generation: 1, phase: 'prepared', operation: 'fork', owner: null,
        retirement: null,
        forkSource: {
          threadId: source.owner.threadId, rootId: source.rootId, rootPath: source.rootPath,
          recordGeneration: source.generation, ownerId: source.owner.ownerId,
        },
        forkEffect: {
          schema: 'rac-stock-omx-fork-effect/v1', effectId: `fork-effect-${randomUUID()}`,
          sourceThreadId: source.owner.threadId, lastTurnId, phase: 'intent',
        },
        archivedOwners: structuredClone(source.archivedOwners),
      };
      snapshot.records.push(record);
      return record;
    });
  }

  // persist the exact contained creator handle before any native catalog or effect request
  async stageForkCreator(input: Readonly<{
    reservationId: string;
    effectId: string;
    creatorHolder: StockOmxForkCreatorHolder;
    expectedGeneration: number;
    expectedRevision: number;
  }>): Promise<StockOmxConversationMutation> {
    const reservationId = requireReservationId(input.reservationId);
    const effectId = requireId(input.effectId, 'fork effect id');
    return this.mutate(input.expectedRevision, async snapshot => {
      const current = this.exactReservation(snapshot, reservationId, input.expectedGeneration);
      const effect = current.forkEffect;
      const attempt = current.launchAttempt;
      // only the exact claimed contained creator can replace the prior cleanup handle
      if (current.phase !== 'prepared' || current.operation !== 'fork' || current.owner !== null
          || current.threadId !== null || current.claimedBy === undefined || attempt === undefined
          || effect?.effectId !== effectId || effect.phase === 'result') {
        throw new Error('stock OMX fork creator cannot be staged');
      }
      const holder = forkCreatorHolder(input.creatorHolder, current.rootPath, this.roots.path);
      // current holder and claim must select the same controller-leased attempt
      if (!isDeepStrictEqual(holder.stockOmxAttempt, attempt) || holder.agentId !== attempt.agentId
          || current.claimedBy !== attempt.claimId || holder.stockOmx.rootId !== current.rootId
          || holder.stockOmx.rootPath !== current.rootPath || holder.stockOmx.reservationId !== current.reservationId
          || holder.stockOmx.generation !== current.generation + 1) {
        throw new Error('stock OMX fork creator changed');
      }
      const staged: StockOmxConversationRecord = {
        ...current, generation: current.generation + 1,
        forkEffect: { ...effect, creatorAttemptId: attempt.attemptId, creatorHolder: holder },
      };
      this.replaceRecord(snapshot, current.reservationId, staged);
      return staged;
    });
  }

  // freeze the complete pre-effect child catalog before the native fork request may run
  async armForkEffect(input: Readonly<{
    reservationId: string;
    effectId: string;
    baselineThreadIds: readonly string[];
    expectedGeneration: number;
    expectedRevision: number;
  }>): Promise<StockOmxConversationMutation> {
    const reservationId = requireReservationId(input.reservationId);
    const effectId = requireId(input.effectId, 'fork effect id');
    // normalize every candidate before entering the store transaction
    const baselineThreadIds = input.baselineThreadIds.map(requireThreadId);
    // duplicate or excessive baseline identities cannot support unique reconciliation
    if (baselineThreadIds.length > 64 || new Set(baselineThreadIds).size !== baselineThreadIds.length) throw new Error('stock OMX fork effect baseline is invalid');
    return this.mutate(input.expectedRevision, async snapshot => {
      const current = this.exactReservation(snapshot, reservationId, input.expectedGeneration);
      const effect = current.forkEffect;
      // only the exact claimed intent can cross the irreversible request boundary
      if (current.phase !== 'prepared' || current.operation !== 'fork' || current.owner !== null
          || current.threadId !== null || current.claimedBy === undefined || effect?.effectId !== effectId
          || effect.phase !== 'intent' || baselineThreadIds.includes(effect.sourceThreadId)
          || current.launchAttempt !== undefined && (effect.creatorAttemptId !== current.launchAttempt.attemptId
            || effect.creatorHolder === undefined)) {
        throw new Error('stock OMX fork effect cannot be armed');
      }
      const armed: StockOmxConversationRecord = {
        ...current, generation: current.generation + 1,
        forkEffect: {
          ...effect, phase: 'armed', baselineThreadIds: [...baselineThreadIds],
          ...(current.launchAttempt === undefined ? {} : { creatorAttemptId: current.launchAttempt.attemptId }),
        },
      };
      this.replaceRecord(snapshot, current.reservationId, armed);
      return armed;
    });
  }

  // retain one exact native child before the creator connection may be retired
  async recordForkResult(input: Readonly<{
    reservationId: string;
    effectId: string;
    childThreadId: string;
    expectedGeneration: number;
    expectedRevision: number;
  }>): Promise<StockOmxConversationMutation> {
    const reservationId = requireReservationId(input.reservationId);
    const effectId = requireId(input.effectId, 'fork effect id');
    const childThreadId = requireThreadId(input.childThreadId);
    return this.mutate(input.expectedRevision, async snapshot => {
      const current = this.exactReservation(snapshot, reservationId, input.expectedGeneration);
      const effect = current.forkEffect;
      // result publication is one-way and remains tied to the current exact creator claim
      if (current.phase !== 'prepared' || current.operation !== 'fork' || current.owner !== null
          || current.threadId !== null || current.claimedBy === undefined || effect?.effectId !== effectId
          || effect.phase !== 'armed' || effect.baselineThreadIds === undefined
          || childThreadId === effect.sourceThreadId || effect.baselineThreadIds.includes(childThreadId)
          || snapshot.records.some(record => record !== current && record.threadId === childThreadId)) {
        throw new Error('stock OMX fork effect result changed');
      }
      const attempt = current.launchAttempt;
      // contained publication independently requires the exact response receipt written before delivery
      if (attempt !== undefined) {
        const retained = await readStockOmxLaunchAttemptEvidence(attempt);
        if (!forkReceiptMatches(effect, attempt, retained) || retained.forkRequest === undefined
            || retained.forkResult?.childThreadId !== childThreadId) {
          throw new Error('stock OMX fork effect result receipt is unresolved');
        }
      }
      const recorded: StockOmxConversationRecord = {
        ...current, generation: current.generation + 1,
        forkEffect: {
          ...effect, phase: 'result', childThreadId,
          ...(current.launchAttempt === undefined ? {} : { creatorAttemptId: current.launchAttempt.attemptId }),
        },
      };
      this.replaceRecord(snapshot, current.reservationId, recorded);
      return recorded;
    });
  }

  // durably claim one prepared root before a process can be created for it
  async claimPrepared(input: Readonly<{ reservationId: string; claimId: string; attempt?: StockOmxLaunchAttempt; expectedGeneration: number; expectedRevision: number }>): Promise<StockOmxConversationMutation> {
    const reservationId = requireReservationId(input.reservationId);
    const claimId = requireId(input.claimId, 'launch claim');
    return this.mutate(input.expectedRevision, async snapshot => {
      const current = this.exactReservation(snapshot, reservationId, input.expectedGeneration);
      // a surviving, uncertain or abandoned allocation never authorizes a replacement
      if (current.phase !== 'prepared' || current.owner !== null || current.claimedBy !== undefined || current.abandonedAgentId !== undefined) throw new Error('stock OMX conversation launch already claimed');
      const attempt = input.attempt === undefined ? undefined : launchAttempt(input.attempt, current.rootPath, this.roots.path);
      // the exact initial RAC agent intent owns contained New allocation
      if (current.preparedAgentId !== undefined && attempt?.agentId !== current.preparedAgentId) throw new Error('stock OMX prepared agent identity changed');
      // a durable contained launch must be armed and bound before any holder can open
      if (attempt !== undefined && (attempt.claimId !== claimId || await validateStockOmxLaunchAttempt(attempt) !== 'armed')) throw new Error('stock OMX prepared launch attempt changed');
      const generation = current.generation + 1;
      const claimed: StockOmxConversationRecord = { ...current, claimedBy: claimId, generation,
        ...(attempt === undefined ? {} : { launchAttempt: attempt, launchClaim: { reservationId, generation } }) };
      this.replaceRecord(snapshot, current.reservationId, claimed);
      return claimed;
    });
  }

  // retain one intentionally abandoned New allocation while making it permanently unclaimable
  async abandonPreparedNew(input: Readonly<{ reservationId: string; agentId: string; expectedGeneration: number; expectedRevision: number }>): Promise<StockOmxConversationMutation> {
    const reservationId = requireReservationId(input.reservationId);
    const agentId = requireId(input.agentId, 'prepared agent id');
    return this.mutate(input.expectedRevision, async snapshot => {
      const current = this.exactReservation(snapshot, reservationId, input.expectedGeneration);
      if (current.phase !== 'prepared' || current.operation !== 'new' || current.owner !== null
          || current.preparedAgentId !== agentId || current.claimedBy !== undefined || current.launchAttempt !== undefined
          || current.abandonedAgentId !== undefined) throw new Error('stock OMX New preparation cannot be abandoned');
      const { preparedAgentId: _preparedAgentId, ...remaining } = current;
      const abandoned: StockOmxConversationRecord = { ...remaining, generation: current.generation + 1, abandonedAgentId: agentId };
      this.replaceRecord(snapshot, reservationId, abandoned);
      return abandoned;
    });
  }

  // retire one exact ownerless attempt only after a revoked gate or an independent host terminal observation
  async settlePreparedAttempt(input: Readonly<{ reservationId: string; expectedGeneration: number; expectedRevision: number; claimId: string; observed: StockOmxLaunchAttemptSnapshot }>): Promise<StockOmxConversationMutation> {
    const reservationId = requireReservationId(input.reservationId);
    return this.mutate(input.expectedRevision, async snapshot => {
      const current = this.exactReservation(snapshot, reservationId, input.expectedGeneration);
      const attempt = current.launchAttempt;
      // settlement retires only the exact creator attempt after classifying its immutable fork receipts
      if (current.phase !== 'prepared' || current.owner !== null || attempt === undefined || current.claimedBy !== input.claimId
          || !isDeepStrictEqual(attempt, input.observed.attempt)
          || !terminalAttempt(input.observed)) throw new Error('stock OMX prepared attempt retirement is unresolved');
      const gate = await validateStockOmxLaunchAttempt(attempt);
      // a revoked gate proves no writer could execute, even with a partial pre-release receipt
      const retained = gate === 'revoked' ? await observeRevokedStockOmxLaunchAttempt(attempt) : await readStockOmxLaunchAttemptEvidence(attempt);
      // compare durable receipt bytes independently of the host process terminal observation
      if (gate !== input.observed.gate || gate !== 'revoked' && (!isDeepStrictEqual(retained.prepared, input.observed.prepared)
          || !isDeepStrictEqual(retained.active, input.observed.active)
          || !isDeepStrictEqual(retained.terminal, input.observed.terminal)
          || !isDeepStrictEqual(retained.forkRequest, input.observed.forkRequest)
          || !isDeepStrictEqual(retained.forkResult, input.observed.forkResult))) {
        throw new StockOmxConversationWriteConflict('attempt-evidence');
      }
      const reconciledEffect = settledForkEffect(current, attempt, retained, snapshot.records);
      const { claimedBy: _claim, launchAttempt: _attempt, launchClaim: claim, ...remaining } = current;
      const archived = current.retiredPreparations ?? [];
      // never truncate unresolved launch attempt evidence or silently evict its lineage
      if (archived.length >= maxArchivedOwners) throw new Error('stock OMX retired preparation bound reached');
      const settled: StockOmxConversationRecord = {
        ...remaining, generation: current.generation + 1,
        ...(reconciledEffect === undefined ? {} : { forkEffect: reconciledEffect }),
        retiredPreparations: [...archived, { attempt, basis: gate === 'revoked' ? 'revoked-before-start' : 'contained-exit',
          ...(claim === undefined ? {} : { launchClaim: claim }) }],
      };
      this.replaceRecord(snapshot, reservationId, settled);
      return settled;
    });
  }

  // bind the exact creator-returned child thread before fork activation begins
  async bindPreparedThread(input: Readonly<{
    reservationId: string;
    threadId: string;
    claimId?: string;
    expectedGeneration: number;
    expectedRevision: number;
  }>): Promise<StockOmxConversationMutation> {
    const reservationId = requireReservationId(input.reservationId);
    const threadId = requireThreadId(input.threadId);
    return this.mutate(input.expectedRevision, async snapshot => {
      const current = this.exactReservation(snapshot, reservationId, input.expectedGeneration);
      // only an ownerless prepared Fork may accept its server-returned child id
      if (current.phase !== 'prepared' || current.operation !== 'fork' || current.owner !== null
          || current.threadId !== null) {
        throw new Error('stock OMX fork reservation cannot bind a thread');
      }
      const effect = current.forkEffect;
      // thread publication consumes only the durable result for this exact child
      if (effect?.phase !== 'result' || effect.childThreadId !== threadId) throw new Error('stock OMX fork effect result is unresolved');
      // the exact creator claim is released only after its independently proved retirement
      const { claimedBy, launchAttempt: attempt, launchClaim: claim, ...remaining } = current;
      if (claimedBy !== input.claimId) throw new Error('stock OMX fork creator claim changed');
      // an existing retained thread cannot be rebound to a second root
      if (snapshot.records.some(record => record !== current && record.threadId === threadId)) {
        throw new Error('stock OMX prepared thread already exists');
      }
      const archived = current.retiredPreparations ?? [];
      // a contained fork creator must have issued its durable exact terminal receipt before exposing a thread
      if (attempt !== undefined) {
        const retained = await readStockOmxLaunchAttemptEvidence(attempt);
        if (retained.gate !== 'started' || retained.terminal === undefined || retained.active === undefined
            || retained.forkRequest === undefined || retained.forkResult?.childThreadId !== threadId
            || !forkReceiptMatches(effect, attempt, retained) || archived.length >= maxArchivedOwners) {
          throw new Error('stock OMX fork creator containment retirement is unproved');
        }
      }
      // a recovered result remains bound to the terminal creator attempt archived during recovery
      if (attempt === undefined && effect.creatorAttemptId !== undefined) {
        const creator = archived.find(entry => entry.attempt.attemptId === effect.creatorAttemptId && entry.basis === 'contained-exit');
        // archived recovery still reads the exact immutable receipt instead of trusting catalog inference
        if (creator === undefined) throw new Error('stock OMX fork creator containment retirement is unproved');
        const retained = await readStockOmxLaunchAttemptEvidence(creator.attempt);
        if (retained.gate !== 'started' || retained.terminal === undefined
            || retained.forkRequest === undefined || retained.forkResult?.childThreadId !== threadId
            || !forkReceiptMatches(effect, creator.attempt, retained)) {
          throw new Error('stock OMX fork creator containment retirement is unproved');
        }
      }
      const bound: StockOmxConversationRecord = { ...remaining, threadId, generation: current.generation + 1,
        ...(attempt === undefined ? {} : { retiredPreparations: [...archived, { attempt, basis: 'contained-exit',
          ...(claim === undefined ? {} : { launchClaim: claim }) }] }) };
      this.replaceRecord(snapshot, current.reservationId, bound);
      return bound;
    });
  }

  // commit a prepared New, Fork, or cold Resume only after an actual owner receipt
  async commitPrepared(input: Readonly<{
    reservationId: string;
    expectedGeneration: number;
    expectedRevision: number;
    claimId?: string;
    owner: StockOmxOwnerReceipt;
  }>): Promise<StockOmxConversationMutation> {
    const reservationId = requireReservationId(input.reservationId);
    const owner = ownerReceipt(input.owner);
    return this.mutate(input.expectedRevision, async snapshot => {
      const current = this.exactReservation(snapshot, reservationId, input.expectedGeneration);
      // concurrent or already committed writers cannot advance the preparation
      if (current.phase !== 'prepared' || current.owner !== null) throw new Error('stock OMX conversation is not prepared');
      const { claimedBy, ...remaining } = current;
      if (claimedBy !== input.claimId) throw new Error('stock OMX owner launch claim changed');
      // an actual returned thread cannot collide with a retained mapping
      if (snapshot.records.some(record => record !== current && record.threadId === owner.threadId)) {
        throw new Error('stock OMX owner receipt thread already exists');
      }
      // Fork must be bound before activation and every bound preparation must match its receipt
      if ((current.operation === 'fork' && current.threadId === null)
          || (current.threadId !== null && current.threadId !== owner.threadId)) {
        throw new Error('stock OMX owner receipt thread changed');
      }
      const previous = current.archivedOwners.at(-1)?.owner;
      // a cold Resume must prove a genuinely new owner
      if (current.operation === 'cold-resume' && previous?.ownerId === owner.ownerId) {
        throw new Error('stock OMX resumed owner was not replaced');
      }
      let containmentDigest: string | undefined;
      // bind a contained owner to the actual holder's durable active receipt before publication
      if (current.launchAttempt !== undefined) {
        const retained = await readStockOmxLaunchAttemptEvidence(current.launchAttempt);
        if (retained.gate !== 'started' || retained.active === undefined || retained.terminal !== undefined || !sameProcess(retained.active.wrapper, owner.wrapper)
            || owner.containment === undefined || !isDeepStrictEqual(owner.containment.attempt, current.launchAttempt) || !isDeepStrictEqual(owner.containment.active, retained.active)) throw new Error('stock OMX owner containment is unproved');
        containmentDigest = stockOmxActiveContainmentDigest(retained.active);
      }
      const committed: StockOmxConversationRecord = {
        ...remaining, threadId: owner.threadId, generation: current.generation + 1, phase: 'committed', owner, retirement: null,
        ...(containmentDigest === undefined ? {} : { containmentDigest }),
      };
      this.replaceRecord(snapshot, current.reservationId, committed);
      return committed;
    });
  }

  // durably bind one graceful holder receipt to the exact committed owner generation
  async recordRetirement(input: Readonly<{
    threadId: string;
    expectedGeneration: number;
    expectedRevision: number;
    retirement: StockOmxRetirementProof;
  }>): Promise<StockOmxConversationMutation> {
    const threadId = requireThreadId(input.threadId);
    const retirement = retirementProof(input.retirement);
    return this.mutate(input.expectedRevision, async snapshot => {
      const current = this.exactRecord(snapshot, threadId, input.expectedGeneration);
      // only an unresolved committed owner can publish its exact terminal receipt
      if (current.phase !== 'committed' || current.owner === null || current.retirement != null) {
        throw new Error('stock OMX conversation retirement is already resolved');
      }
      // proof identity is a second independent owner and generation CAS fence
      if (retirement.threadId !== current.threadId || retirement.rootId !== current.rootId
          || retirement.recordGeneration !== current.generation || retirement.ownerId !== current.owner.ownerId
          || !sameProcess(retirement.wrapper, current.owner.wrapper) || !sameProcess(retirement.child, current.owner.child)) {
        throw new Error('stock OMX retirement proof does not match current owner');
      }
      const recorded: StockOmxConversationRecord = { ...current, retirement };
      this.replaceRecord(snapshot, current.reservationId, recorded);
      return recorded;
    });
  }

  // prepare cold Resume on the exact mapped root after independent retirement proof
  async prepareColdResume(input: Readonly<{
    threadId: string;
    expectedGeneration: number;
    expectedRevision: number;
    retirement: StockOmxRetirementProof;
  }>): Promise<StockOmxConversationMutation> {
    const threadId = requireThreadId(input.threadId);
    const retirement = retirementProof(input.retirement);
    return this.mutate(input.expectedRevision, async snapshot => {
      const current = this.exactRecord(snapshot, threadId, input.expectedGeneration);
      // a pending or unknown writer must be resolved outside this routing store
      if (current.phase !== 'committed' || current.owner === null) throw new Error('stock OMX conversation has an unresolved writer');
      // only the durably recorded exact receipt can be consumed by this same CAS mutation
      if (current.retirement == null || !sameRetirement(current.retirement, retirement)
          || retirement.threadId !== current.threadId || retirement.rootId !== current.rootId
          || retirement.recordGeneration !== current.generation || retirement.ownerId !== current.owner.ownerId
          || !sameProcess(retirement.wrapper, current.owner.wrapper) || !sameProcess(retirement.child, current.owner.child)) {
        throw new Error('stock OMX retirement proof does not match current owner');
      }
      // preserve the complete bounded archived lineage rather than truncating it
      if (current.archivedOwners.length >= maxArchivedOwners) throw new Error('stock OMX archived owner bound reached');
      const { launchAttempt: priorAttempt, launchClaim: priorClaim, containmentDigest: priorDigest, preparedAgentId: _newAgent, ...previous } = current;
      const prepared: StockOmxConversationRecord = {
        ...previous,
        reservationId: this.createReservationId(),
        generation: current.generation + 1,
        phase: 'prepared',
        operation: 'cold-resume',
        owner: null,
        retirement: null,
        archivedOwners: [...current.archivedOwners, {
          recordGeneration: current.generation, owner: current.owner, retirement,
          ...(priorAttempt === undefined ? {} : { launchAttempt: priorAttempt, containmentDigest: priorDigest }),
          ...(priorClaim === undefined ? {} : { launchClaim: priorClaim }),
        }],
      };
      this.replaceRecord(snapshot, current.reservationId, prepared);
      return prepared;
    });
  }

  // ensure the exact store identity remains under the retained canonical base
  private async verifyDirectories(): Promise<void> {
    const [base, roots] = await Promise.all([privateDirectory(this.base.path), privateDirectory(this.roots.path)]);
    // directory replacement cannot redirect retained routing writes
    if (base.device !== this.base.device || base.inode !== this.base.inode || base.uid !== this.base.uid
        || roots.device !== this.roots.device || roots.inode !== this.roots.inode || roots.uid !== this.roots.uid) {
      throw new Error('stock OMX conversation directories changed');
    }
  }

  // derive the only persistent metadata pathname
  private storePath(): string {
    return join(this.base.path, 'stock-omx-conversations.json');
  }

  // derive the fixed private kernel-lock inode pathname
  private lockPath(): string {
    return join(this.base.path, '.stock-omx-conversations.lock');
  }

  // publish the initial store with exclusive no-follow creation
  private async writeInitial(snapshot: MutableSnapshot): Promise<void> {
    const bytes = this.encode(snapshot);
    await this.verifyDirectories();
    const handle = await open(this.storePath(), fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await this.syncBase();
  }

  // read and freeze the exact bounded metadata file
  private async readSnapshot(): Promise<MutableSnapshot> {
    await this.verifyDirectories();
    // only a private regular metadata file is readable
    const privateSnapshot = (info: BigIntStats): boolean => info.isFile() && !info.isSymbolicLink()
      && info.uid === BigInt(this.base.uid) && (info.mode & 0o777n) === 0o600n && info.size <= BigInt(maxStoreBytes);
    const frozen = await lstat(this.storePath(), { bigint: true });
    // initial permissions and file shape must be exact
    if (!privateSnapshot(frozen)) throw new Error('stock OMX conversation store file changed');
    const handle = await open(this.storePath(), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      const opened = await handle.stat({ bigint: true });
      // a malformed file or mount transition is never a publication race
      if (!privateSnapshot(opened) || opened.dev !== frozen.dev) throw new Error('stock OMX conversation store file changed');
      // retry only a replacement inode, not a device or in-place metadata change
      if (opened.ino !== frozen.ino) throw new StockOmxConversationSnapshotChanged();
      // the opened file must still be the frozen pathname
      if (opened.size !== frozen.size) {
        throw new Error('stock OMX conversation store file changed');
      }
      const bytes = await handle.readFile();
      const final = await lstat(this.storePath(), { bigint: true });
      // an untrusted pathname replacement is not a transient metadata write
      if (!privateSnapshot(final) || final.dev !== opened.dev) throw new Error('stock OMX conversation store file changed');
      // an atomic replacement cannot be mixed with bytes from the earlier inode
      if (final.ino !== opened.ino) throw new StockOmxConversationSnapshotChanged();
      // in-place mutation is not a retryable publication race
      if (final.size !== opened.size
          || final.mtimeNs !== opened.mtimeNs || final.ctimeNs !== opened.ctimeNs) {
        throw new Error('stock OMX conversation store file changed');
      }
      let value: unknown;
      try {
        value = JSON.parse(bytes.toString('utf8')) as unknown;
      } catch {
        throw new Error('stock OMX conversation store is not JSON');
      }
      const snapshot = storeSnapshot(value, this.roots.path);
      await Promise.all(snapshot.records.map(record => this.verifyRecordRoot(record)));
      return snapshot;
    } finally {
      await handle.close();
    }
  }

  // serialize one exact CAS mutation behind an exclusive private lock
  private async mutate(
    expectedRevision: number,
    update: (snapshot: MutableSnapshot) => Promise<StockOmxConversationRecord>,
  ): Promise<StockOmxConversationMutation> {
    requireGeneration(expectedRevision, 'expected revision', true);
    // one instance cannot overlap its own transaction attempts
    if (this.writing) throw new StockOmxConversationWriteConflict('local-write');
    this.writing = true;
    let lock: WriterLock | undefined;
    try {
      lock = await this.acquireLock();
      await this.verifyWriterLock(lock);
      const snapshot = await this.readSnapshot();
      // exact store revision is the cross-process CAS gate
      if (snapshot.revision !== expectedRevision) throw new StockOmxConversationWriteConflict('revision');
      // a crashed writer can leave only unpublished transaction data before its CAS effect
      await this.reconcileUnpublished(snapshot, lock);
      const record = await update(snapshot);
      snapshot.revision += 1;
      // a replaced lock inode cannot authorize publishing a new store revision
      await this.verifyWriterLock(lock);
      await this.writeSnapshot(snapshot);
      return { revision: snapshot.revision, record: structuredClone(record) };
    } finally {
      // the kernel releases the lock even on controller process death
      try { if (lock !== undefined) await lock.handle.close(); }
      finally { this.writing = false; }
    }
  }

  // acquire a kernel lock on one stable private inode; never delete an ambiguous legacy lock
  private async acquireLock(): Promise<WriterLock> {
    await this.verifyDirectories();
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(this.lockPath(), fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW, 0o600);
    } catch (error) {
      // a legacy directory or foreign symlink never becomes authority to mutate the store
      if (['EISDIR', 'ELOOP', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw new Error('stock OMX conversation writer is unresolved');
      throw error;
    }
    try {
      const metadata = await handle.stat({ bigint: true });
      const lock = { handle, device: metadata.dev, inode: metadata.ino };
      await this.verifyWriterLock(lock);
      // flock inherits the exact open description, so its successful exit leaves the parent fd locked
      const acquired = await new Promise<boolean>((resolve, reject) => {
        const child = spawn('/usr/bin/flock', ['--exclusive', '--nonblock', '--conflict-exit-code', '75', '3'], { stdio: ['ignore', 'ignore', 'ignore', handle.fd] });
        child.once('error', reject);
        // distinguish only flock's explicit conflict code from other subprocess failures
        child.once('exit', code => {
          // acknowledge whether the exact inherited file description locked successfully
          if (code === 0 || code === 75) resolve(code === 0);
          else reject(new Error('stock OMX conversation writer is unresolved'));
        });
      });
      await this.verifyWriterLock(lock);
      // a replaced or unsafe lock fails verification before it can qualify for retry
      if (!acquired) throw new StockOmxConversationWriteConflict('writer-lock');
      return lock;
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  // keep the kernel lock and its private pathname bound to the same single-link inode
  private async verifyWriterLock(lock: WriterLock): Promise<void> {
    await this.verifyDirectories();
    const [opened, current] = await Promise.all([lock.handle.stat({ bigint: true }), lstat(this.lockPath(), { bigint: true })]);
    // neither a foreign alias nor an unlinked/replaced inode can fence another controller
    if (!opened.isFile() || !current.isFile() || current.isSymbolicLink() || opened.nlink !== 1n || current.nlink !== 1n
        || opened.uid !== BigInt(this.base.uid) || current.uid !== BigInt(this.base.uid)
        || (opened.mode & 0o777n) !== 0o600n || (current.mode & 0o777n) !== 0o600n
        || opened.dev !== lock.device || opened.ino !== lock.inode || current.dev !== lock.device || current.ino !== lock.inode) {
      throw new Error('stock OMX conversation writer lock changed');
    }
  }

  // reclaim only exact unpublished files and empty pre-commit roots under the kernel writer lock
  private async reconcileUnpublished(snapshot: MutableSnapshot, lock: WriterLock): Promise<void> {
    const [baseEntries, rootEntries] = await Promise.all([readdir(this.base.path), readdir(this.roots.path)]);
    // a malformed or excessive namespace is not permission for broad cleanup
    if (baseEntries.length + rootEntries.length > maxUnpublishedEntries) throw new Error('stock OMX unpublished transaction bound reached');
    const retainedRoots = new Set(snapshot.records.map(record => record.rootId));
    for (const name of baseEntries) {
      // the store's own exclusive temporary filenames are the only file cleanup candidates
      if (!temporarySnapshotPattern.test(name)) continue;
      const path = join(this.base.path, name);
      const frozen = await lstat(path, { bigint: true });
      if (!frozen.isFile() || frozen.isSymbolicLink() || frozen.nlink !== 1n || frozen.uid !== BigInt(this.base.uid)
          || (frozen.mode & 0o777n) !== 0o600n || frozen.size > BigInt(maxStoreBytes)) throw new Error('stock OMX unpublished transaction changed');
      await this.verifyWriterLock(lock);
      const current = await lstat(path, { bigint: true });
      // skip no unknown or replaced inode; only this unpublished snapshot can be removed
      if (current.dev !== frozen.dev || current.ino !== frozen.ino || current.size !== frozen.size) throw new Error('stock OMX unpublished transaction changed');
      await unlink(path);
    }
    for (const name of rootEntries) {
      // a supported holder cannot launch before its generated root is committed to the store
      if (retainedRoots.has(name)) continue;
      if (!rootIdPattern.test(name)) throw new Error('stock OMX unrecorded root is unresolved');
      const path = join(this.roots.path, name);
      const frozen = await privateDirectory(path);
      const entries = await readdir(path);
      // never remove contents of an unrecorded root; only an empty pre-publication allocation is reclaimable
      if (entries.length !== 0) throw new Error('stock OMX unrecorded root is unresolved');
      await this.verifyWriterLock(lock);
      const current = await privateDirectory(path);
      if (frozen.device !== current.device || frozen.inode !== current.inode || frozen.uid !== current.uid) throw new Error('stock OMX unrecorded root changed');
      await rmdir(path);
    }
  }

  // create one unpredictable root below the fixed namespace with exclusive mkdir
  private async createGeneratedRoot(): Promise<Readonly<{
    rootId: string;
    rootPath: string;
    rootIdentity: StockOmxConversationRootIdentity;
  }>> {
    const rootId = `root-${randomUUID()}`;
    const rootPath = join(this.roots.path, rootId);
    await this.verifyDirectories();
    await mkdir(rootPath, { mode: 0o700 });
    const created = await privateDirectory(rootPath);
    // the canonical root must remain the fixed generated child
    if (created.path !== rootPath) throw new Error('stock OMX generated root changed');
    return {
      rootId, rootPath,
      rootIdentity: { device: String(created.device), inode: String(created.inode), uid: created.uid },
    };
  }

  // refuse same-path root replacement instead of adopting it on reopen
  private async verifyRecordRoot(record: StockOmxConversationRecord): Promise<void> {
    const current = await privateDirectory(record.rootPath);
    // every mapping remains pinned to the exclusively created root inode
    if (String(current.device) !== record.rootIdentity.device || String(current.inode) !== record.rootIdentity.inode
        || current.uid !== record.rootIdentity.uid || current.uid !== this.base.uid) {
      throw new Error('stock OMX conversation root changed');
    }
    // an active contained record must keep its exact private launch receipt reachable
    if (record.launchAttempt !== undefined) {
      await validateStockOmxLaunchAttempt(record.launchAttempt);
      if (record.containmentDigest !== undefined) {
        const retained = await readStockOmxLaunchAttemptEvidence(record.launchAttempt);
        // this is a byte binding only; process liveness is always checked by the host verifier
        if (retained.active === undefined || stockOmxActiveContainmentDigest(retained.active) !== record.containmentDigest) throw new Error('stock OMX retained containment changed');
      }
    }
  }

  // allocate one opaque preparation key that cannot be confused with a root or thread
  private createReservationId(): string {
    return `reservation-${randomUUID()}`;
  }

  // reject new mappings before creating a root when the store is full
  private async requireCapacity(snapshot: MutableSnapshot): Promise<void> {
    // retained records are never silently evicted or deleted
    if (snapshot.records.length >= snapshot.maxRecords) throw new Error('stock OMX conversation record bound reached');
  }

  // require one exact record generation for per-thread CAS
  private exactRecord(snapshot: MutableSnapshot, threadId: string, expectedGeneration: number): StockOmxConversationRecord {
    requireGeneration(expectedGeneration, 'expected record generation');
    const record = snapshot.records.find(candidate => candidate.threadId === threadId);
    // unknown threads cannot be adopted and stale generations cannot advance
    if (record === undefined) throw new Error('stock OMX conversation is unknown');
    // the exact record generation is the thread-local CAS gate
    if (record.generation !== expectedGeneration) throw new Error('stock OMX conversation generation changed');
    return record;
  }

  // require one exact prepared reservation generation for commit CAS
  private exactReservation(snapshot: MutableSnapshot, reservationId: string, expectedGeneration: number): StockOmxConversationRecord {
    requireGeneration(expectedGeneration, 'expected record generation');
    const record = snapshot.records.find(candidate => candidate.reservationId === reservationId);
    // unknown reservations are never inferred from roots or threads
    if (record === undefined) throw new Error('stock OMX conversation reservation is unknown');
    // the exact record generation is the reservation-local CAS gate
    if (record.generation !== expectedGeneration) throw new Error('stock OMX conversation generation changed');
    return record;
  }

  // replace one already-proven thread mapping without altering record order
  private replaceRecord(snapshot: MutableSnapshot, currentReservationId: string, replacement: StockOmxConversationRecord): void {
    const index = snapshot.records.findIndex(record => record.reservationId === currentReservationId);
    // replacement is allowed only for a previously resolved exact record
    if (index < 0) throw new Error('stock OMX conversation is unknown');
    snapshot.records[index] = replacement;
  }

  // encode metadata inside the fixed persistent size ceiling
  private encode(snapshot: MutableSnapshot): Buffer {
    const bytes = Buffer.from(`${JSON.stringify(snapshot)}\n`, 'utf8');
    // bounded records must also fit the aggregate byte ceiling
    if (bytes.byteLength > maxStoreBytes) throw new Error('stock OMX conversation metadata bound reached');
    return bytes;
  }

  // atomically replace the exact metadata file and fsync the containing directory
  private async writeSnapshot(snapshot: MutableSnapshot): Promise<void> {
    const bytes = this.encode(snapshot);
    const temporary = join(this.base.path, `.stock-omx-conversations-${randomUUID()}.tmp`);
    let created = false;
    try {
      await this.verifyDirectories();
      const handle = await open(temporary, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
      created = true;
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await this.verifyDirectories();
      await this.readSnapshot();
      await rename(temporary, this.storePath());
      created = false;
      await this.syncBase();
      await this.readSnapshot();
    } finally {
      // clean only this transaction's exact unpublished temporary file
      if (created) await unlink(temporary).catch(() => undefined);
    }
  }

  // durably publish directory entry changes below the exact private base
  private async syncBase(): Promise<void> {
    const directory = await open(this.base.path, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
}
