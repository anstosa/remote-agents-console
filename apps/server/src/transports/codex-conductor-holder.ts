import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, normalize } from 'node:path';
import { writePrivate } from '../settings/files.js';
import type { CodexServerRequest } from './codex.js';
import {
  prepareCodexConductorContainment,
  type CodexConductorBirth,
  type CodexConductorContainment,
  type CodexConductorContainmentSpec,
  type CodexConductorNamespaceObservation,
  type CodexConductorPrepared,
} from './codex-conductor-containment.js';
import { listenCodexConductorControl, type CodexConductorControlAdmissionHooks, type CodexConductorControlSocket, type CodexConductorControlSocketOptions, type CodexConductorHostSidecarRequest } from './codex-conductor-control-socket.js';
import { CodexConductorHolderControl, type CodexConductorControlAdmission, type CodexConductorLease, type CodexConductorNativeIdle,
  type CodexConductorQuestionProjection, type CodexConductorNativeSettlement, type CodexConductorNativeSettlementSource } from './codex-conductor-holder-control.js';
import { isObject } from './structured.js';
import type { CodexConductorSidecarResult } from './codex-conductor-sidecar-control.js';

const recordName = 'holder.json';
const lockName = 'started.lock';
const maximumLine = 4 * 1024 * 1024;
const maximumQueue = 8 * 1024 * 1024;
const maximumRecord = 32 * 1024;
export const codexConductorCatalogMaximumBytes = 1024 * 1024;
// the complete shared console catalog exceeds the smaller schema traversal ceiling
const maximumCatalogNodes = 32_768;
const catalogName = /^[a-zA-Z0-9_.:-]{1,160}$/u;
type Bootstrap = ConstructorParameters<typeof CodexConductorHolderControl>[0] & Readonly<{
  /** complete canonical native declarations, not just callback names */
  approvedCatalog: readonly unknown[];
  /** exact previously approved conversation catalog from the trusted rac journal */
  approvedResume?: Readonly<{ threadId: string; catalogSha256: string }>;
}>;
type Terminal = Awaited<ReturnType<CodexConductorContainment['waitForExit']>>;
type Identity = Readonly<{ dev: string; ino: string }>;
type StopReason = 'requested' | 'native-exited' | 'startup-refused';
type HoldReason = 'startup-unproved' | 'native-frame-refused' | 'native-transport-lost' | 'native-write-refused' | 'native-catalog-unproved' | 'retirement-unproved';
type BaseRecord = Readonly<{
  schema: 'rac-codex-conductor-holder/v1';
  holderId: string;
  generation: string;
  owner: CodexConductorBirth;
  stateDirectory: Identity;
  selectionSha256: string;
  catalogSha256: string;
}>;
export type ActiveCodexConductorHolderRecord = BaseRecord & Readonly<{
  phase: 'active';
  prepared: CodexConductorPrepared;
  active: CodexConductorNamespaceObservation;
  socket: Identity;
}>;
export type RetiredCodexConductorHolderRecord = BaseRecord & Readonly<{
  phase: 'retired';
  prepared: CodexConductorPrepared;
  reason: StopReason;
  monitorExit: Terminal;
  nativeStderrObserved: boolean;
  unreleasedMac?: string;
}>;
type RecordShape = ActiveCodexConductorHolderRecord | RetiredCodexConductorHolderRecord
  | BaseRecord & Readonly<{ phase: 'reserved' }>
  | BaseRecord & Readonly<{ phase: 'prepared'; prepared: CodexConductorPrepared }>
  | BaseRecord & Readonly<{ phase: 'held'; prepared?: CodexConductorPrepared; reason: HoldReason }>;

// authenticate the exact unmodified terminal write under a generation-local key
function startupMac(key: Buffer, record: object): Buffer {
  return createHmac('sha256', key).update('rac-conductor/holder-unreleased/v1\0').update(JSON.stringify(record)).digest();
}

/** verify only a prepared namespace retired before any native release byte */
export function verifyCodexConductorUnreleasedStartup(record: unknown, key: Buffer): boolean {
  if (!isObject(record) || key.length !== 32) return false;
  const { unreleasedMac, ...receipt } = record;
  return receipt.phase === 'retired' && receipt.reason === 'startup-refused'
    && typeof unreleasedMac === 'string' && /^[a-f0-9]{64}$/u.test(unreleasedMac)
    && timingSafeEqual(Buffer.from(unreleasedMac, 'hex'), startupMac(key, receipt));
}

export type CodexConductorNativeWrite = Readonly<{
  lease: CodexConductorLease;
  holder: ActiveCodexConductorHolderRecord;
  method?: string;
  id?: number | string;
  lineSha256: string;
  observerRead?: CodexConductorControlAdmission;
}>;
export type CodexConductorHostControllerAdmission = Readonly<{
  [K in keyof CodexConductorControlAdmissionHooks]: (holder: ActiveCodexConductorHolderRecord,
    ...args: Parameters<NonNullable<CodexConductorControlAdmissionHooks[K]>>) => boolean;
}>;
export type CodexConductorHostHolderOptions = Readonly<{
  directory: string;
  /** trusted factory selection including frozen native args, policy and managed inputs */
  containment: CodexConductorContainmentSpec;
  /** key arrives in trusted host memory, never in serialized holder metadata */
  control: Bootstrap;
  /** independently attest the accepted controller's actual kernel socket before any disclosure */
  attestPeer: CodexConductorControlSocketOptions['attestPeer'];
  /** protected controller transitions use actual local control and kernel peer proofs */
  controllerAdmission?: CodexConductorHostControllerAdmission;
  /** independently admit exact sources and guest capabilities before native boot */
  admitPrepared?(prepared: CodexConductorPrepared): boolean | Promise<boolean>;
  /** final synchronous recheck after executable hashing, immediately before the effect byte */
  admitRelease?(prepared: CodexConductorPrepared): boolean;
  /** revalidate disclosure separately from authentication and writable activation */
  admitObservation?(lease: CodexConductorLease | undefined, holder: ActiveCodexConductorHolderRecord): boolean;
  admitActivation(lease: CodexConductorLease, cut: number, holder: ActiveCodexConductorHolderRecord): boolean;
  /** keep durable writer admission locked through the one synchronous enqueue */
  withAdmittedNativeWrite?(request: CodexConductorNativeWrite, enqueue: () => undefined): boolean;
  /** read complete native persisted declarations for this exact observed cold resume; never return caller inputs */
  readRestoredCatalog?(resume: Readonly<{
    holder: ActiveCodexConductorHolderRecord;
    threadId: string;
    requestId: string;
    nativeResult: Readonly<Record<string, unknown>>;
  }>): unknown;
  /** register this exact control source synchronously before any native child is staged */
  nativeSettlementSource?(source: CodexConductorNativeSettlementSource): undefined;
  /** settle only a real child-stdio correlation against this still-live physical holder */
  nativeSettlement?(holder: ActiveCodexConductorHolderRecord, proof: CodexConductorNativeSettlement): boolean;
  /** route only while this physical holder and its exact accepted control remain current */
  sidecar?(holder: ActiveCodexConductorHolderRecord, request: CodexConductorHostSidecarRequest): Promise<CodexConductorSidecarResult>;
  /** independent owned actors must retire before this holder can publish its own terminal receipt */
  stopSidecars?(): Promise<boolean>;
  confirmQuestion?(request: CodexServerRequest, answer: unknown, lease: CodexConductorLease, projection: CodexConductorQuestionProjection): boolean;
  revoke(lease: CodexConductorLease): undefined;
}>;
export type CodexConductorHostHolder = Readonly<{
  path: string;
  /** diagnostic identity only; does not grant controller, tool or operator authority */
  observe(): ActiveCodexConductorHolderRecord | undefined;
  nativeIdle(): CodexConductorNativeIdle | undefined;
  stop(): Promise<RetiredCodexConductorHolderRecord>;
  waitForExit(): Promise<RetiredCodexConductorHolderRecord>;
}>;

// compare canonical path components before a private source gets projected
function beneath(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

// no secret or raw model input is included in a holder digest record
function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

// represent kernel identities without exceeding javascript's integer range
function identity(stat: { dev: bigint; ino: bigint }): Identity {
  return Object.freeze({ dev: String(stat.dev), ino: String(stat.ino) });
}

// compare a retained inode without depending on its current filename
function same(left: Identity, right: Identity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

// process labels or state files cannot stand in for owner birth
function ownerBirth(): CodexConductorBirth {
  const raw = readFileSync('/proc/self/stat', 'utf8');
  const close = raw.lastIndexOf(')');
  const startTime = raw.slice(close + 2).split(' ')[19];
  const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  // require the kernel's actual process lifetime and boot coordinates
  if (close < 1 || !/^\d+$/u.test(startTime ?? '') || !/^[0-9a-f-]{36}$/u.test(bootId)) throw new Error('Conductor host holder birth unavailable');
  return Object.freeze({ pid: process.pid, startTime: startTime!, bootId });
}

// compare all fields of the same retained process lifetime
function sameBirth(left: CodexConductorBirth, right: CodexConductorBirth): boolean {
  return left.pid === right.pid && left.startTime === right.startTime && left.bootId === right.bootId;
}

// only a fresh exact private directory can reserve a new host holder generation
async function openStateDirectory(directory: string) {
  // control endpoint coordinates have a fixed unix socket limit
  if (!isAbsolute(directory) || normalize(directory) !== directory || directory === '/' || directory.endsWith('/') || await realpath(directory) !== directory
      || Buffer.byteLength(join(directory, 'controller.sock')) > 100) throw new Error('Conductor host holder directory unavailable');
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat({ bigint: true });
    // never make a borrowed or permissive directory private by changing its mode
    if (!stat.isDirectory() || Number(stat.uid) !== process.getuid?.() || (stat.mode & 0o7777n) !== 0o700n
        || !same(identity(stat), identity(await lstat(directory, { bigint: true })))) throw new Error('Conductor host holder directory unavailable');
    return { handle, identity: identity(stat), root: `/proc/self/fd/${handle.fd}` };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

// only absence permits new coordinates; errors and foreign entries never do
async function requireAbsent(path: string): Promise<void> {
  try {
    await lstat(path);
    throw new Error('Conductor host holder generation already occupied');
  } catch (error) {
    // existing entries are not reclaimed based on a status file
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

// refuse malformed descriptors or unbounded schema values rather than partially hashing them
function catalogUnavailable(): never {
  throw new Error('Conductor catalog binding unavailable');
}

// sort object properties but preserve array order and every value in the approved schema
function canonicalJson(value: unknown, budget: { bytes: number; nodes: number }, depth = 0): unknown {
  // bound both recursion and total schema processing
  if (--budget.nodes < 0 || depth > 32) return catalogUnavailable();
  // opaque JSON values may not invoke serializers or contain nonfinite numbers
  if (value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    budget.bytes -= Buffer.byteLength(value);
    // large strings cannot escape the catalog budget
    if (budget.bytes < 0) return catalogUnavailable();
    return value;
  }
  // ordered JSON arrays must not contain holes or additional properties
  if (Array.isArray(value)) {
    // enforce the node budget before constructing the normalized array
    if (value.length > budget.nodes || Object.keys(value).length !== value.length) return catalogUnavailable();
    return Array.from(value, entry => canonicalJson(entry, budget, depth + 1));
  }
  // only plain JSON objects enter a persisted catalog fingerprint
  if (!isObject(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return catalogUnavailable();
  const names = Object.keys(value).sort();
  // include every own enumerable key without calling an authored getter
  return Object.fromEntries(names.map(name => {
    budget.bytes -= Buffer.byteLength(name);
    const property = Object.getOwnPropertyDescriptor(value, name);
    // symbol and accessor content cannot stand in for a canonical JSON value
    if (budget.bytes < 0 || property === undefined || !Object.hasOwn(property, 'value')) return catalogUnavailable();
    return [name, canonicalJson(property.value, budget, depth + 1)];
  }));
}

// fingerprint complete native declaration shapes independently of callback name indexing
function parseCatalog(value: unknown): { sha256: string; names: string[] } {
  const budget = { bytes: codexConductorCatalogMaximumBytes, nodes: maximumCatalogNodes };
  // do not accept legacy or mixed wire schemas for a protected role
  if (!Array.isArray(value) || value.length > 128) return catalogUnavailable();
  const names = new Set<string>();
  const namespaces = new Set<string>();
  // canonical native identity is always explicit and strings are finite
  const header = (tool: unknown): tool is Record<string, unknown> & { name: string; description: string } =>
    isObject(tool) && typeof tool.name === 'string' && catalogName.test(tool.name) && typeof tool.description === 'string' && Buffer.byteLength(tool.description) <= 16_384;
  // include all schema properties and normalize only native serde defaults
  const declaration = (tool: unknown, namespace?: string) => {
    // reject unsupported shapes or fields rather than losing semantic differences
    if (!header(tool) || tool.type !== 'function' || !isObject(tool.inputSchema)
        || typeof tool.deferLoading !== 'boolean' && tool.deferLoading !== undefined
        || Object.keys(tool).some(key => !['type', 'name', 'description', 'inputSchema', 'outputSchema', 'deferLoading'].includes(key))) return catalogUnavailable();
    const key = JSON.stringify([namespace ?? null, tool.name]);
    // duplicate callbacks have no exact authority binding
    if (names.has(key) || names.size >= 128) return catalogUnavailable();
    names.add(key);
    return {
      type: 'function', name: tool.name, description: canonicalJson(tool.description, budget),
      inputSchema: canonicalJson(tool.inputSchema, budget),
      ...(tool.outputSchema == null ? {} : { outputSchema: canonicalJson(tool.outputSchema, budget) }),
      deferLoading: tool.deferLoading === true,
    };
  };
  const catalog = Array.from(value, tool => {
    // top-level declarations can be functions or namespaces, never mixed flat aliases
    if (!header(tool)) return catalogUnavailable();
    if (tool.type === 'function') return declaration(tool);
    // namespace order, description and member order are also model-facing
    if (tool.type !== 'namespace' || namespaces.has(tool.name) || !Array.isArray(tool.tools) || tool.tools.length > 128
        || Object.keys(tool).some(key => !['type', 'name', 'description', 'tools'].includes(key))) return catalogUnavailable();
    namespaces.add(tool.name);
    return { type: 'namespace', name: tool.name, description: canonicalJson(tool.description, budget), tools: Array.from(tool.tools, member => declaration(member, tool.name)) };
  });
  const encoded = JSON.stringify(catalog);
  // escaped content must fit the serialized bound as well
  if (Buffer.byteLength(encoded) > codexConductorCatalogMaximumBytes) return catalogUnavailable();
  return { sha256: sha(encoded), names: [...names].sort() };
}

// share the exact fingerprint with the trusted persisted conversation catalog owner
export function codexConductorCatalogFingerprint(descriptors: unknown): string {
  return parseCatalog(descriptors).sha256;
}

// bind full approved descriptors to the callback surface and exact start or resume selection
function catalogFingerprint(control: Bootstrap): string {
  const catalog = parseCatalog(control.approvedCatalog);
  const names = control.toolCatalog.map(tool => JSON.stringify([tool.namespace ?? null, tool.name])).sort();
  // the callback index cannot omit or introduce a registered tool
  if (JSON.stringify(names) !== JSON.stringify(catalog.names)) return catalogUnavailable();
  // verify the previous approval alongside later independently read native evidence
  if (control.selection.method === 'thread/resume') {
    // do not accept a saved digest from another conversation
    if (control.approvedResume === undefined || control.approvedResume.threadId !== control.selection.params.threadId
        || control.approvedResume.catalogSha256 !== catalog.sha256) return catalogUnavailable();
  } else if (control.approvedResume !== undefined || parseCatalog(control.selection.params.dynamicTools ?? []).sha256 !== catalog.sha256) {
    // even a same-name schema change in the exact new selection must refuse start
    return catalogUnavailable();
  }
  return catalog.sha256;
}

// read only the content-free holder record from its exact owner-owned inode
function retainedRecord(path: string, encoded: string | undefined): boolean {
  let fd: number | undefined;
  try {
    const stat = lstatSync(path, { bigint: true });
    // an exact owned regular file is the only metadata candidate
    if (encoded === undefined || !stat.isFile() || stat.nlink !== 1n || (stat.mode & 0o7777n) !== 0o600n
        || Number(stat.uid) !== process.getuid?.() || stat.size !== BigInt(Buffer.byteLength(encoded)) || stat.size > BigInt(maximumRecord)) return false;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const actual = fstatSync(fd, { bigint: true });
    // validate the regular inode again after opening before any bounded read
    if (!actual.isFile() || !same(identity(stat), identity(actual))) return false;
    const expected = Buffer.from(encoded);
    const bytes = Buffer.alloc(expected.length + 1);
    const size = readSync(fd, bytes, 0, bytes.length, 0);
    return size === expected.length && bytes.subarray(0, size).equals(expected)
      && same(identity(actual), identity(lstatSync(path, { bigint: true })));
  } catch {
    return false;
  } finally {
    // release the exact read handle before returning to the native write boundary
    if (fd !== undefined) closeSync(fd);
  }
}

// borrow one synchronous enqueue without allowing a retained callback to write
function nativeWriteTransaction(
  gate: NonNullable<CodexConductorHostHolderOptions['withAdmittedNativeWrite']>,
  request: CodexConductorNativeWrite,
  write: () => undefined,
): boolean {
  let available: (() => undefined) | undefined = write;
  let open = true;
  let written = false;
  let repeated = false;
  // consume the write before calling it so failures and reentry cannot retry
  const enqueue = (): undefined => {
    // a callback retained past the lock scope has no effect
    if (!open) return undefined;
    const effect = available;
    // poison the transaction even if the gate catches this misuse
    if (effect === undefined) {
      repeated = true;
      throw new Error('Conductor native write refused');
    }
    available = undefined;
    effect();
    written = true;
    return undefined;
  };
  let admitted: unknown;
  try {
    admitted = gate(request, enqueue);
  } finally {
    open = false;
    available = undefined;
  }
  // an accidental async callback cannot admit writes or leave a rejected promise unhandled
  if (admitted instanceof Promise) void admitted.catch(() => undefined);
  return admitted === true && written && !repeated;
}

/** owns one contained native stdio lifetime; never starts a successor or serves console authority */
export async function startCodexConductorHostHolder(options: CodexConductorHostHolderOptions): Promise<CodexConductorHostHolder> {
  const { directory, attestPeer, admitObservation, admitActivation, withAdmittedNativeWrite, confirmQuestion, readRestoredCatalog, revoke } = options;
  // a missing accepted-peer observer must fail before staging or copying any controller key
  if (typeof attestPeer !== 'function') throw new Error('Conductor host holder inputs refused');
  const spec = structuredClone(options.containment);
  const binding = {
    ...options.control,
    selection: structuredClone(options.control.selection),
    toolCatalog: structuredClone(options.control.toolCatalog),
    approvedCatalog: structuredClone(options.control.approvedCatalog),
    approvedResume: structuredClone(options.control.approvedResume),
    coldRestore: structuredClone(options.control.coldRestore),
  };
  const control = new CodexConductorHolderControl(binding);
  // the bootstrap caller consumes its own key copy before the staged callback runs
  const startupKey = Buffer.from(binding.key);
  let state: Awaited<ReturnType<typeof openStateDirectory>>;
  let catalogSha256: string;
  let owner: CodexConductorBirth;
  try {
    // registration cannot defer its authority decision until after a native child exists
    if (options.nativeSettlementSource !== undefined && options.nativeSettlementSource(control.nativeSettlementSource()) !== undefined) throw new Error('Conductor native settlement source refused');
    catalogSha256 = catalogFingerprint(binding);
    owner = ownerBirth();
    // there is no trusted native catalog evidence by default on a cold resume
    if (binding.selection.method === 'thread/resume' && readRestoredCatalog === undefined) return catalogUnavailable();
    // holder metadata must not appear under a directly projected role or system source
    if ([spec.homeSource, spec.tempSource, spec.credentialDirectory, '/usr', '/etc/ssl'].some(root => root !== undefined && beneath(directory, root))
        || binding.selection.method === 'thread/start' && binding.selection.params.cwd !== spec.cwd) throw new Error('Conductor host holder scope unavailable');
    state = await openStateDirectory(directory);
  } catch {
    startupKey.fill(0);
    control.close();
    throw new Error('Conductor host holder inputs refused');
  }
  const recordPath = join(state.root, recordName);
  let lockOwned = false;
  let attempt: CodexConductorContainment | undefined;
  let stagedRetirement: Pick<CodexConductorContainment, 'retire' | 'waitForExit' | 'neverReleased'> | undefined;
  let listener: CodexConductorControlSocket | undefined;
  let prepared: CodexConductorPrepared | undefined;
  let proof: ActiveCodexConductorHolderRecord | undefined;
  let recordBytes: string | undefined;
  let queued = Promise.resolve();
  let stopPromise: Promise<RetiredCodexConductorHolderRecord> | undefined;
  let phase: 'opening' | 'active' | 'held' | 'stopping' | 'retired' = 'opening';
  let nativeStderrObserved = false;
  let resumeRequestId: string | undefined;
  let closed: Promise<void> | undefined;
  // extension wiring can wait for a physical terminal receipt without controlling stdio
  let settle!: (value: RetiredCodexConductorHolderRecord) => void;
  let fail!: (reason: Error) => void;
  const exit = new Promise<RetiredCodexConductorHolderRecord>((resolve, reject) => { settle = resolve; fail = reject; });
  void exit.catch(() => undefined);
  const base: BaseRecord = Object.freeze({
    schema: 'rac-codex-conductor-holder/v1', holderId: binding.holderId, generation: binding.generation,
    owner, stateDirectory: state.identity, selectionSha256: sha(JSON.stringify(binding.selection)), catalogSha256,
  });

  // recheck the same owner and canonical state-directory inode at each adoption boundary
  const ownsDirectory = (): boolean => {
    try {
      const stat = lstatSync(directory, { bigint: true });
      return same(state.identity, identity(stat)) && stat.isDirectory() && (stat.mode & 0o7777n) === 0o700n
        && Number(stat.uid) === process.getuid?.() && sameBirth(base.owner, ownerBirth());
    } catch { return false; }
  };
  // write ordered fsynced metadata only under the exact reserved directory fd
  const publish = (record: RecordShape): Promise<void> => {
    const encoded = JSON.stringify(record) + '\n';
    // each attempt has one serialized metadata writer
    const write = queued.then(async () => {
      // refuse a lost directory, replaced record or unbounded receipt
      if (!lockOwned || !ownsDirectory() || Buffer.byteLength(encoded) > maximumRecord
          || recordBytes !== undefined && !retainedRecord(recordPath, recordBytes)) throw new Error('Conductor host holder journal changed');
      // the reservation allows initial publication but cannot overwrite an unrelated file
      if (recordBytes === undefined) await requireAbsent(recordPath);
      await writePrivate(recordPath, encoded);
      // confirm that the file synced by the writer is still our exact private record
      if (!ownsDirectory() || !retainedRecord(recordPath, encoded)) throw new Error('Conductor host holder journal changed');
      recordBytes = encoded;
    });
    queued = write.catch(() => undefined);
    return write;
  };
  // stop accepting peers and revoke the last exact lease before any holder wait
  const closeControl = (): Promise<void> => {
    // a failure before binding may close the machine but cannot cache a socket result
    if (listener === undefined) { control.close(); return Promise.resolve(); }
    return closed ??= listener.close();
  };
  // hold unsafe protocol state without manufacturing a native answer or a fresh process
  const hold = (reason: HoldReason): void => {
    // concurrent delayed failures cannot replace an already terminal receipt
    if (phase === 'held' || phase === 'stopping' || phase === 'retired') return;
    phase = 'held';
    void closeControl().catch(() => undefined);
    void publish({ ...base, phase: 'held', ...(prepared === undefined ? {} : { prepared }), reason }).catch(() => undefined);
  };
  // the owner can retire only this process object and its exact namespace lifetime
  const stop = (reason: StopReason): Promise<RetiredCodexConductorHolderRecord> => stopPromise ??= (async () => {
    phase = 'stopping';
    try {
      // even an endpoint cleanup failure must not prevent exact process retirement
      const controlClosed = await closeControl().then(() => true, () => false);
      // loss of a sidecar receipt does not prevent retiring this exact main native object
      const sidecarsClosed = await Promise.resolve().then(() => options.stopSidecars?.() ?? true).catch(() => false);
      // only the exact containment owner can confirm a staged or active namespace is terminal
      if (stagedRetirement === undefined || prepared === undefined) throw new Error('Conductor host holder retirement unproved');
      await stagedRetirement.retire();
      const monitorExit = await stagedRetirement.waitForExit();
      // a lost endpoint identity cannot receive a fully retired holder receipt
      if (!controlClosed || !sidecarsClosed) throw new Error('Conductor host holder control retirement unproved');
      const retired: RetiredCodexConductorHolderRecord = {
        ...base, phase: 'retired', prepared, reason, monitorExit, nativeStderrObserved,
      };
      // only the physical gate owner knows whether native could ever execute
      const terminal = Object.freeze(reason === 'startup-refused' && stagedRetirement.neverReleased()
        ? { ...retired, unreleasedMac: startupMac(startupKey, retired).toString('hex') } : retired);
      await publish(terminal);
      phase = 'retired';
      settle(terminal);
      return terminal;
    } catch {
      phase = 'held';
      const error = new Error('Conductor host holder retirement unproved');
      await publish({ ...base, phase: 'held', ...(prepared === undefined ? {} : { prepared }), reason: 'retirement-unproved' }).catch(() => undefined);
      fail(error);
      throw error;
    } finally {
      startupKey.fill(0);
      await state.handle.close();
    }
  })();
  // compare the exact retained live kernel birth, socket inode and owned journal
  const observe = (): ActiveCodexConductorHolderRecord | undefined => {
    // a prior status label or unavailable journal cannot establish a writer
    if (phase !== 'active' || proof === undefined || attempt === undefined || listener === undefined
        || !ownsDirectory() || !retainedRecord(recordPath, recordBytes)) return undefined;
    try {
      const endpoint = lstatSync(listener.path, { bigint: true });
      const live = attempt.observe();
      // forbid inherited controller authority when any active boundary drifts
      if (!endpoint.isSocket() || (endpoint.mode & 0o7777n) !== 0o600n || Number(endpoint.uid) !== process.getuid?.()
          || !same(proof.socket, listener.endpoint) || !same(listener.endpoint, identity(endpoint)) || !sameBirth(proof.active.birth, live.birth)
          || proof.active.parentPid !== live.parentPid || proof.active.namespacePid !== live.namespacePid
          || proof.active.mountsSha256 !== live.mountsSha256
          || live.root.device !== proof.active.root.device || live.root.inode !== proof.active.root.inode
          || Object.entries(proof.active.namespaces).some(([name, value]) => live.namespaces[name as keyof typeof live.namespaces] !== value)) return undefined;
      return proof;
    } catch { return undefined; }
  };

  try {
    // preexisting metadata and endpoints are never reused to start a different child
    await requireAbsent(recordPath);
    await requireAbsent(join(state.root, 'controller.sock'));
    const lock = await open(join(state.root, lockName), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    lockOwned = true;
    try {
      // preserve a content-free exclusive birth reservation across crashes
      await lock.sync();
      await state.handle.sync();
    } finally { await lock.close(); }
    await publish({ ...base, phase: 'reserved' });
    attempt = await prepareCodexConductorContainment(spec, async (observed, ownedRetirement) => {
      prepared = observed;
      stagedRetirement = ownedRetirement;
      const view = `/proc/${observed.init.birth.pid}/root${directory}`;
      try {
        // even a model-visible alias to the real holder state forbids release
        if (same(state.identity, identity(lstatSync(view, { bigint: true })))) throw new Error('Conductor controller path visible in native view');
      } catch (error) {
        // intentionally missing paths are the safe common case
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      await publish({ ...base, phase: 'prepared', prepared: observed });
      // a role bootstrap cannot defer credential or source admission until after native startup
      if (options.admitPrepared !== undefined && await options.admitPrepared(observed) !== true) throw new Error('Conductor staged source admission refused');
    });
    const retained = attempt;
    // discard diagnostics without logging or retaining possible credential text
    retained.stderr.on('data', () => { nativeStderrObserved = true; });
    retained.stderr.on('error', () => { nativeStderrObserved = true; });
    retained.stdin.on('error', () => hold('native-transport-lost'));
    const active = await retained.release(() => ownsDirectory() && retainedRecord(recordPath, recordBytes)
      && (options.admitRelease === undefined || options.admitRelease(prepared!) === true));
    // never create a new control endpoint after startup has already become uncertain
    if (phase !== 'opening') throw new Error('Conductor host holder startup state lost');
    listener = await listenCodexConductorControl({
      directory, control, revoke, attestPeer,
      // preserve opaque proofs through the physical holder boundary
      ...(options.controllerAdmission === undefined ? {} : { controllerAdmission: {
        // a new observer cannot disclose data after physical source withdrawal
        observe(peer, proof) {
          const holder = observe();
          return holder !== undefined && options.controllerAdmission!.observe(holder, peer, proof) === true && observe() === holder;
        },
        // activation can promote only the exact still-current native holder
        activate(peer, proof) {
          const holder = observe();
          return holder !== undefined && options.controllerAdmission!.activate(holder, peer, proof) === true && observe() === holder;
        },
        // the first productive lease is confirmed against the same exposed physical holder
        confirmEffects(peer, proof) {
          const holder = observe();
          return holder !== undefined && options.controllerAdmission!.confirmEffects?.(holder, peer, proof) === true && observe() === holder;
        },
        // socket loss does not itself revoke the independently owned native generation
        detach(peer, proof) {
          const holder = observe();
          return holder !== undefined && options.controllerAdmission!.detach(holder, peer, proof) === true && observe() === holder;
        }
      } satisfies CodexConductorControlAdmissionHooks }),
      // stop native observation only after its negative enqueue receipt can be read with a live kernel peer
      terminalRefusal() { hold('native-write-refused'); return undefined; },
      // native replay and live output need their own still-current disclosure gate
      admitObservation: lease => {
        const current = observe();
        return current !== undefined && admitObservation?.(lease, current) === true && observe() === current;
      },
      // only the injected exact lease authority can enable writing
      admitActivation: (lease, cut) => {
        const current = observe();
        return current !== undefined && admitActivation(lease, cut, current) === true && observe() === current;
      },
      ...(options.nativeSettlement === undefined ? {} : {
        // child stdout is correlated by this retained control before any socket can observe it
        settleNative(token: CodexConductorNativeSettlement) {
          const holder = observe();
          return holder !== undefined && options.nativeSettlement!(holder, token) === true && observe() === holder;
        }
      }),
      ...(options.sidecar === undefined ? {} : {
        // keep diagnostics and effect completion scoped to this originally observed native holder
        async sidecar(request: CodexConductorHostSidecarRequest) {
          const holder = observe();
          if (holder === undefined || !request.current()) return { kind: 'unknown' } as const;
          const result = await options.sidecar!(holder, request);
          return observe() === holder && request.current() ? result : { kind: 'unknown' } as const;
        },
      }),
      // canonical answer bytes require independent explicit operator consent
      confirmQuestion: (request, answer, lease, projection) => observe() !== undefined && confirmQuestion?.(request, answer, lease, projection) === true,
      // native writes cannot bypass the same-live holder and the external admission gate
      writeNative: (line, lease, peerCurrent: () => boolean, observerRead) => {
        const current = observe();
        try {
          const bytes = Buffer.byteLength(line);
          // a missing transaction or current peer cannot be replaced by a raw pipe write
          if (current === undefined || typeof withAdmittedNativeWrite !== 'function' || bytes > maximumLine
              || peerCurrent() !== true) throw new Error('Conductor native write refused');
          const value: unknown = JSON.parse(line);
          // expose only the exact request identity and byte digest to the gate
          if (!isObject(value)) throw new Error('Conductor native write refused');
          const request: CodexConductorNativeWrite = Object.freeze({
            lease, holder: current, lineSha256: sha(line),
            ...(observerRead === undefined ? {} : { observerRead }),
            ...(typeof value.method === 'string' ? { method: value.method } : {}),
            ...(typeof value.id === 'string' || typeof value.id === 'number' ? { id: value.id } : {}),
          });
          // check the local proof and peer within the factory's durable admission transaction
          const admitted = nativeWriteTransaction(withAdmittedNativeWrite, request, () => {
            // a changed source, peer or queue cannot reach native
            if (observe() !== current || retained.stdin.destroyed || retained.stdin.writableEnded
                || retained.stdin.writableLength + bytes + 1 > maximumQueue || peerCurrent() !== true) throw new Error('Conductor native write refused');
            // bind the exact owned cold resume id before native can answer
            if (value.method === 'thread/resume' && typeof value.id === 'string') resumeRequestId = value.id;
            retained.stdin.write(line + '\n', error => {
              // an asynchronous pipe error leaves this effect unknown
              if (error != null) hold('native-transport-lost');
            });
            return undefined;
          });
          // an unsuccessful or drifted transaction is never acknowledged or retried
          if (observe() !== current || !admitted || retained.stdin.destroyed || retained.stdin.writableEnded
              || retained.stdin.writableLength > maximumQueue || peerCurrent() !== true) throw new Error('Conductor native write refused');
          return undefined;
        } catch {
          // a refused or ambiguous owning write cannot be automatically replayed
          hold('native-write-refused');
          throw new Error('Conductor native write refused');
        }
      },
    });
    const endpoint = await lstat(listener.path, { bigint: true });
    // record only the created private endpoint and exact applied process birth
    if (phase !== 'opening' || prepared === undefined || !endpoint.isSocket() || (endpoint.mode & 0o7777n) !== 0o600n
        || Number(endpoint.uid) !== process.getuid?.() || !same(listener.endpoint, identity(endpoint))) throw new Error('Conductor controller endpoint unavailable');
    const liveProof: ActiveCodexConductorHolderRecord = Object.freeze({
      ...base, phase: 'active', prepared, active, socket: Object.freeze({ ...listener.endpoint }),
    });
    await publish(liveProof);
    // an asynchronous transport failure cannot be overwritten by an active receipt
    if (phase !== 'opening') throw new Error('Conductor host holder startup state lost');
    proof = liveProof;
    phase = 'active';
    // a generation that changed before return cannot authorize even metadata reads
    if (observe() !== liveProof) throw new Error('Conductor host holder scope changed');
    startupKey.fill(0);

    const transport = listener;
    let chunks: Buffer[] = [];
    let length = 0;
    // frame only complete bounded utf8 lines from the verified native origin
    retained.stdout.on('data', (bytes: Buffer) => {
      // keep draining a held process without storing further native material
      if (phase !== 'active') return;
      let offset = 0;
      // process each complete line and keep at most one bounded final fragment
      while (offset < bytes.length) {
        const newline = bytes.indexOf(10, offset);
        const end = newline < 0 ? bytes.length : newline;
        const next = bytes.subarray(offset, end);
        length += next.length;
        // bound chunk-list overhead and line length independently
        if (length > maximumLine || chunks.length >= 4096) {
          chunks = []; length = 0;
          hold('native-frame-refused'); return;
        }
        chunks.push(next);
        // a fragment cannot change role state or authorize a callback
        if (newline < 0) break;
        try {
          const line = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length));
          chunks = []; length = 0;
          // cold startup is provisional: successful resume cannot arm work before catalog proof
          if (resumeRequestId !== undefined) {
            const candidate: unknown = JSON.parse(line);
            if (isObject(candidate) && candidate.id === resumeRequestId && Object.hasOwn(candidate, 'result')) {
              const holder = observe();
              const result = candidate.result;
              const threadId = binding.selection.params.threadId;
              try {
                // verify the actual native persisted descriptors for this exact resumed conversation
                if (holder === undefined || typeof threadId !== 'string' || !isObject(result)
                    || !isObject(result.thread) || result.thread.id !== threadId
                    || codexConductorCatalogFingerprint(readRestoredCatalog?.({ holder, threadId, requestId: resumeRequestId, nativeResult: result })) !== catalogSha256
                    || observe() !== holder) return hold('native-catalog-unproved');
                resumeRequestId = undefined;
              } catch {
                return hold('native-catalog-unproved');
              }
            }
          }
          // rejected native output cannot be skipped while later output remains actionable
          if (!transport.observeNative(line)) { hold('native-frame-refused'); return; }
        } catch {
          chunks = []; length = 0;
          hold('native-frame-refused'); return;
        }
        offset = newline + 1;
      }
    });
    retained.stdout.on('error', () => hold('native-transport-lost'));
    retained.stdout.on('end', () => hold('native-transport-lost'));
    // natural exit still requires kernel retirement proof, never inferred absence
    void retained.waitForExit().then(() => stop('native-exited')).catch(() => undefined);
    return Object.freeze({ path: listener.path, observe,
      // only the verified physical holder can attest its retained native lifecycle
      nativeIdle() {
        const idle = control.nativeIdle();
        return idle !== undefined && observe() === liveProof ? idle : undefined;
      },
      stop: () => stop('requested'), waitForExit: () => exit });
  } catch {
    // staging or activation failure never authorizes a replacement holder
    if (stagedRetirement !== undefined) await stop('startup-refused').catch(() => undefined);
    else {
      startupKey.fill(0);
      await closeControl().catch(() => undefined);
      // a reserved process with lost startup evidence stays held, not reusable
      if (lockOwned) await publish({ ...base, phase: 'held', ...(prepared === undefined ? {} : { prepared }), reason: 'startup-unproved' }).catch(() => undefined);
      await state.handle.close();
    }
    throw new Error('Conductor host holder startup refused');
  }
}
