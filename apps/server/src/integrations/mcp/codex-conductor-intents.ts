import { spawn } from 'node:child_process';
import { constants, fstatSync, lstatSync, realpathSync } from 'node:fs';
import { lstat, open, opendir, unlink, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, normalize } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { writePrivate } from '../../settings/files.js';
import { digest } from '../policy/service.js';
import type { CodexConductorCallBinding, CodexConductorEpochBinding } from './codex-conductor-lease.js';

const file = 'intents.json';
const lockFile = 'intents.lock';
const temporary = /^intents\.json\.[a-f0-9]{16}\.tmp$/u;
const maxBytes = 2 * 1024 * 1024;
const maxRows = 1024;
const maxRetiredEpochs = 2048;
const hash = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const identity = z.string().min(1).max(4096).regex(/^[^\x00-\x1f\x7f\p{Cs}]+$/u);
const callbackId = identity.max(512);
const counter = z.number().int().nonnegative().safe();
const sequence = counter.positive();
const epochBinding = z.object({ ownerAgentId: identity, placeId: identity, projectId: identity, holderId: identity,
  holderGeneration: identity, controllerEpoch: sequence, threadId: identity }).strict();
const callBinding = epochBinding.extend({ turnId: callbackId, turnSequence: sequence, callId: callbackId, tool: z.string().regex(/^[a-z][a-z0-9_]{0,127}$/u),
  nativeRequestId: z.union([identity, z.number().int().safe()]) }).strict();
const businessSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('generic'), requestDigest: hash, canonicalArgumentsDigest: hash, recordId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u) }).strict(),
  z.object({ kind: z.literal('domain_cursor'), requestDigest: hash.nullable(), canonicalArgumentsDigest: hash }).strict(),
  z.object({ kind: z.literal('lifecycle'), requestDigest: hash.nullable(), canonicalArgumentsDigest: hash }).strict()
]);
const resolutionSchema = z.object({ key: hash, epochDigest: hash, recordDigest: hash,
  disposition: z.enum(['not-dispatched', 'settled', 'retired']), proofDigest: hash }).strict();
const intentSchema = z.object({ key: hash, turnId: callbackId, turnSequence: sequence, callId: callbackId, tool: callBinding.shape.tool,
  nativeRequestDigest: hash, correlationId: z.string().regex(/^[A-Za-z0-9_-]{16}$/u), scopeDigest: hash, definitionDigest: hash, argumentsDigest: hash,
  state: z.enum(['reserved', 'dispatch-unknown', 'unknown', 'not-dispatched', 'settled', 'reconciled']),
  business: businessSchema.nullable(), domainReceiptDigest: hash.nullable(), resolution: resolutionSchema.nullable() }).strict();
const headSchema = z.object({ binding: epochBinding, digest: hash, turn: z.object({ id: callbackId, sequence }).strict().nullable() }).strict();
const documentSchema = z.object({ version: z.literal(1), revision: counter, head: headSchema.nullable(), retiredEpochs: z.array(hash).max(maxRetiredEpochs),
  records: z.array(intentSchema).max(maxRows) }).strict();
const inputSchema = z.object({ binding: callBinding, scopeDigest: hash, definitionDigest: hash, argumentsDigest: hash, correlationId: intentSchema.shape.correlationId }).strict();

export type CodexConductorIntentDirectory = Readonly<{ path: string; device: string; inode: string; uid: number }>;
export type CodexConductorIntentInput = Readonly<z.infer<typeof inputSchema>>;
export type CodexConductorIntentRecord = Readonly<z.infer<typeof intentSchema>>;
export type CodexConductorIntentBusiness = Readonly<z.infer<typeof businessSchema>>;
export type CodexConductorIntentResolution = Readonly<z.infer<typeof resolutionSchema>>;
export type CodexConductorIntentObservation = Readonly<{ epoch: CodexConductorEpochBinding; epochDigest: string; record: CodexConductorIntentRecord; recordDigest: string }>;
export type CodexConductorIntentSnapshot = Readonly<{ revision: number; epoch: CodexConductorEpochBinding | null; unresolved: boolean; records: readonly CodexConductorIntentObservation[] }>;
export type CodexConductorIntentIndexOptions = Readonly<{
  directory: CodexConductorIntentDirectory;
  /** independent proof that this exact directory allocation has never held role state */
  freshDirectory(directory: CodexConductorIntentDirectory): boolean;
  /** prove live successor and prior retirement using independent state, without reentering this locked index */
  verifyEpoch(candidate: CodexConductorEpochBinding, previous: CodexConductorEpochBinding | null, observation: unknown, snapshot: CodexConductorIntentSnapshot): boolean | Promise<boolean>;
  /** adjudicate only this exact recorded attempt from independent owning native/domain evidence */
  verifyResolution(record: CodexConductorIntentObservation, observation: unknown): unknown | Promise<unknown>;
}>;
declare const epochBrand: unique symbol;
declare const intentBrand: unique symbol;
export type CodexConductorIntentEpoch = Readonly<{ [epochBrand]: never }>;
export type CodexConductorIntent = Readonly<{ [intentBrand]: never }>;
export type CodexConductorIntentReservation = Readonly<{ kind: 'reserved'; intent: CodexConductorIntent } | { kind: 'refused' } | { kind: 'unavailable' }>;
type IntentOutcome = 'unknown' | 'not-dispatched' | 'settled';
type Document = z.infer<typeof documentSchema>;
type Head = NonNullable<Document['head']>;
type Locked = Readonly<{ root: FileHandle; lock: FileHandle; anchor: string }>;

// project only stable exact epoch coordinates, never a native request id
function epochOf(value: CodexConductorEpochBinding): CodexConductorEpochBinding {
  const { ownerAgentId, placeId, projectId, holderId, holderGeneration, controllerEpoch, threadId } = value;
  return { ownerAgentId, placeId, projectId, holderId, holderGeneration, controllerEpoch, threadId };
}

// bind every native call to one owning epoch, independent of its RPC id or tool name
function intentKey(head: string, turnId: string, callId: string): string {
  return digest(JSON.stringify(['rac-codex-conductor-intent-v1', head, turnId, callId]));
}

// unresolved work may not be pruned or used to validate a successor
function unresolved(record: CodexConductorIntentRecord): boolean {
  return record.state === 'reserved' || record.state === 'dispatch-unknown' || record.state === 'unknown';
}

// a content-free record is never evidence of its own real effect
function observe(head: Head, record: CodexConductorIntentRecord): CodexConductorIntentObservation {
  return structuredClone({ epoch: head.binding, epochDigest: head.digest, record, recordDigest: digest(JSON.stringify(record)) });
}

// project bounded metadata without requiring a verifier to reenter the same held lock
function snapshot(document: Document): CodexConductorIntentSnapshot {
  const head = document.head;
  return { revision: document.revision, epoch: head === null ? null : { ...head.binding }, unresolved: document.records.some(unresolved),
    records: head === null ? [] : document.records.map(record => observe(head, record)) };
}

// validate stored CAS bindings without assigning authority to any state label
function validate(document: Document): boolean {
  const { head, records, retiredEpochs } = document;
  if (new Set(retiredEpochs).size !== retiredEpochs.length || head === null && (records.length !== 0 || retiredEpochs.length !== 0)) return false;
  if (head === null) return true;
  if (head.digest !== digest(JSON.stringify(epochOf(head.binding))) || retiredEpochs.includes(head.digest)
    || head.turn === null && records.length !== 0 || new Set(records.map(record => record.key)).size !== records.length) return false;
  return records.every(record => record.key === intentKey(head.digest, record.turnId, record.callId)
    && head.turn?.id === record.turnId && head.turn.sequence === record.turnSequence
    && (record.state === 'reconciled') === (record.resolution !== null)
    && (record.resolution === null || record.resolution.key === record.key && record.resolution.epochDigest === head.digest)
    && (record.domainReceiptDigest === null || record.business?.kind === 'domain_cursor' || record.business?.kind === 'lifecycle'));
}

// use the repo's linux open-file-description lock, which the kernel drops on death
async function flock(handle: FileHandle): Promise<boolean> {
  return await new Promise<boolean>((resolve, reject) => {
    const child = spawn('/usr/bin/flock', ['--exclusive', '--nonblock', '--conflict-exit-code', '75', '3'],
      { env: { PATH: '/usr/bin:/bin', LANG: 'C' }, stdio: ['ignore', 'ignore', 'ignore', handle.fd] });
    child.once('error', reject);
    // distinguish only the kernel's known contention result from acquisition
    child.once('exit', code => { if (code === 0 || code === 75) resolve(code === 0); else reject(new Error('Codex intent lock unavailable')); });
  });
}

/** scoped, content-free replay fence; never a domain result store or native effect authority */
export class CodexConductorIntentIndex {
  private readonly options: CodexConductorIntentIndexOptions;
  private readonly epochs = new WeakMap<CodexConductorIntentEpoch, { key: string; predecessor: string | null }>();
  private activeEpoch?: CodexConductorIntentEpoch;
  private readonly intents = new WeakMap<CodexConductorIntent, { epoch: string; key: string }>();
  private readonly live = new Set<string>();
  private readonly suspended = new WeakSet<CodexConductorIntentEpoch>();
  private serial: Promise<unknown> = Promise.resolve();

  // accept only an explicitly selected exact private directory inode
  constructor(options: CodexConductorIntentIndexOptions) {
    const { path, device, inode, uid } = options.directory;
    if (!isAbsolute(path) || path === '/' || normalize(path) !== path || path.endsWith('/') || !/^\d+$/u.test(device) || !/^\d+$/u.test(inode)
      || !Number.isSafeInteger(uid) || uid < 0 || uid !== process.getuid?.()) throw new Error('Codex intent directory unavailable');
    this.options = Object.freeze({ ...options, directory: Object.freeze({ path, device, inode, uid }) });
  }

  // create only a positively fresh allocation; a missing or corrupt restart index remains unavailable
  async initialize(): Promise<boolean> {
    return await this.locked(false, async locked => {
      if (await this.load(locked, true) !== undefined || !this.options.freshDirectory(this.options.directory)) return false;
      await this.persist(locked, { version: 1, revision: 0, head: null, retiredEpochs: [], records: [] });
      return true;
    }, true);
  }

  // issue a process-local token for a new, independently verified controller epoch
  async activate(binding: CodexConductorEpochBinding, observation: unknown): Promise<CodexConductorIntentEpoch | undefined> {
    const parsed = epochBinding.safeParse(binding);
    if (!parsed.success) return undefined;
    const candidate = Object.freeze(epochOf(parsed.data));
    const key = digest(JSON.stringify(candidate));
    return await this.locked(undefined, async locked => {
      const document = await this.load(locked);
      const prior = document?.head?.binding ?? null;
      // exact old identities and unresolved predecessors can never reopen dispatch
      if (document === undefined || document.head?.digest === key || document.retiredEpochs.includes(key) || document.records.some(unresolved)
        || prior !== null && (document.retiredEpochs.length === maxRetiredEpochs || prior.holderId === candidate.holderId
          && prior.holderGeneration === candidate.holderGeneration && prior.controllerEpoch >= candidate.controllerEpoch)
        || await this.options.verifyEpoch(candidate, prior === null ? null : Object.freeze({ ...prior }), observation, snapshot(document)) !== true) return undefined;
      await this.persist(locked, { ...document, revision: document.revision + 1, head: { binding: candidate, digest: key, turn: null }, records: [],
        retiredEpochs: document.head === null ? document.retiredEpochs : [...document.retiredEpochs, document.head.digest] });
      const token = Object.freeze(Object.create(null) as CodexConductorIntentEpoch);
      this.epochs.set(token, { key, predecessor: document.head?.digest ?? null });
      this.activeEpoch = token;
      return token;
    });
  }

  // match only this instance's verified durable activation, optionally for one exact predecessor
  matchesEpoch(token: CodexConductorIntentEpoch, binding: CodexConductorEpochBinding, predecessor?: CodexConductorEpochBinding): boolean {
    const selected = this.epochs.get(token);
    return selected !== undefined && this.activeEpoch === token && !this.suspended.has(token) && selected.key === digest(JSON.stringify(epochOf(binding)))
      && (predecessor === undefined || selected.predecessor === digest(JSON.stringify(epochOf(predecessor))));
  }

  // lose new admission immediately on uncertain index settlement, even within the same controller
  suspend(epoch: CodexConductorIntentEpoch): void {
    if (this.epochs.has(epoch)) this.suspended.add(epoch);
  }

  // bind a native callback to one durable reservation before other business or model effects
  async reserve(epoch: CodexConductorIntentEpoch, input: CodexConductorIntentInput, current: () => boolean): Promise<CodexConductorIntentReservation> {
    const parsed = inputSchema.safeParse(input);
    const authorized = this.epochs.get(epoch)?.key;
    if (!parsed.success || authorized === undefined || this.activeEpoch !== epoch || this.suspended.has(epoch)) return { kind: 'refused' };
    const { binding, scopeDigest, definitionDigest, argumentsDigest, correlationId } = parsed.data;
    const { turnId, turnSequence, callId, tool, nativeRequestId } = binding;
    const key = intentKey(authorized, turnId, callId);
    return await this.locked<CodexConductorIntentReservation>({ kind: 'unavailable' }, async locked => {
      const document = await this.load(locked);
      const head = document?.head;
      if (document === undefined) return { kind: 'unavailable' };
      // no older controller, turn, unresolved outcome or duplicate identity can reserve
      if (head == null || head.digest !== authorized || this.suspended.has(epoch) || !isDeepStrictEqual(head.binding, epochOf(binding))
        || document.records.some(record => record.key === key || record.state === 'unknown')
        || head.turn !== null && (head.turn.sequence > turnSequence || head.turn.sequence === turnSequence && head.turn.id !== turnId
          || head.turn.sequence < turnSequence && (head.turn.id === turnId || document.records.some(unresolved))) || !current()) return { kind: 'refused' };
      const records = head.turn?.sequence === turnSequence ? document.records : [];
      // all current-turn identities are retained so a different RPC id cannot replay one
      if (records.length >= maxRows) return { kind: 'refused' };
      const record: CodexConductorIntentRecord = { key, turnId, turnSequence, callId, tool, nativeRequestDigest: digest(JSON.stringify(nativeRequestId)),
        correlationId, scopeDigest, definitionDigest, argumentsDigest, state: 'reserved', business: null, domainReceiptDigest: null, resolution: null };
      await this.persist(locked, { ...document, revision: document.revision + 1, head: { ...head, turn: { id: turnId, sequence: turnSequence } }, records: [...records, record] });
      const intent = Object.freeze(Object.create(null) as CodexConductorIntent);
      this.intents.set(intent, { epoch: authorized, key });
      this.live.add(key);
      return { kind: 'reserved', intent };
    });
  }

  // mark possible native dispatch before the synchronous final gateway permit
  async arm(intent: CodexConductorIntent): Promise<boolean> {
    return await this.change(intent, record => record.state === 'reserved' ? { ...record, state: 'dispatch-unknown' } : undefined);
  }

  // link only private canonical business coordinates, never caller argument or result bytes
  async link(intent: CodexConductorIntent, value: CodexConductorIntentBusiness): Promise<boolean> {
    const business = businessSchema.safeParse(value);
    if (!business.success) return false;
    return await this.change(intent, record => record.state === 'dispatch-unknown' && record.business === null ? { ...record, business: business.data } : undefined);
  }

  // only the original live gateway operation can attest its no-permit path or settle its final bookwork
  async finish(intent: CodexConductorIntent, outcome: IntentOutcome, domainReceiptDigest: string | null = null): Promise<boolean> {
    if (!['unknown', 'not-dispatched', 'settled'].includes(outcome) || domainReceiptDigest !== null && !hash.safeParse(domainReceiptDigest).success) return false;
    return await this.change(intent, record => (record.state === 'dispatch-unknown' || record.state === 'reserved' && outcome === 'not-dispatched')
      ? { ...record, state: outcome, domainReceiptDigest } : undefined);
  }

  // close only the original local capability without rewriting or reopening any durable state
  close(intent: CodexConductorIntent): void {
    const record = this.intents.get(intent);
    if (record === undefined) return;
    this.intents.delete(intent);
    this.live.delete(record.key);
  }

  // inspect without writing, activating an epoch, or inferring authority from filed receipts
  async inspect(): Promise<CodexConductorIntentSnapshot | undefined> {
    return await this.locked(undefined, async locked => {
      const document = await this.load(locked);
      if (document === undefined) return undefined;
      return snapshot(document);
    });
  }

  // reconcile independently observed exact prior evidence; never retry or release any payload
  async reconcile(key: string, observation: unknown): Promise<boolean> {
    if (!hash.safeParse(key).success) return false;
    return await this.locked(false, async locked => {
      const document = await this.load(locked);
      const head = document?.head;
      const record = document?.records.find(entry => entry.key === key);
      // any foreign-process retirement must be established by the independent verifier too
      if (document === undefined || head == null || record === undefined || this.live.has(key) || !unresolved(record)) return false;
      const expected = observe(head, record);
      const resolved = resolutionSchema.safeParse(await this.options.verifyResolution(observe(head, record), observation));
      // only a proof for this exact prior observation can close its unresolved fence
      if (!resolved.success || resolved.data.key !== expected.record.key || resolved.data.epochDigest !== expected.epochDigest
        || resolved.data.recordDigest !== expected.recordDigest) return false;
      await this.persist(locked, { ...document, revision: document.revision + 1, records: document.records.map(entry => entry.key === key
        ? { ...entry, state: 'reconciled', resolution: resolved.data } : entry) });
      return true;
    });
  }

  // compare and swap only the exact privately owned attempt within the current epoch
  private async change(intent: CodexConductorIntent, update: (record: CodexConductorIntentRecord) => CodexConductorIntentRecord | undefined): Promise<boolean> {
    const authority = this.intents.get(intent);
    if (authority === undefined) return false;
    return await this.locked(false, async locked => {
      const document = await this.load(locked);
      if (document === undefined || document.head?.digest !== authority.epoch || this.intents.get(intent) !== authority) return false;
      const index = document.records.findIndex(entry => entry.key === authority.key);
      const record = document.records[index];
      const changed = record === undefined ? undefined : update(record);
      if (changed === undefined) return false;
      document.records[index] = changed;
      await this.persist(locked, { ...document, revision: document.revision + 1 });
      return this.intents.get(intent) === authority;
    });
  }

  // serialize this instance and keep the physical kernel lock for each durable CAS
  private async locked<T>(unavailable: T, use: (locked: Locked) => Promise<T>, initialize = false): Promise<T> {
    const action = async () => {
      let root: FileHandle | undefined;
      let lock: FileHandle | undefined;
      try {
        root = await open(this.options.directory.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        const anchor = `/proc/self/fd/${root.fd}`;
        this.checkRoot(root);
        // read-only inspection cannot create a fresh lock or replacement journal
        if (initialize && !this.options.freshDirectory(this.options.directory)) return unavailable;
        lock = await open(join(anchor, lockFile), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (initialize ? constants.O_CREAT : 0), 0o600);
        const locked = { root, lock, anchor };
        this.checkLock(locked);
        if (!await flock(lock)) return unavailable;
        this.checkLock(locked);
        return await use(locked);
      } catch { return unavailable; }
      finally { await lock?.close().catch(() => undefined); await root?.close().catch(() => undefined); }
    };
    const next = this.serial.then(action);
    this.serial = next.then(() => undefined, () => undefined);
    return await next;
  }

  // reject substituted, aliased or externally accessible owner roots
  private checkRoot(root: FileHandle): void {
    const expected = this.options.directory;
    const pinned = fstatSync(root.fd, { bigint: true });
    const named = lstatSync(expected.path, { bigint: true });
    if (!pinned.isDirectory() || !named.isDirectory() || realpathSync(expected.path) !== expected.path
      || pinned.dev !== named.dev || pinned.ino !== named.ino || String(pinned.dev) !== expected.device || String(pinned.ino) !== expected.inode
      || pinned.uid !== BigInt(expected.uid) || pinned.uid !== named.uid || pinned.mode !== named.mode || (pinned.mode & 0o7777n) !== 0o700n) throw new Error('Codex intent root unavailable');
  }

  // ensure the exclusively locked file description still owns the exact lock name
  private checkLock(locked: Locked): void {
    this.checkRoot(locked.root);
    const pinned = fstatSync(locked.lock.fd, { bigint: true });
    const named = lstatSync(join(locked.anchor, lockFile), { bigint: true });
    if (!pinned.isFile() || !named.isFile() || pinned.uid !== BigInt(this.options.directory.uid) || (pinned.mode & 0o7777n) !== 0o600n
      || pinned.nlink !== 1n || pinned.size !== 0n || pinned.dev !== named.dev || pinned.ino !== named.ino
      || pinned.uid !== named.uid || pinned.mode !== named.mode || pinned.nlink !== named.nlink || pinned.size !== named.size) throw new Error('Codex intent lock replaced');
  }

  // read bounded exact owner-only bytes with no absent-state fallback outside bootstrap
  private async load(locked: Locked, optional = false): Promise<Document | undefined> {
    const path = join(locked.anchor, file);
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
      if (optional && error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (handle === undefined) return undefined;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.uid !== this.options.directory.uid || (stat.mode & 0o7777) !== 0o600 || stat.nlink !== 1 || stat.size > maxBytes) throw new Error('Codex intent journal unavailable');
      const buffer = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const named = lstatSync(path);
      const bytes = buffer.subarray(0, bytesRead);
      const text = bytes.toString('utf8');
      if (bytesRead !== stat.size || stat.dev !== named.dev || stat.ino !== named.ino || stat.uid !== named.uid || stat.mode !== named.mode
        || stat.nlink !== named.nlink || stat.size !== named.size || stat.mtimeMs !== named.mtimeMs || stat.ctimeMs !== named.ctimeMs
        || !Buffer.from(text).equals(bytes)) throw new Error('Codex intent journal changed');
      const document = documentSchema.parse(JSON.parse(text));
      this.checkLock(locked);
      if (!validate(document)) throw new Error('Codex intent journal binding unavailable');
      return document;
    } finally { await handle.close(); }
  }

  // publish one bounded version through the existing private fsync-and-rename writer
  private async persist(locked: Locked, document: Document): Promise<void> {
    const text = JSON.stringify(document);
    if (Buffer.byteLength(text) > maxBytes || !documentSchema.safeParse(document).success || !validate(document)) throw new Error('Codex intent journal full');
    let count = 0;
    // retire only failed private temporary files, never any published intent record
    for await (const entry of await opendir(locked.anchor)) {
      if (++count > 8) throw new Error('Codex intent journal directory unavailable');
      if (entry.name === file || entry.name === lockFile) continue;
      if (!entry.isFile() || !temporary.test(entry.name)) throw new Error('Codex intent journal directory unavailable');
      const path = join(locked.anchor, entry.name);
      const stat = await lstat(path);
      if (!stat.isFile() || stat.uid !== this.options.directory.uid || (stat.mode & 0o7777) !== 0o600 || stat.nlink !== 1) throw new Error('Codex intent staging unavailable');
      await unlink(path);
    }
    this.checkLock(locked);
    await writePrivate(join(locked.anchor, file), text);
    if (!isDeepStrictEqual(await this.load(locked), document)) throw new Error('Codex intent publication unavailable');
  }
}
