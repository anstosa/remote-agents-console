import { spawnSync } from 'node:child_process';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, readSync,
  realpathSync, statfsSync, writeFileSync, type BigIntStats } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

export const codexConductorPrivatePoolLimits = Object.freeze({ retainedBytes: 2 * 1024 ** 3, peakBytes: 5 * 512 * 1024 ** 2 });
const mib = 1024 ** 2;
// partition mutable role-state accounting; installed immutable binaries are separately provisioned sources
export const codexConductorPrivatePoolPartitions = Object.freeze({
  // give the disposable trial space for two bounded retired rollout copies without raising aggregate limits
  production: Object.freeze({ retainedBytes: 1152 * mib, peakBytes: 1152 * mib }),
  trial: Object.freeze({ retainedBytes: 576 * mib, peakBytes: 704 * mib }),
  metadata: Object.freeze({ retainedBytes: 192 * mib, peakBytes: 576 * mib }),
  qualificationApp: Object.freeze({ retainedBytes: 128 * mib, peakBytes: 128 * mib }),
});
const unavailable = 'Conductor private storage pool unavailable';
const headerName = '.pool.json';
const maxRowBytes = 4096;
const maxAllocations = 1024;
const maxEntries = 32_768;
const maxDepth = 32;
const domain = 'rac-conductor/private-pool/v1\0';
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const allocationName = z.string().regex(/^[a-f0-9]{32}$/u);
const identifier = z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/u);
const decimal = z.string().regex(/^(?:0|[1-9]\d{0,19})$/u);
const count = z.number().int().nonnegative().safe();
const inodeSchema = z.object({ device: decimal, inode: decimal }).strict();
const identitySchema = inodeSchema.extend({ uid: count }).strict();
const directorySchema = identitySchema.extend({ path: z.string() }).strict();
const amountSchema = z.object({ retainedBytes: count, peakBytes: count.positive() }).strict();
const selectorSchema = z.object({ ownerAgentId: identifier, generation: identifier }).strict();
const requestSchema = selectorSchema.extend({ descriptorSha256: digest, ...amountSchema.shape }).strict();
const pendingRequestSchema = selectorSchema.extend(amountSchema.shape).strict();
const writerSchema = z.object({ pid: z.number().int().min(2).max(0x7fff_ffff), startTime: z.string().regex(/^\d{1,24}$/u),
  bootId: z.string().uuid() }).strict();
const poolSchema = z.object({ kind: z.literal('pool'), root: identitySchema, pathSha256: digest, limits: amountSchema }).strict();
const reservationSchema = z.object({ kind: z.literal('reserve'), id: allocationName, request: requestSchema }).strict();
const pendingSchema = reservationSchema.extend({ kind: z.literal('unbound'), request: pendingRequestSchema, writer: writerSchema.optional() });
const readySchema = z.object({ kind: z.literal('ready'), id: allocationName, reserved: digest, directory: identitySchema }).strict();
const retiredSchema = readySchema.extend({ kind: z.literal('retired') });
const abandonedSchema = readySchema.extend({ kind: z.literal('abandoned') });
const bindingSchema = readySchema.extend({ kind: z.literal('binding'), descriptorSha256: digest });
const recordSchema = z.discriminatedUnion('kind', [poolSchema, reservationSchema, pendingSchema, readySchema, retiredSchema, abandonedSchema, bindingSchema]);
const diskSchema = z.object({ record: recordSchema, file: inodeSchema, mac: digest }).strict();
const member = /^([a-f0-9]{32})(?:\.(reserve|ready|binding|retired|abandoned))?$/u;
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const readerFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
// linux o_path observes data inodes without opening devices or streams if a name races
const identityFlags = 0o10000000 | constants.O_NOFOLLOW;

type Record = z.infer<typeof recordSchema>;
type Stored = Readonly<{ record: Record; sha256: string; stamp: BigIntStats }>;
type Marker = { reentered: boolean };
type Lock = Readonly<{ fd: number; anchor: string; mount: string; marker: Marker }>;
type Entry = CodexConductorPrivateAllocationState & Readonly<{ reserved: string }>;
type Inventory = Readonly<{ entries: Map<string, Entry>; actual: bigint; retained: bigint; peak: bigint }>;
type Members = { directory?: BigIntStats; reserve?: Stored; ready?: Stored; binding?: Stored; retired?: Stored; abandoned?: Stored };
type Failure = 'busy' | 'refused' | 'capacity';
type Result<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; reason: Failure }>;
const locks = new Map<string, Marker>();

export type CodexConductorPrivateDirectory = Readonly<z.infer<typeof directorySchema>>;
export type CodexConductorPrivateSelector = Readonly<z.infer<typeof selectorSchema>>;
export type CodexConductorPrivateRequest = Readonly<z.infer<typeof requestSchema>>;
export type CodexConductorPrivatePendingRequest = Readonly<z.infer<typeof pendingRequestSchema>>;
export type CodexConductorPrivateAllocation = Readonly<{ id: string; request: CodexConductorPrivateRequest; directory: CodexConductorPrivateDirectory }>;
export type CodexConductorPrivateWriter = Readonly<z.infer<typeof writerSchema>>;
export type CodexConductorPrivateUnboundAllocation = Readonly<{ id: string; request: CodexConductorPrivatePendingRequest;
  directory: CodexConductorPrivateDirectory; writer?: CodexConductorPrivateWriter }>;
declare const descriptorBindingBrand: unique symbol;
export type CodexConductorPrivateDescriptorBinding = Readonly<{ [descriptorBindingBrand]: never }>;
/** Durable selectors for independent physical discovery, never liveness or write authority. */
export type CodexConductorPrivateAllocationState = Readonly<{ allocation: CodexConductorPrivateAllocation; retired: boolean; unbound?: never }>
  | Readonly<{ allocation: CodexConductorPrivateUnboundAllocation; retired: boolean; unbound: true }>;
export type CodexConductorPrivatePoolUsage = Readonly<{ allocations: number; retired: number; actualBytes: number;
  retainedBytes: number; peakBytes: number; overCapacity: boolean }>;
export type CodexConductorPrivatePoolOptions = Readonly<{
  directory: CodexConductorPrivateDirectory;
  /** pool-specific rac/host key; never publish it to disk or grant it to a native process */
  key: Buffer;
  limits?: Readonly<z.infer<typeof amountSchema>>;
  current(): boolean;
  /** independent proof that a new pool was intended, in addition to a locked empty directory */
  freshDirectory(directory: CodexConductorPrivateDirectory): boolean;
  /** independently prove exact allocation retirement and absence of a surviving writer */
  verifyRetired(allocation: CodexConductorPrivateAllocation, observation: unknown): boolean;
  /** snapshot an actual reservation creator for later recovery without granting its authority */
  unboundWriter?(): CodexConductorPrivateWriter;
  /** independently prove the abandoned reservation's exact prior writer cannot bind or use it */
  verifyAbandonedUnbound?(allocation: CodexConductorPrivateUnboundAllocation, observation: unknown): boolean;
  /** optional exact live endpoint proof for a controller.sock inside an owned allocation */
  socket?(path: string, identity: Readonly<z.infer<typeof identitySchema>>): boolean;
}>;
export type CodexConductorPrivatePool = Readonly<{
  initialize(): Result<CodexConductorPrivatePoolUsage>;
  inspect(): Result<CodexConductorPrivatePoolUsage>;
  /** bounded full snapshot; the pool lock is not retained after this read */
  allocations(): Result<readonly CodexConductorPrivateAllocationState[]>;
  lookup(selector: CodexConductorPrivateSelector): Result<CodexConductorPrivateAllocationState | undefined>;
  reserve(request: CodexConductorPrivateRequest): Result<CodexConductorPrivateAllocation>;
  /** reserve real inode coordinates before the descriptor can include its exact source layout */
  reserveUnbound(request: CodexConductorPrivatePendingRequest, mode?: 'exclusive-owner'): Result<Readonly<{
    allocation: CodexConductorPrivateUnboundAllocation; binding: CodexConductorPrivateDescriptorBinding;
  }>>;
  /** publish the exact descriptor once using the live reservation's process-local token */
  bindDescriptor(binding: CodexConductorPrivateDescriptorBinding, descriptorSha256: string): Result<CodexConductorPrivateAllocation>;
  /** surrender a local attempt's unused descriptor capability and release its reserved exposure */
  abandonUnbound(binding: CodexConductorPrivateDescriptorBinding): Result<CodexConductorPrivatePoolUsage>;
  /** recover a signed unbound allocation after an independent prior-writer proof */
  recoverUnbound(allocation: CodexConductorPrivateUnboundAllocation, observation: unknown): Result<CodexConductorPrivatePoolUsage>;
  retire(allocation: CodexConductorPrivateAllocation, observation: unknown): Result<CodexConductorPrivatePoolUsage>;
  close(): void;
}>;

// return only content-free refusals from storage inspection
const refusal = (reason: Failure) => Object.freeze({ ok: false as const, reason });
// expose checked snapshots without leaking the public ledger implementation
const success = <T>(value: T) => Object.freeze({ ok: true as const, value });
// hash exact canonical receipt bytes and immutable generation selectors
const sha = (value: string): string => createHash('sha256').update(value).digest('hex');
// derive a short directory name from the generation to fit production unix socket paths
const allocationId = ({ ownerAgentId, generation }: CodexConductorPrivateSelector): string => sha(JSON.stringify([ownerAgentId, generation])).slice(0, 32);
// pin a real filesystem identity without trusting a persisted label
const inode = (entry: BigIntStats) => ({ device: String(entry.dev), inode: String(entry.ino) });
// compare owner as well as the device and inode
const identity = (entry: BigIntStats) => ({ ...inode(entry), uid: Number(entry.uid) });
// compare both content and namespace mutation stamps surrounding an observation
const stable = (left: BigIntStats, right: BigIntStats): boolean => left.dev === right.dev && left.ino === right.ino
  && left.uid === right.uid && left.mode === right.mode && left.nlink === right.nlink && left.size === right.size
  && left.blocks === right.blocks && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
// charge sparse files and allocated disk blocks conservatively
const size = (entry: BigIntStats): bigint => greater(entry.size, entry.blocks * 512n);
// avoid summing reservation and observed bytes for the same allocation
const greater = (left: bigint, right: bigint): bigint => left > right ? left : right;

// require literal synchronous positive proof from trusted factory callbacks
function positive(value: unknown): boolean {
  // a mistakenly async verifier cannot escape the locked transaction or reject unhandled
  if (value instanceof Promise) void value.catch(() => undefined);
  return value === true;
}

// refuse same-device nested bind aliases as well as different filesystems
function mountId(fd: number): string {
  const match = /^mnt_id:\s*([1-9]\d*)$/mu.exec(readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'));
  // mount identity comes from the actual open descriptor
  if (match === null) throw new Error(unavailable);
  return match[1]!;
}

// scan top-level names without allocating an arbitrary directory listing
function names(anchor: string, visit: (name: string) => void): void {
  const stream = opendirSync(anchor);
  let scanned = 0;
  try {
    // bound work even when foreign entries crowd the pool
    for (let entry = stream.readSync(); entry !== null; entry = stream.readSync()) {
      // a full evidence set is held rather than evicted
      if (++scanned > maxEntries) throw new Error(unavailable);
      visit(entry.name);
    }
  } finally { stream.closeSync(); }
}

/** aggregate admission accounting; live writers still need independent byte ceilings or budget enforcement */
export function openCodexConductorPrivatePool(options: CodexConductorPrivatePoolOptions): CodexConductorPrivatePool {
  const directory = Object.freeze(directorySchema.parse(options.directory));
  const limits = Object.freeze(amountSchema.parse(options.limits ?? codexConductorPrivatePoolLimits));
  const { current, freshDirectory, verifyRetired, unboundWriter, verifyAbandonedUnbound, socket } = options;
  const { path, ...root } = directory;
  // refuse copied locations, borrowed ownership and malformed options before opening anything
  if (!isAbsolute(path) || normalize(path) !== path || path.endsWith('/') || Buffer.byteLength(path) > 4096
      || /[\x00-\x1f\x7f\p{Cs}]/u.test(path) || root.uid !== process.getuid?.() || limits.retainedBytes > limits.peakBytes
      || !Buffer.isBuffer(options.key) || options.key.length !== 32 || typeof current !== 'function'
      || typeof freshDirectory !== 'function' || typeof verifyRetired !== 'function' || socket !== undefined && typeof socket !== 'function'
      || unboundWriter !== undefined && typeof unboundWriter !== 'function'
      || verifyAbandonedUnbound !== undefined && typeof verifyAbandonedUnbound !== 'function') throw new Error(unavailable);
  const location = `${root.device}:${root.inode}`;
  const pool: z.infer<typeof poolSchema> = { kind: 'pool', root, pathSha256: sha(path), limits };
  let closed = false;
  let pin: number;
  try { pin = openSync(path, directoryFlags); }
  catch { throw new Error(unavailable); }
  const key = createHmac('sha256', options.key).update(domain).update(JSON.stringify(pool)).digest();
  const bindings = new WeakMap<CodexConductorPrivateDescriptorBinding, CodexConductorPrivateUnboundAllocation>();
  // enforce both pinned and named identity before and after every local transaction
  function check(fd: number): BigIntStats {
    const opened = fstatSync(fd, { bigint: true });
    const named = lstatSync(path, { bigint: true });
    // do not repair a changed permission, process owner or name
    if (closed || !opened.isDirectory() || !named.isDirectory() || realpathSync(path) !== path
        || !isDeepStrictEqual(identity(opened), root) || !stable(opened, named) || (opened.mode & 0o7777n) !== 0o700n) throw new Error(unavailable);
    return opened;
  }
  let mount: string;
  try { check(pin); mount = mountId(pin); }
  catch { closeSync(pin); key.fill(0); throw new Error(unavailable); }

  // verify that the named root still resolves through the exact locally pinned mount
  function namedMount(): boolean {
    const fd = openSync(path, directoryFlags);
    try { check(fd); return mountId(fd) === mount; }
    finally { closeSync(fd); }
  }

  // hold an actual kernel lock on a new open description until the owning parent closes it
  function locked<T>(use: (lock: Lock) => Result<T>): Result<T> {
    const nested = locks.get(location);
    // poison any reentrant caller instead of weakening the shared lock
    if (nested !== undefined) { nested.reentered = true; return refusal('busy'); }
    const marker = { reentered: false };
    locks.set(location, marker);
    let fd: number | undefined;
    try {
      check(pin);
      fd = openSync(`/proc/self/fd/${pin}/.`, directoryFlags);
      const result = spawnSync('/usr/bin/flock', ['--exclusive', '--nonblock', '--conflict-exit-code', '75', '3'],
        { stdio: ['ignore', 'ignore', 'ignore', fd], cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C' }, timeout: 1000 });
      // only a documented lock conflict can be called busy
      if (result.status !== 0 || result.error !== undefined) return refusal(result.status === 75 ? 'busy' : 'refused');
      // refuse a same-inode mount remap as well as a replaced root directory
      if (mountId(fd) !== mount || !namedMount()) return refusal('refused');
      const lock = { fd, anchor: `/proc/self/fd/${fd}`, mount, marker };
      // runtime admission is independent of the ledger and must be current inside the lock
      if (!admissible(lock)) return refusal('refused');
      const value = use(lock);
      // callers cannot consume a receipt through a remapped pool name
      if (!namedMount()) return refusal('refused');
      return marker.reentered ? refusal('busy') : value;
    } catch { return refusal('refused'); }
    finally {
      // closing the fresh description unlocks it in the kernel
      if (fd !== undefined) closeSync(fd);
      locks.delete(location);
    }
  }

  // prevent callback reentry and reject drift before any new ledger publication
  function admissible(lock: Lock): boolean {
    check(lock.fd);
    return !lock.marker.reentered && positive(current()) && !lock.marker.reentered && !closed && namedMount();
  }

  // sign exact file identity as well as canonical content and pool scope
  function signature(record: Record, file: z.infer<typeof inodeSchema>): string {
    return createHmac('sha256', key).update(domain).update(JSON.stringify([record, file])).digest('hex');
  }

  // privately read one bounded, immutable ledger record, never application data
  function read(lock: Lock, name: string): Stored {
    const file = join(lock.anchor, name);
    const fd = openSync(file, readerFlags);
    try {
      const stamp = fstatSync(fd, { bigint: true });
      // private metadata cannot be a mounted alias, linked file or arbitrary input stream
      if (!stamp.isFile() || stamp.nlink !== 1n || Number(stamp.uid) !== root.uid || (stamp.mode & 0o7777n) !== 0o600n
          || stamp.size < 1n || stamp.size > BigInt(maxRowBytes) || mountId(fd) !== lock.mount) throw new Error(unavailable);
      const bytes = Buffer.alloc(Number(stamp.size) + 1);
      const readBytes = readSync(fd, bytes, 0, bytes.length, 0);
      const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, readBytes));
      const parsed = diskSchema.parse(JSON.parse(raw));
      // canonical encoding excludes duplicate keys and signed receipts copied onto another inode
      if (BigInt(readBytes) !== stamp.size || raw !== JSON.stringify(parsed) + '\n' || !stable(stamp, lstatSync(file, { bigint: true }))
          || !isDeepStrictEqual(parsed.file, inode(stamp)) || !timingSafeEqual(Buffer.from(parsed.mac, 'hex'),
            Buffer.from(signature(parsed.record, parsed.file), 'hex'))) throw new Error(unavailable);
      return { record: parsed.record, sha256: sha(raw), stamp };
    } finally { closeSync(fd); }
  }

  // publish an exclusive durable row and keep partial evidence on any failed write
  function publish(lock: Lock, name: string, supplied: Record): Stored {
    check(lock.fd);
    const record = recordSchema.parse(supplied);
    const filePath = join(lock.anchor, name);
    const fd = openSync(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      const file = inode(fstatSync(fd, { bigint: true }));
      const raw = JSON.stringify({ record, file, mac: signature(record, file) }) + '\n';
      // never produce a record that cannot later be checked under the same rules
      if (Buffer.byteLength(raw) > maxRowBytes) throw new Error(unavailable);
      writeFileSync(fd, raw);
      fsyncSync(fd);
      fsyncSync(lock.fd);
      const published = read(lock, name);
      // require the same synced inode and bytes before letting callers allocate
      if (published.sha256 !== sha(raw) || !stable(published.stamp, fstatSync(fd, { bigint: true }))) throw new Error(unavailable);
      return published;
    } finally { closeSync(fd); }
  }

  // require the expected allocation bytes to belong to this mounted private root
  function owned(entry: BigIntStats): boolean {
    return String(entry.dev) === root.device && Number(entry.uid) === root.uid && (entry.mode & 0o7022n) === 0n;
  }

  // reserve filesystem-sized space for the receipt and directory entry before metadata publication
  function publicationBlock(lock: Lock): bigint {
    return greater(4096n, statfsSync(lock.anchor, { bigint: true }).bsize);
  }

  // inspect only names and kernel sizes beneath a pinned allocation, never private file contents
  function tree(lock: Lock, file: string, canonical: string, entry: BigIntStats, depth: number, budget: { entries: number }): bigint {
    // no traversal through symlinks, hardlinks or unbounded directory trees
    if (++budget.entries > maxEntries || depth > maxDepth || !owned(entry)) throw new Error(unavailable);
    // the only special file admitted is the independently known private controller endpoint
    if (entry.isSocket() && canonical.endsWith('/controller.sock')) {
      // never connect to a socket or treat its pathname or stored inode as proof
      if (entry.nlink !== 1n || (entry.mode & 0o7777n) !== 0o600n || socket === undefined
          || !positive(socket(canonical, Object.freeze(identity(entry)))) || lock.marker.reentered
          || !stable(entry, lstatSync(file, { bigint: true }))) throw new Error(unavailable);
      return size(entry);
    }
    // refuse foreign special files and multiple names for a regular inode before open
    if (!entry.isDirectory() && (!entry.isFile() || entry.nlink !== 1n)) throw new Error(unavailable);
    const fd = openSync(file, entry.isDirectory() ? directoryFlags : identityFlags);
    try {
      // bind regular files too so same-device mount replacements cannot evade accounting
      if (mountId(fd) !== lock.mount || !stable(entry, fstatSync(fd, { bigint: true }))) throw new Error(unavailable);
      let total = size(entry);
      // iterate only the bound directory descriptor
      if (entry.isDirectory()) {
        const anchor = `/proc/self/fd/${fd}`;
        // charge each observed child once without following directory entries through aliases
        names(anchor, name => {
          const child = join(anchor, name);
          total += tree(lock, child, join(canonical, name), lstatSync(child, { bigint: true }), depth + 1, budget);
        });
      }
      // a concurrent replacement or observed growth never reduces measured capacity
      if (!stable(entry, fstatSync(fd, { bigint: true })) || !stable(entry, lstatSync(file, { bigint: true }))) throw new Error(unavailable);
      return total;
    } finally { closeSync(fd); }
  }

  // cross-check all immutable receipts and count observed and unspent bytes in one locked view
  function inventory(lock: Lock): Inventory {
    const start = check(lock.fd);
    const header = read(lock, headerName);
    // missing, malformed or copied header never means fresh storage
    if (!isDeepStrictEqual(header.record, pool)) throw new Error(unavailable);
    let overhead = size(start) + size(header.stamp);
    const groups = new Map<string, Members>();
    // foreign names or interrupted allocations remain evidence, not cleanup candidates
    names(lock.anchor, name => {
      // the already pinned root header counts exactly once
      if (name === headerName) return;
      const match = member.exec(name);
      // do not walk unrelated root content or coerce it into an owned allocation
      if (match === null) throw new Error(unavailable);
      const id = match[1]!;
      const suffix = match[2] as Exclude<keyof Members, 'directory'> | undefined;
      const group = groups.get(id) ?? {};
      groups.set(id, group);
      // never drop old receipts when reaching the bounded registry
      if (groups.size > maxAllocations) throw new Error(unavailable);
      // a directory is meaningful only with both signed allocation receipts
      if (suffix === undefined) group.directory = lstatSync(join(lock.anchor, name), { bigint: true });
      else {
        const record = read(lock, name);
        // exact names are part of the ledger; alien or partial records hold the pool
        if (record.record.kind === 'pool' || (record.record.kind !== suffix && !(suffix === 'reserve' && record.record.kind === 'unbound'))
            || record.record.id !== id) throw new Error(unavailable);
        group[suffix] = record;
        overhead += size(record.stamp);
      }
    });
    const entries = new Map<string, Entry>();
    const budget = { entries: 0 };
    const retirementMargin = publicationBlock(lock);
    let actual = overhead, retained = overhead, peak = overhead;
    // every allocation consumes actual storage plus only its remaining reserved exposure
    for (const [id, group] of groups) {
      const receipt = group.reserve?.record;
      const ready = group.ready?.record;
      const binding = group.binding?.record;
      const ended = group.retired?.record;
      const abandoned = group.abandoned?.record;
      const entry = group.directory;
      // preserve a crash after reservation or directory creation until explicit recovery exists
      if (receipt?.kind !== 'reserve' && receipt?.kind !== 'unbound' || ready?.kind !== 'ready' || group.reserve === undefined || entry === undefined
          || allocationId(receipt.request) !== id || receipt.request.retainedBytes > receipt.request.peakBytes
          || !entry.isDirectory() || (entry.mode & 0o7777n) !== 0o700n || !isDeepStrictEqual(ready.directory, identity(entry))
          || ready.reserved !== group.reserve.sha256 || binding !== undefined && (receipt.kind !== 'unbound' || binding.kind !== 'binding'
            || binding.reserved !== ready.reserved || !isDeepStrictEqual(binding.directory, ready.directory))
          || ended !== undefined && (ended.kind !== 'retired' || receipt.kind === 'unbound' && binding === undefined
            || ended.reserved !== ready.reserved || !isDeepStrictEqual(ended.directory, ready.directory))
          || abandoned !== undefined && (abandoned.kind !== 'abandoned' || receipt.kind !== 'unbound'
            || binding !== undefined || ended !== undefined || abandoned.reserved !== ready.reserved
            || !isDeepStrictEqual(abandoned.directory, ready.directory))) throw new Error(unavailable);
      const location = Object.freeze({ path: join(path, id), ...ready.directory });
      const stored = tree(lock, join(lock.anchor, id), location.path, entry, 0, budget);
      const retired = ended !== undefined || abandoned !== undefined;
      // a pending binding consumes its full charge and the remaining descriptor publication block
      const pending = receipt.kind === 'unbound' && binding === undefined;
      const margin = retirementMargin + (pending ? retirementMargin : 0n);
      actual += stored;
      retained += retired ? stored : greater(stored, BigInt(receipt.request.retainedBytes)) + margin;
      peak += retired ? stored : greater(stored, BigInt(receipt.request.peakBytes)) + margin;
      const coordinates = { id, directory: location };
      // only a successful exact signed descriptor row can turn the pending layout into a bound allocation
      if (pending) entries.set(id, { allocation: Object.freeze({ ...coordinates, request: Object.freeze(receipt.request),
        ...(receipt.kind === 'unbound' && receipt.writer !== undefined ? { writer: Object.freeze(receipt.writer) } : {}) }),
        reserved: ready.reserved, retired, unbound: true });
      else {
        const request = receipt.kind === 'reserve' ? receipt.request
          : requestSchema.parse({ ...receipt.request, descriptorSha256: binding?.kind === 'binding' ? binding.descriptorSha256 : undefined });
        entries.set(id, { allocation: Object.freeze({ ...coordinates, request: Object.freeze(request) }), reserved: ready.reserved, retired });
      }
    }
    // detect root replacement or a noncooperative publication during the scan
    if (!stable(start, check(lock.fd)) || !stable(header.stamp, lstatSync(join(lock.anchor, headerName), { bigint: true }))
        || lock.marker.reentered) throw new Error(unavailable);
    return { entries, actual, retained, peak };
  }

  // report real observations and reserved exposure without unbounded numeric conversion
  function usage(value: Inventory): CodexConductorPrivatePoolUsage {
    // saturate only for display; actual capacity arithmetic remains bigint
    const bytes = (total: bigint): number => Number(total > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : total);
    return Object.freeze({ allocations: value.entries.size, retired: [...value.entries.values()].filter(entry => entry.retired).length,
      actualBytes: bytes(value.actual), retainedBytes: bytes(value.retained), peakBytes: bytes(value.peak),
      overCapacity: value.retained > BigInt(limits.retainedBytes) || value.peak > BigInt(limits.peakBytes) });
  }

  // project validated ledger evidence without treating a pending layout as attachable
  function state(entry: Entry): CodexConductorPrivateAllocationState {
    return entry.unbound === true ? Object.freeze({ allocation: entry.allocation, retired: entry.retired, unbound: true })
      : Object.freeze({ allocation: entry.allocation, retired: entry.retired });
  }

  // reserve peak and retained exposure before creating the one exact owned directory
  function reserveDirectory(lock: Lock, request: CodexConductorPrivateRequest | CodexConductorPrivatePendingRequest, unbound: boolean, exclusive = false): Result<Entry> {
    const id = allocationId(request);
    const before = inventory(lock);
    // a reused generation never recreates an allocation, even after proven retirement
    if (request.retainedBytes > request.peakBytes || before.entries.has(id)) return refusal('refused');
    // the singleton Conductor owner cannot race another live or unbound generation
    if (exclusive && [...before.entries.values()].some(entry => !entry.retired)) return refusal('refused');
    // account for metadata, directory blocks, binding and a future durable retirement receipt
    const block = publicationBlock(lock);
    const margin = (unbound ? 5n : 4n) * block;
    if (before.entries.size >= maxAllocations || before.retained + greater(margin, BigInt(request.retainedBytes)) + margin > BigInt(limits.retainedBytes)
        || before.peak + greater(margin, BigInt(request.peakBytes)) + margin > BigInt(limits.peakBytes)) return refusal('capacity');
    // repeat the current-role check before either a new receipt or directory can appear
    if (!admissible(lock)) return refusal('refused');
    const writer = unbound && unboundWriter !== undefined ? writerSchema.parse(unboundWriter()) : undefined;
    // the writer observation cannot reenter or change the owning transaction
    if (writer !== undefined && !admissible(lock)) return refusal('refused');
    const reservation = unbound ? pendingSchema.parse({ kind: 'unbound', id, request, ...(writer === undefined ? {} : { writer }) })
      : reservationSchema.parse({ kind: 'reserve', id, request });
    const reserved = publish(lock, `${id}.reserve`, reservation);
    const target = join(lock.anchor, id);
    mkdirSync(target, { mode: 0o700 });
    const fd = openSync(target, directoryFlags);
    try {
      const opened = fstatSync(fd, { bigint: true });
      // publish readiness only for the newly owned canonical directory
      if (!owned(opened) || (opened.mode & 0o7777n) !== 0o700n || mountId(fd) !== lock.mount
          || !stable(opened, lstatSync(target, { bigint: true })) || realpathSync(join(path, id)) !== join(path, id)) throw new Error(unavailable);
      fsyncSync(fd);
      fsyncSync(lock.fd);
      publish(lock, `${id}.ready`, { kind: 'ready', id, reserved: reserved.sha256, directory: identity(opened) });
    } finally { closeSync(fd); }
    const after = inventory(lock);
    const entry = after.entries.get(id);
    // never return a new usable directory if creation or capacity became uncertain
    return entry === undefined || usage(after).overCapacity || !admissible(lock) ? refusal('refused') : success(entry);
  }

  // release only this signed unbound charge, never manufacture a descriptor or native retirement
  function abandon(lock: Lock, before: Entry, verify: () => boolean): Result<CodexConductorPrivatePoolUsage> {
    // recheck the same receipt around the independent proof before appending the terminal marker
    if (before.unbound !== true || before.retired || !verify() || !admissible(lock)
        || !isDeepStrictEqual(before, inventory(lock).entries.get(before.allocation.id)) || !admissible(lock)) return refusal('refused');
    const { path: _path, ...entry } = before.allocation.directory;
    publish(lock, `${before.allocation.id}.abandoned`, { kind: 'abandoned', id: before.allocation.id, reserved: before.reserved, directory: entry });
    return success(usage(inventory(lock)));
  }

  return Object.freeze<CodexConductorPrivatePool>({
    // never infer initialization permission from a missing ledger, even if the root looks empty
    initialize: () => locked(lock => {
      let hasEntries = false;
      // only the exact unused allocation can receive a first header
      names(lock.anchor, () => { hasEntries = true; });
      // no trusted fresh proof or a single existing name makes initialization unavailable
      if (hasEntries || !positive(freshDirectory(directory)) || !admissible(lock)) return refusal('refused');
      names(lock.anchor, () => { hasEntries = true; });
      // recheck after external proof and leave preexisting evidence untouched
      if (hasEntries) return refusal('refused');
      publish(lock, headerName, pool);
      return success(usage(inventory(lock)));
    }),
    // inspection cannot initialize or repair an uncertain allocation
    inspect: () => locked(lock => success(usage(inventory(lock)))),
    // enumerate validated allocations across owner ids without exposing ledger internals
    allocations: () => locked(lock => {
      const rows = [...inventory(lock).entries.values()].sort((left, right) => left.allocation.id.localeCompare(right.allocation.id));
      // publish immutable selectors, not promises that a writer is present or absent
      return success(Object.freeze(rows.map(state)));
    }),
    // find only one exact owner generation for caller recovery
    lookup: supplied => locked(lock => {
      const selected = selectorSchema.parse(supplied);
      const entry = inventory(lock).entries.get(allocationId(selected));
      // a short path selector cannot identify another owner or generation
      if (entry !== undefined && (entry.allocation.request.ownerAgentId !== selected.ownerAgentId
          || entry.allocation.request.generation !== selected.generation)) return refusal('refused');
      return success(entry === undefined ? undefined : state(entry));
    }),
    // reserve peak and retained exposure before creating the one exact owned directory
    reserve: supplied => locked(lock => {
      const found = reserveDirectory(lock, requestSchema.parse(supplied), false);
      return !found.ok ? found : found.value.unbound === true ? refusal('refused') : success(found.value.allocation);
    }),
    reserveUnbound: (supplied, mode) => locked(lock => {
      // a foreign mode cannot silently weaken a singleton election
      if (mode !== undefined && mode !== 'exclusive-owner') return refusal('refused');
      const found = reserveDirectory(lock, pendingRequestSchema.parse(supplied), true, mode === 'exclusive-owner');
      // never mint a recoverable token from an existing or ambiguous allocation
      if (!found.ok) return found;
      if (found.value.unbound !== true) return refusal('refused');
      const binding = Object.freeze(Object.create(null)) as CodexConductorPrivateDescriptorBinding;
      bindings.set(binding, found.value.allocation);
      return success(Object.freeze({ allocation: found.value.allocation, binding }));
    }),
    bindDescriptor: (capability, supplied) => locked(lock => {
      const owned = bindings.get(capability);
      const descriptorSha256 = digest.parse(supplied);
      // serialized or restarted pending selectors cannot complete a release transaction
      if (owned === undefined) return refusal('refused');
      const before = inventory(lock).entries.get(owned.id);
      if (before?.unbound !== true || before.retired || !isDeepStrictEqual(before.allocation, owned) || !admissible(lock)) return refusal('refused');
      // after an attempted publication the slot is never eligible for another result
      bindings.delete(capability);
      const { path: _path, ...directory } = owned.directory;
      publish(lock, `${owned.id}.binding`, { kind: 'binding', id: owned.id, directory, reserved: before.reserved, descriptorSha256 });
      const after = inventory(lock);
      const bound = after.entries.get(owned.id);
      return bound === undefined || bound.unbound === true || usage(after).overCapacity || !admissible(lock)
        ? refusal('refused') : success(bound.allocation);
    }),
    // surrender only the original unused local capability
    abandonUnbound: capability => locked(lock => {
      const owned = bindings.get(capability);
      // an absent, borrowed or already bound token cannot retire any allocation
      if (owned === undefined) return refusal('refused');
      const before = inventory(lock).entries.get(owned.id);
      // after surrender this process cannot try to bind the descriptor later
      if (before?.unbound !== true || before.retired || !isDeepStrictEqual(before.allocation, owned)) return refusal('refused');
      bindings.delete(capability);
      return abandon(lock, before, () => true);
    }),
    // a later pool handle needs separate trusted evidence of the exact old writer's quiescence
    recoverUnbound: (allocation, observation) => locked(lock => {
      const before = inventory(lock).entries.get(allocation?.id);
      // plain routing selectors and normal holder retirement proofs cannot settle unbound outcomes
      if (verifyAbandonedUnbound === undefined || before?.unbound !== true || before.retired
          || !isDeepStrictEqual(before.allocation, allocation)) return refusal('refused');
      return abandon(lock, before, () => positive(verifyAbandonedUnbound(before.allocation, observation)));
    }),
    // remove only the reservation charge after exact positive independent retirement; retain all files
    retire: (allocation, observed) => locked(lock => {
      const before = inventory(lock).entries.get(allocation?.id);
      // serialized receipts are lookup selectors, not a retirement proof
      if (before === undefined || before.unbound === true || before.retired || !isDeepStrictEqual(before.allocation, allocation)
          || !positive(verifyRetired(before.allocation, observed)) || !admissible(lock)) return refusal('refused');
      const afterProof = inventory(lock).entries.get(before.allocation.id);
      // any replacement or conflicting receipt during external verification keeps the original charge
      if (afterProof === undefined || !isDeepStrictEqual(before, afterProof) || !admissible(lock)) return refusal('refused');
      const { path: _path, ...entry } = before.allocation.directory;
      publish(lock, `${before.allocation.id}.retired`, { kind: 'retired', id: before.allocation.id, reserved: before.reserved, directory: entry });
      return success(usage(inventory(lock)));
    }),
    // release only this process's pin and clear signing authority
    close: () => {
      // a closed handle never closes an unrelated subsequently reused descriptor
      if (closed) return;
      closed = true;
      key.fill(0);
      closeSync(pin);
    },
  });
}
