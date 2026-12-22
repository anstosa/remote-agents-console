import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { constants as fsConstants, readFileSync, readlinkSync } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type {
  StockOmxActiveContainment,
  StockOmxContainmentExitProof,
  StockOmxContainmentProcess,
  StockOmxPreparedContainment,
} from './stock-omx-containment.js';
import {
  createStockOmxHolderEndpoint,
  decodeStockOmxHolderEndpoint,
  type StockOmxHolderEndpoint,
} from './stock-omx-holder-control.js';

const attemptSchema = 'rac-stock-omx-launch-attempt/v1' as const;
const attemptPrefix = 'attempt-';
const attemptPattern = /^attempt-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/iu;
const generationPattern = /^gate-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/iu;
const claimPattern = /^claim-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/iu;
const boundedIdPattern = /^[A-Za-z0-9._:-]{1,160}$/u;
const maxEvidenceBytes = 64 * 1024;

type DirectoryIdentity = Readonly<{ device: string; inode: string; uid: number }>;
type GateState = 'armed' | 'started' | 'revoked';

export type StockOmxLaunchAttempt = Readonly<{
  schema: typeof attemptSchema;
  attemptId: string;
  claimId: string;
  agentId: string;
  gateGeneration: string;
  holderGeneration: string;
  endpoint: StockOmxHolderEndpoint;
  baseDirectory: string;
  attemptDirectory: string;
  baseIdentity: DirectoryIdentity;
  holderDirectoryIdentity: DirectoryIdentity;
  attemptIdentity: DirectoryIdentity;
  armedIdentity: DirectoryIdentity;
  controllerLockIdentity: DirectoryIdentity;
}>;

export type StockOmxLaunchAttemptReservation = Readonly<{
  agentId: string;
  holderDirectory: string;
  stateRoot: string;
}>;

export type StockOmxLaunchAttemptProcessState = 'alive' | 'absent' | 'reused' | 'boot-changed' | 'ambiguous';

export type StockOmxForkRequestReceipt = Readonly<{
  schema: 'rac-stock-omx-fork-request/v1';
  attemptId: string;
  claimId: string;
  requestId: string;
  sourceThreadId: string;
  lastTurnId: string;
  requestSha256: string;
}>;

export type StockOmxForkResultReceipt = Readonly<{
  schema: 'rac-stock-omx-fork-result/v1';
  request: StockOmxForkRequestReceipt;
  childThreadId: string;
  responseSha256: string;
}>;

export type StockOmxContainedHolderRoute = Readonly<{
  schema: 'rac-stock-omx-contained-holder-route/v1';
  attemptId: string;
  claimId: string;
  agentId: string;
  dataSocket: string;
  controlSocket: string;
  pane: string;
  tmuxSocket: string;
  generationTag: string;
}>;

export type StockOmxLaunchAttemptSnapshot = Readonly<{
  attempt: StockOmxLaunchAttempt;
  gate: GateState;
  prepared?: StockOmxPreparedContainment;
  active?: StockOmxActiveContainment;
  terminal?: StockOmxContainmentExitProof;
  holderRoute?: StockOmxContainedHolderRoute;
  forkRequest?: StockOmxForkRequestReceipt;
  forkResult?: StockOmxForkResultReceipt;
  monitorState?: StockOmxLaunchAttemptProcessState;
  namespaceInitState?: StockOmxLaunchAttemptProcessState;
}>;

type BigDirectoryIdentity = Readonly<{ device: bigint; inode: bigint; uid: number }>;

const nativeThreadIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const digestPattern = /^[a-f0-9]{64}$/u;

// normalize one pre-respawn route to the exact attempt-selected holder generation
function decodeContainedHolderRoute(value: unknown, attempt: StockOmxLaunchAttempt): StockOmxContainedHolderRoute {
  const row = value as Partial<StockOmxContainedHolderRoute> | null;
  const keys = row === null || typeof row !== 'object' ? [] : Object.keys(row).sort();
  const expected = ['agentId', 'attemptId', 'claimId', 'controlSocket', 'dataSocket', 'generationTag', 'pane', 'schema', 'tmuxSocket'];
  const dataSocket = join(dirname(attempt.endpoint.socket), `${attempt.agentId}.sock`);
  // only the generated attempt, fixed sockets and exact tmux pane tag may select cleanup authority
  if (row === null || typeof row !== 'object' || !isDeepStrictEqual(keys, expected)
      || row.schema !== 'rac-stock-omx-contained-holder-route/v1'
      || row.attemptId !== attempt.attemptId || row.claimId !== attempt.claimId || row.agentId !== attempt.agentId
      || row.dataSocket !== dataSocket || Buffer.byteLength(dataSocket) > 107
      || row.controlSocket !== attempt.endpoint.socket || row.dataSocket === row.controlSocket
      || typeof row.pane !== 'string' || !/^%\d+$/u.test(row.pane)
      || typeof row.tmuxSocket !== 'string' || !isAbsolute(row.tmuxSocket) || row.tmuxSocket.length > 4_096
      || row.generationTag !== attempt.gateGeneration) {
    throw new Error('stock OMX contained holder route is invalid');
  }
  return {
    schema: row.schema, attemptId: attempt.attemptId, claimId: attempt.claimId,
    agentId: attempt.agentId, dataSocket, controlSocket: attempt.endpoint.socket,
    pane: row.pane, tmuxSocket: row.tmuxSocket, generationTag: attempt.gateGeneration,
  };
}

// normalize one holder-observed fork request without retaining raw RPC bytes
function decodeForkRequestReceipt(value: unknown, attempt: StockOmxLaunchAttempt): StockOmxForkRequestReceipt {
  const row = value as Partial<StockOmxForkRequestReceipt> | null;
  const keys = row === null || typeof row !== 'object' ? [] : Object.keys(row).sort();
  const expected = ['attemptId', 'claimId', 'lastTurnId', 'requestId', 'requestSha256', 'schema', 'sourceThreadId'];
  // request identity, creator claim, source frontier and byte digest are all mandatory
  if (row === null || typeof row !== 'object' || !isDeepStrictEqual(keys, expected)
      || row.schema !== 'rac-stock-omx-fork-request/v1'
      || row.attemptId !== attempt.attemptId || row.claimId !== attempt.claimId
      || typeof row.requestId !== 'string' || !boundedIdPattern.test(row.requestId)
      || typeof row.sourceThreadId !== 'string' || !nativeThreadIdPattern.test(row.sourceThreadId)
      || typeof row.lastTurnId !== 'string' || !boundedIdPattern.test(row.lastTurnId)
      || typeof row.requestSha256 !== 'string' || !digestPattern.test(row.requestSha256)) {
    throw new Error('stock OMX fork request receipt is invalid');
  }
  return {
    schema: row.schema, attemptId: attempt.attemptId, claimId: attempt.claimId,
    requestId: row.requestId, sourceThreadId: row.sourceThreadId,
    lastTurnId: row.lastTurnId, requestSha256: row.requestSha256,
  };
}

// normalize one exact matching native response receipt
function decodeForkResultReceipt(
  value: unknown,
  attempt: StockOmxLaunchAttempt,
  request?: StockOmxForkRequestReceipt,
): StockOmxForkResultReceipt {
  const row = value as Partial<StockOmxForkResultReceipt> | null;
  const keys = row === null || typeof row !== 'object' ? [] : Object.keys(row).sort();
  const expected = ['childThreadId', 'request', 'responseSha256', 'schema'];
  // a child result cannot exist without its exact immutable request receipt
  if (row === null || typeof row !== 'object' || !isDeepStrictEqual(keys, expected)
      || row.schema !== 'rac-stock-omx-fork-result/v1'
      || typeof row.childThreadId !== 'string' || !nativeThreadIdPattern.test(row.childThreadId)
      || row.childThreadId === request?.sourceThreadId
      || typeof row.responseSha256 !== 'string' || !digestPattern.test(row.responseSha256)) {
    throw new Error('stock OMX fork result receipt is invalid');
  }
  const retainedRequest = decodeForkRequestReceipt(row.request, attempt);
  // native root forks always return a distinct child
  if (row.childThreadId === retainedRequest.sourceThreadId) throw new Error('stock OMX fork result child changed');
  // result and request files must retain one byte-equivalent request identity
  if (request !== undefined && !isDeepStrictEqual(retainedRequest, request)) {
    throw new Error('stock OMX fork result request changed');
  }
  return {
    schema: row.schema, request: retainedRequest,
    childThreadId: row.childThreadId, responseSha256: row.responseSha256,
  };
}

// fsync one exact directory after a durable namespace mutation
async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// observe one canonical private directory without following aliases
async function privateDirectory(path: string): Promise<BigDirectoryIdentity> {
  const uid = process.getuid?.();
  const metadata = await lstat(path, { bigint: true });
  // only one canonical owner-private directory can hold durable launch authority
  if (uid === undefined || !isAbsolute(path) || await realpath(path) !== path || metadata.isSymbolicLink()
      || !metadata.isDirectory() || metadata.uid !== BigInt(uid) || (metadata.mode & 0o777n) !== 0o700n) {
    throw new Error('stock OMX launch attempt directory is invalid');
  }
  return { device: metadata.dev, inode: metadata.ino, uid };
}

// serialize a bigint directory identity for durable evidence
function publicIdentity(identity: BigDirectoryIdentity): DirectoryIdentity {
  return { device: identity.device.toString(), inode: identity.inode.toString(), uid: identity.uid };
}

// validate one serialized identity before comparing it to the filesystem
function decodeIdentity(value: unknown): DirectoryIdentity {
  const row = value as Partial<DirectoryIdentity> | null;
  // decimal device and inode selectors bind one same-uid directory
  if (row === null || typeof row !== 'object' || typeof row.device !== 'string' || !/^\d+$/u.test(row.device)
      || typeof row.inode !== 'string' || !/^\d+$/u.test(row.inode)
      || !Number.isSafeInteger(row.uid) || (row.uid as number) < 0) {
    throw new Error('stock OMX launch attempt identity is invalid');
  }
  return { device: row.device, inode: row.inode, uid: row.uid as number };
}

// bind the controller lock to one stable private empty file
async function requireControllerLock(attempt: StockOmxLaunchAttempt): Promise<void> {
  const metadata = await lstat(join(attempt.attemptDirectory, 'controller.lock'), { bigint: true });
  const expected = attempt.controllerLockIdentity;
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1n || metadata.size !== 0n
      || (metadata.mode & 0o777n) !== 0o600n || metadata.uid !== BigInt(expected.uid)
      || String(metadata.dev) !== expected.device || String(metadata.ino) !== expected.inode) {
    throw new Error('stock OMX launch attempt controller lock changed');
  }
}

// hold the exact kernel open-file-description lock until the claim settles or its controller dies
// a child may inherit this exact open file description and keep the lease alive
export type StockOmxAttemptControllerRelease = (() => Promise<void>) & { readonly descriptor: number };

export async function acquireStockOmxAttemptController(attempt: StockOmxLaunchAttempt): Promise<StockOmxAttemptControllerRelease | undefined> {
  await validateStockOmxLaunchAttempt(attempt);
  const path = join(attempt.attemptDirectory, 'controller.lock');
  const handle = await open(path, fsConstants.O_RDWR | fsConstants.O_NOFOLLOW);
  try {
    const metadata = await handle.stat({ bigint: true });
    const expected = attempt.controllerLockIdentity;
    // verify the opened descriptor, not just the pathname
    if (!metadata.isFile() || metadata.nlink !== 1n || metadata.uid !== BigInt(expected.uid) || (metadata.mode & 0o777n) !== 0o600n || metadata.size !== 0n || String(metadata.dev) !== expected.device || String(metadata.ino) !== expected.inode) throw new Error('stock OMX launch attempt controller lock changed');
    const acquired = await new Promise<boolean>((resolve, reject) => {
      const child = spawn('/usr/bin/flock', ['--exclusive', '--nonblock', '--conflict-exit-code', '75', '3'], { stdio: ['ignore', 'ignore', 'ignore', handle.fd] });
      child.once('error', reject);
      child.once('exit', code => {
        // another live controller cannot be displaced through an absence inference
        if (code === 0) resolve(true);
        else if (code === 75) resolve(false);
        else reject(new Error('stock OMX launch attempt controller lock unavailable'));
      });
    });
    if (!acquired) { await handle.close(); return undefined; }
    await requireControllerLock(attempt);
    let closed = false;
    // kernel release is idempotent and never unlinks the shared inode
    const release = async () => { if (!closed) { closed = true; await handle.close(); } };
    // publish the descriptor only for an exact inherited-stdio handoff
    return Object.defineProperty(release, 'descriptor', { value: handle.fd }) as StockOmxAttemptControllerRelease;
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

// require one current directory to remain the serialized inode
async function requireDirectory(path: string, expected: DirectoryIdentity): Promise<void> {
  const current = publicIdentity(await privateDirectory(path));
  // a changed path never inherits launch-attempt authority
  if (!isDeepStrictEqual(current, expected)) throw new Error('stock OMX launch attempt directory changed');
}

// write one exclusive private json file and validate its exact readback
async function writeEvidence(path: string, value: unknown): Promise<void> {
  const bytes = Buffer.from(JSON.stringify(value));
  // bounded evidence prevents attempt state from becoming an unbounded transcript sink
  if (bytes.length < 2 || bytes.length > maxEvidenceBytes) throw new Error('stock OMX launch attempt evidence is oversized');
  const handle = await open(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
  let identity: Readonly<{ device: bigint; inode: bigint }> | undefined;
  try {
    await handle.writeFile(bytes);
    await handle.sync();
    const metadata = await handle.stat({ bigint: true });
    // the evidence inode must remain one private regular file
    if (!metadata.isFile() || metadata.nlink !== 1n || metadata.uid !== BigInt(process.getuid!())
        || (metadata.mode & 0o777n) !== 0o600n || metadata.size !== BigInt(bytes.length)) {
      throw new Error('stock OMX launch attempt evidence identity is invalid');
    }
    identity = { device: metadata.dev, inode: metadata.ino };
  } finally {
    await handle.close();
  }
  const retained = await lstat(path, { bigint: true });
  // the published pathname must retain the exclusively written inode
  if (identity === undefined || retained.dev !== identity.device || retained.ino !== identity.inode) {
    throw new Error('stock OMX launch attempt evidence path changed');
  }
  const observed = await readEvidence(path, true);
  // durable bytes must decode to the exact supplied value
  if (!isDeepStrictEqual(observed, value)) throw new Error('stock OMX launch attempt evidence readback changed');
}

// read one bounded nofollow evidence file
async function readEvidence(path: string, required: boolean): Promise<unknown | undefined> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (error) {
    // optional evidence is absent only on exact enoent
    if (!required && (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const before = await handle.stat({ bigint: true });
    // evidence is always one bounded private regular inode
    if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(process.getuid!())
        || (before.mode & 0o777n) !== 0o600n || before.size < 2n || before.size > BigInt(maxEvidenceBytes)) {
      throw new Error('stock OMX launch attempt evidence identity is invalid');
    }
    const bytes = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    const retained = await lstat(path, { bigint: true });
    // an in-place mutation during read invalidates the evidence
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size
        || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs
        || retained.dev !== before.dev || retained.ino !== before.ino || retained.size !== before.size
        || !retained.isFile() || retained.isSymbolicLink()) {
      throw new Error('stock OMX launch attempt evidence changed');
    }
    try {
      return JSON.parse(bytes.toString('utf8')) as unknown;
    } catch {
      throw new Error('stock OMX launch attempt evidence is not json');
    }
  } finally {
    await handle.close();
  }
}

// decode and bind one retained attempt receipt to its generated coordinate
export function decodeStockOmxLaunchAttempt(value: unknown): StockOmxLaunchAttempt {
  const row = value as Partial<StockOmxLaunchAttempt> | null;
  // exact schema and generated ids reject caller-selected directories
  if (row === null || typeof row !== 'object' || row.schema !== attemptSchema
      || typeof row.attemptId !== 'string' || !attemptPattern.test(row.attemptId)
      || typeof row.claimId !== 'string' || !claimPattern.test(row.claimId)
      || typeof row.agentId !== 'string' || !boundedIdPattern.test(row.agentId) || row.agentId === '.' || row.agentId === '..'
      || typeof row.gateGeneration !== 'string' || !generationPattern.test(row.gateGeneration)
      || typeof row.holderGeneration !== 'string'
      || typeof row.baseDirectory !== 'string' || typeof row.attemptDirectory !== 'string'
      || row.attemptDirectory !== join(row.baseDirectory, row.attemptId)) {
    throw new Error('stock OMX launch attempt receipt is invalid');
  }
  const endpoint = decodeStockOmxHolderEndpoint(row.endpoint);
  // the retained holder generation and endpoint must remain one selector
  if (row.holderGeneration !== endpoint.generation) throw new Error('stock OMX launch attempt holder generation changed');
  return {
    schema: attemptSchema,
    attemptId: row.attemptId,
    claimId: row.claimId,
    agentId: row.agentId,
    gateGeneration: row.gateGeneration,
    holderGeneration: row.holderGeneration,
    endpoint,
    baseDirectory: row.baseDirectory,
    attemptDirectory: row.attemptDirectory,
    baseIdentity: decodeIdentity(row.baseIdentity),
    holderDirectoryIdentity: decodeIdentity(row.holderDirectoryIdentity),
    attemptIdentity: decodeIdentity(row.attemptIdentity),
    armedIdentity: decodeIdentity(row.armedIdentity),
    controllerLockIdentity: decodeIdentity(row.controllerLockIdentity),
  };
}

// require every retained attempt coordinate and receipt byte to remain exact
export async function validateStockOmxLaunchAttempt(attempt: StockOmxLaunchAttempt): Promise<GateState> {
  const normalized = decodeStockOmxLaunchAttempt(attempt);
  await requireDirectory(normalized.baseDirectory, normalized.baseIdentity);
  await requireDirectory(dirname(normalized.endpoint.socket), normalized.holderDirectoryIdentity);
  await requireDirectory(normalized.attemptDirectory, normalized.attemptIdentity);
  const retained = decodeStockOmxLaunchAttempt(await readEvidence(join(normalized.attemptDirectory, 'attempt.json'), true));
  // the caller and durable receipt must name the same generation
  if (!isDeepStrictEqual(retained, normalized)) throw new Error('stock OMX launch attempt receipt changed');
  const entries = await readdir(normalized.attemptDirectory);
  const allowed = new Set(['attempt.json', 'prepared.json', 'active.json', 'terminal.json', 'holder-launch.json', 'holder-route.json', 'fork-request.json', 'fork-result.json', 'controller.lock', 'armed', 'started', 'revoked']);
  // foreign or excessive entries make recovery scope ambiguous
  if (entries.length > 10 || entries.some(name => !allowed.has(name))) throw new Error('stock OMX launch attempt inventory is invalid');
  // the controller lease is the same immutable private inode for the whole attempt
  await requireControllerLock(normalized);
  const matches: GateState[] = [];
  // exactly one gate pathname may retain the armed inode
  for (const state of ['armed', 'started', 'revoked'] as const) {
    try {
      await requireDirectory(join(normalized.attemptDirectory, state), normalized.armedIdentity);
      matches.push(state);
    } catch (error) {
      // absence is expected for the two losing gate names
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  // ambiguous, replaced or missing gate state fails closed
  if (matches.length !== 1) throw new Error('stock OMX launch attempt gate is unresolved');
  const state = matches[0]!;
  // every started generation is invalid unless its exact pre-respawn cleanup route remains durable
  if (state === 'started') {
    decodeContainedHolderRoute(await readEvidence(join(normalized.attemptDirectory, 'holder-route.json'), true), normalized);
  }
  return state;
}

// allocate and fsync one armed launch attempt before any holder can spawn
export async function reserveStockOmxLaunchAttempt(
  baseDirectory: string,
  reservation: StockOmxLaunchAttemptReservation,
): Promise<StockOmxLaunchAttempt> {
  const base = await privateDirectory(baseDirectory);
  const holderDirectory = await privateDirectory(reservation.holderDirectory);
  // agent ids remain bounded routing metadata, never paths
  if (!boundedIdPattern.test(reservation.agentId) || reservation.agentId === '.' || reservation.agentId === '..') {
    throw new Error('stock OMX launch attempt agent id is invalid');
  }
  const attemptId = `${attemptPrefix}${randomUUID()}`;
  const claimId = `claim-${randomUUID()}`;
  const gateGeneration = `gate-${randomUUID()}`;
  const endpoint = createStockOmxHolderEndpoint(reservation.holderDirectory, reservation.stateRoot);
  const attemptDirectory = join(baseDirectory, attemptId);
  await mkdir(attemptDirectory, { mode: 0o700 });
  const attempt = await privateDirectory(attemptDirectory);
  const armedPath = join(attemptDirectory, 'armed');
  await mkdir(armedPath, { mode: 0o700 });
  const armed = await privateDirectory(armedPath);
  // create the stable lease inode before publishing a claimable attempt
  const lease = await open(join(attemptDirectory, 'controller.lock'), fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
  let controllerLockIdentity: DirectoryIdentity;
  try {
    const metadata = await lease.stat({ bigint: true });
    if (!metadata.isFile() || metadata.nlink !== 1n || (metadata.mode & 0o777n) !== 0o600n || metadata.uid !== BigInt(process.getuid!())) throw new Error('stock OMX launch attempt controller lock is invalid');
    controllerLockIdentity = { device: String(metadata.dev), inode: String(metadata.ino), uid: Number(metadata.uid) };
    await lease.sync();
  } finally {
    await lease.close();
  }
  const receipt: StockOmxLaunchAttempt = {
    schema: attemptSchema, attemptId, claimId, agentId: reservation.agentId,
    gateGeneration, holderGeneration: endpoint.generation, endpoint, baseDirectory, attemptDirectory,
    baseIdentity: publicIdentity(base), holderDirectoryIdentity: publicIdentity(holderDirectory),
    attemptIdentity: publicIdentity(attempt), armedIdentity: publicIdentity(armed),
    controllerLockIdentity,
  };
  await writeEvidence(join(attemptDirectory, 'attempt.json'), receipt);
  await syncDirectory(attemptDirectory);
  await syncDirectory(baseDirectory);
  // readback also proves the armed path and durable receipt agree
  if (await validateStockOmxLaunchAttempt(receipt) !== 'armed') throw new Error('stock OMX launch attempt was not armed');
  return receipt;
}

// reopen one exact durable launch attempt without discovering sibling attempts
export async function openStockOmxLaunchAttempt(attemptDirectory: string): Promise<StockOmxLaunchAttempt> {
  await privateDirectory(attemptDirectory);
  const attempt = decodeStockOmxLaunchAttempt(await readEvidence(join(attemptDirectory, 'attempt.json'), true));
  // the supplied exact directory cannot redirect to another receipt
  if (attempt.attemptDirectory !== attemptDirectory) throw new Error('stock OMX launch attempt path changed');
  await validateStockOmxLaunchAttempt(attempt);
  return attempt;
}

// atomically consume the armed inode as started or revoked
export async function transitionStockOmxLaunchAttempt(attempt: StockOmxLaunchAttempt, target: 'started' | 'revoked'): Promise<void> {
  const state = await validateStockOmxLaunchAttempt(attempt);
  // an identical recovery retry is already durably complete
  if (state === target) return;
  // only armed attempts can choose a terminal gate branch
  if (state !== 'armed') throw new Error(`stock OMX launch attempt is ${state}`);
  // contained execution cannot cross the start gate before its exact pane route is durable
  if (target === 'started') {
    decodeContainedHolderRoute(await readEvidence(join(attempt.attemptDirectory, 'holder-route.json'), true), attempt);
  }
  const source = join(attempt.attemptDirectory, 'armed');
  const destination = join(attempt.attemptDirectory, target);
  try {
    await lstat(destination);
    throw new Error('stock OMX launch attempt gate destination exists');
  } catch (error) {
    // only absence allows the atomic same-directory rename
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await rename(source, destination);
  await requireDirectory(destination, attempt.armedIdentity);
  await syncDirectory(attempt.attemptDirectory);
  // exact readback proves one winner after the rename race
  if (await validateStockOmxLaunchAttempt(attempt) !== target) throw new Error('stock OMX launch attempt transition changed');
}

// persist one exact tagged pane route after metadata configuration and before holder respawn
export async function persistStockOmxContainedHolderRoute(
  attempt: StockOmxLaunchAttempt,
  route: StockOmxContainedHolderRoute,
): Promise<void> {
  // only the unconsumed armed generation may publish its single cleanup coordinate
  if (await validateStockOmxLaunchAttempt(attempt) !== 'armed') throw new Error('stock OMX contained holder route owner is inactive');
  const normalized = decodeContainedHolderRoute(route, attempt);
  await writeEvidence(join(attempt.attemptDirectory, 'holder-route.json'), normalized);
  await syncDirectory(attempt.attemptDirectory);
}

// bind a prepared containment receipt to the still-armed durable attempt
export async function persistStockOmxPreparedContainment(attempt: StockOmxLaunchAttempt, receipt: StockOmxPreparedContainment): Promise<void> {
  // prepared containment cannot be published after start or revocation
  if (await validateStockOmxLaunchAttempt(attempt) !== 'armed') throw new Error('stock OMX launch attempt is not armed');
  const gate = receipt.gate;
  // containment and reservation must retain the same exact filesystem authority
  if (gate.generation !== attempt.gateGeneration || gate.attemptDirectory !== attempt.attemptDirectory
      || gate.claimId !== attempt.claimId || gate.agentId !== attempt.agentId
      || gate.holderGeneration !== attempt.holderGeneration || gate.controlSocket !== attempt.endpoint.socket
      || gate.stateRoot !== attempt.endpoint.stateRoot
      || gate.attemptDevice !== attempt.attemptIdentity.device || gate.attemptInode !== attempt.attemptIdentity.inode
      || gate.armedDevice !== attempt.armedIdentity.device || gate.armedInode !== attempt.armedIdentity.inode) {
    throw new Error('stock OMX prepared containment gate differs');
  }
  await writeEvidence(join(attempt.attemptDirectory, 'prepared.json'), receipt);
  await syncDirectory(attempt.attemptDirectory);
}

// bind an active wrapper receipt after the exact armed inode becomes started
export async function persistStockOmxActiveContainment(attempt: StockOmxLaunchAttempt, receipt: StockOmxActiveContainment): Promise<void> {
  // only the started branch can contain a wrapper
  if (await validateStockOmxLaunchAttempt(attempt) !== 'started') throw new Error('stock OMX launch attempt is not started');
  const prepared = await readEvidence(join(attempt.attemptDirectory, 'prepared.json'), true);
  // active evidence cannot replace or redirect its prepared receipt
  if (!isDeepStrictEqual(receipt.prepared, prepared)) throw new Error('stock OMX active containment preparation differs');
  await writeEvidence(join(attempt.attemptDirectory, 'active.json'), receipt);
  await syncDirectory(attempt.attemptDirectory);
}

// persist one exact holder-observed fork request before it reaches native stdin
export async function persistStockOmxForkRequest(
  attempt: StockOmxLaunchAttempt,
  receipt: StockOmxForkRequestReceipt,
): Promise<void> {
  const retained = await readStockOmxLaunchAttemptEvidence(attempt);
  // only one live active contained wrapper may receive the reviewed native effect
  if (retained.gate !== 'started' || retained.active === undefined || retained.terminal !== undefined
      || retained.forkRequest !== undefined || retained.forkResult !== undefined) {
    throw new Error('stock OMX fork request owner is inactive');
  }
  const normalized = decodeForkRequestReceipt(receipt, attempt);
  await writeEvidence(join(attempt.attemptDirectory, 'fork-request.json'), normalized);
  await syncDirectory(attempt.attemptDirectory);
}

// persist the matching validated native result before replay or client delivery
export async function persistStockOmxForkResult(
  attempt: StockOmxLaunchAttempt,
  receipt: StockOmxForkResultReceipt,
): Promise<void> {
  const retained = await readStockOmxLaunchAttemptEvidence(attempt);
  // a terminal, pre-start or already-resolved attempt cannot publish another result
  if (retained.gate !== 'started' || retained.active === undefined || retained.terminal !== undefined
      || retained.forkRequest === undefined || retained.forkResult !== undefined) {
    throw new Error('stock OMX fork result owner is inactive');
  }
  const request = retained.forkRequest;
  const normalized = decodeForkResultReceipt(receipt, attempt, request);
  await writeEvidence(join(attempt.attemptDirectory, 'fork-result.json'), normalized);
  await syncDirectory(attempt.attemptDirectory);
}

// persist one terminal namespace proof against the exact prepared process births
export async function persistStockOmxTerminalContainment(attempt: StockOmxLaunchAttempt, receipt: StockOmxContainmentExitProof): Promise<void> {
  const state = await validateStockOmxLaunchAttempt(attempt);
  // terminal proof follows either explicit revocation or a started wrapper
  if (state !== 'started' && state !== 'revoked') throw new Error('stock OMX launch attempt is not terminal');
  const prepared = await readEvidence(join(attempt.attemptDirectory, 'prepared.json'), true) as StockOmxPreparedContainment;
  // proof must bind both exact prepared process births
  if (!isDeepStrictEqual(receipt.monitor, prepared.monitor) || !isDeepStrictEqual(receipt.namespaceInit, prepared.namespaceInit)
      || receipt.monitorExited !== true || receipt.namespaceInitExited !== true || receipt.remainingNamespaceProcesses !== 0) {
    throw new Error('stock OMX terminal containment proof differs');
  }
  const monitorState = stockOmxLaunchAttemptProcessState(prepared.monitor);
  const initState = stockOmxLaunchAttemptProcessState(prepared.namespaceInit);
  // same-boot terminal proof requires exact absence or stable numeric reuse
  if (!['absent', 'reused'].includes(monitorState) || !['absent', 'reused'].includes(initState)) {
    throw new Error('stock OMX terminal containment processes remain unresolved');
  }
  await writeEvidence(join(attempt.attemptDirectory, 'terminal.json'), receipt);
  await syncDirectory(attempt.attemptDirectory);
}

// capture one exact process birth without sending a signal
function currentProcessBirth(expected: StockOmxContainmentProcess): Readonly<{
  startTime: string;
  uid: number;
  namespacePid: number;
  pidNamespace: string;
}> | undefined {
  try {
    const raw = readFileSync(`/proc/${expected.pid}/stat`, 'utf8');
    const close = raw.lastIndexOf(')');
    const fields = close < 1 ? [] : raw.slice(close + 2).trim().split(/\s+/u);
    const status = readFileSync(`/proc/${expected.pid}/status`, 'utf8');
    const uid = Number(/^Uid:\s+(\d+)/mu.exec(status)?.[1]);
    const namespacePid = Number(/^NSpid:\s+([\d\s]+)/mu.exec(status)?.[1]?.trim().split(/\s+/u).at(-1));
    const startTime = fields[19];
    // complete stable selectors are mandatory for reuse classification
    if (startTime === undefined || !/^\d+$/u.test(startTime) || !Number.isSafeInteger(uid) || uid < 0
        || !Number.isSafeInteger(namespacePid) || namespacePid < 1) {
      throw new Error('stock OMX launch attempt process identity is invalid');
    }
    return { startTime, uid, namespacePid, pidNamespace: readlinkSync(`/proc/${expected.pid}/ns/pid`) };
  } catch (error) {
    // exact absence is distinct from permission or parsing failure
    if (['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
    throw error;
  }
}

// classify one retained process birth from two same-boot observations
export function stockOmxLaunchAttemptProcessState(expected: StockOmxContainmentProcess): StockOmxLaunchAttemptProcessState {
  const beforeBoot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const first = currentProcessBirth(expected);
  const second = currentProcessBirth(expected);
  const afterBoot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  // a boot transition during capture is never exact evidence
  if (beforeBoot !== afterBoot) return 'ambiguous';
  // another stable boot is explicit and not same-boot absence
  if (beforeBoot !== expected.bootId) return 'boot-changed';
  // two absent observations prove the selected birth is gone
  if (first === undefined && second === undefined) return 'absent';
  // appearance, disappearance or replacement during capture is ambiguous
  if (first === undefined || second === undefined || !isDeepStrictEqual(first, second)) return 'ambiguous';
  // every exact selector must remain unchanged for a live result
  if (first.startTime === expected.startTime && first.uid === expected.uid
      && first.namespacePid === expected.namespacePid && first.pidNamespace === expected.pidNamespace) return 'alive';
  // same kernel birth with changed credentials or namespace is not stable reuse
  if (first.startTime === expected.startTime) return 'ambiguous';
  return 'reused';
}

// read only durable file evidence; the server container's pid namespace provides no host authority
export async function readStockOmxLaunchAttemptEvidence(attempt: StockOmxLaunchAttempt): Promise<StockOmxLaunchAttemptSnapshot> {
  const gate = await validateStockOmxLaunchAttempt(attempt);
  const prepared = await readEvidence(join(attempt.attemptDirectory, 'prepared.json'), false) as StockOmxPreparedContainment | undefined;
  const active = await readEvidence(join(attempt.attemptDirectory, 'active.json'), false) as StockOmxActiveContainment | undefined;
  const terminal = await readEvidence(join(attempt.attemptDirectory, 'terminal.json'), false) as StockOmxContainmentExitProof | undefined;
  const rawHolderRoute = await readEvidence(join(attempt.attemptDirectory, 'holder-route.json'), false);
  const holderRoute = rawHolderRoute === undefined ? undefined : decodeContainedHolderRoute(rawHolderRoute, attempt);
  const rawForkRequest = await readEvidence(join(attempt.attemptDirectory, 'fork-request.json'), false);
  const forkRequest = rawForkRequest === undefined ? undefined : decodeForkRequestReceipt(rawForkRequest, attempt);
  const rawForkResult = await readEvidence(join(attempt.attemptDirectory, 'fork-result.json'), false);
  const forkResult = rawForkResult === undefined ? undefined : decodeForkResultReceipt(rawForkResult, attempt, forkRequest);
  // retained phases cannot contradict the one atomic gate branch
  if (gate === 'armed' && (active !== undefined || terminal !== undefined)
      || gate === 'revoked' && active !== undefined
      || gate === 'started' && (prepared === undefined || holderRoute === undefined)) {
    throw new Error('stock OMX launch attempt phase is unresolved');
  }
  // later phases require exact earlier evidence and retained receipt equality
  if (active !== undefined && (prepared === undefined || !isDeepStrictEqual(active.prepared, prepared))) throw new Error('stock OMX launch attempt active evidence is unresolved');
  if (terminal !== undefined && (prepared === undefined || !isDeepStrictEqual(terminal.monitor, prepared.monitor)
      || !isDeepStrictEqual(terminal.namespaceInit, prepared.namespaceInit))) {
    throw new Error('stock OMX launch attempt terminal evidence is unresolved');
  }
  // fork receipts can exist only after active containment and in request-before-result order
  if ((forkRequest !== undefined && active === undefined) || (forkResult !== undefined && forkRequest === undefined)) {
    throw new Error('stock OMX fork effect evidence is unresolved');
  }
  return {
    attempt, gate,
    ...(prepared === undefined ? {} : { prepared }),
    ...(active === undefined ? {} : { active }),
    ...(terminal === undefined ? {} : { terminal }),
    ...(holderRoute === undefined ? {} : { holderRoute }),
    ...(forkRequest === undefined ? {} : { forkRequest }),
    ...(forkResult === undefined ? {} : { forkResult }),
  };
}

// classify process births only when this fixed verifier is running in the owning host namespace
export async function inspectStockOmxLaunchAttempt(attempt: StockOmxLaunchAttempt): Promise<StockOmxLaunchAttemptSnapshot> {
  const evidence = await readStockOmxLaunchAttemptEvidence(attempt);
  if (evidence.prepared === undefined) return evidence;
  return { ...evidence, monitorState: stockOmxLaunchAttemptProcessState(evidence.prepared.monitor), namespaceInitState: stockOmxLaunchAttemptProcessState(evidence.prepared.namespaceInit) };
}

// a revoked gate proves no delayed command can execute even if its pre-release receipt was interrupted
export async function observeRevokedStockOmxLaunchAttempt(attempt: StockOmxLaunchAttempt): Promise<StockOmxLaunchAttemptSnapshot> {
  if (await validateStockOmxLaunchAttempt(attempt) !== 'revoked') throw new Error('stock OMX launch attempt is not revoked');
  // active evidence would contradict the one atomic gate branch and must never be discarded
  try {
    await lstat(join(attempt.attemptDirectory, 'active.json'));
    throw new Error('stock OMX revoked attempt has active evidence');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return { attempt, gate: 'revoked' };
}

// bind the exact durable active receipt for independent host namespace verification
export async function stockOmxActiveReceiptBinding(attempt: StockOmxLaunchAttempt): Promise<Readonly<{ launchAttempt: StockOmxLaunchAttempt; activeReceiptSha256: string }>> {
  const snapshot = await readStockOmxLaunchAttemptEvidence(attempt);
  // local process liveness never substitutes for the host verifier's observation
  if (snapshot.gate !== 'started' || snapshot.active === undefined || snapshot.terminal !== undefined) throw new Error('stock OMX active containment is unavailable');
  return { launchAttempt: attempt, activeReceiptSha256: createHash('sha256').update(JSON.stringify(snapshot.active)).digest('hex') };
}

// revoke one delayed attempt before any holder may consume its armed inode
export async function revokeStockOmxLaunchAttempt(attempt: StockOmxLaunchAttempt): Promise<StockOmxLaunchAttemptSnapshot> {
  const state = await validateStockOmxLaunchAttempt(attempt);
  // only the pre-start branch is revocable without process authority
  if (state === 'armed') await transitionStockOmxLaunchAttempt(attempt, 'revoked');
  else if (state !== 'revoked') throw new Error('stock OMX launch attempt already started');
  return await inspectStockOmxLaunchAttempt(attempt).catch(() => observeRevokedStockOmxLaunchAttempt(attempt));
}
