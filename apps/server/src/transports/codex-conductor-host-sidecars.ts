import { spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, opendirSync, readSync, realpathSync,
  renameSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { codexCommandWatchAttempt, codexCommandWatchOpened, codexCommandWatchRetirement, type CodexCommandWatchAttempt,
  type CodexCommandWatchOpened, type CodexCommandWatchRetirement } from '../watches/codex-command.js';
import type { CodexConductorAdmissionHost, CodexConductorAdmissionScope, CodexConductorAdmissionSnapshot } from './codex-conductor-admission-head.js';
import type { CodexConductorFile } from './codex-conductor-containment.js';
import type { CodexConductorHostSidecarRequest } from './codex-conductor-control-socket.js';
import type { ActiveCodexConductorHolderRecord } from './codex-conductor-holder.js';
import type { CodexConductorHostPolicy } from './codex-conductor-host-policy.js';
import { openCodexConductorHostWatches, type CodexConductorHostWatches, type CodexConductorHostWatchStage } from './codex-conductor-host-watches.js';
import type { CodexConductorPermitDirectory } from './codex-conductor-operator-permits.js';
import { codexConductorSidecarMutation, codexConductorSidecarResult, createCodexConductorSidecarActor,
  codexConductorSidecarSettlementState,
  type CodexConductorSidecarActorSource, type CodexConductorSidecarDispatch, type CodexConductorSidecarMutation,
  type CodexConductorSidecarResult, type CodexConductorSidecarSettlement } from './codex-conductor-sidecar-control.js';

const unavailable = 'Conductor host sidecar unavailable';
const maximum = 48 * 1024;
const maxEntries = 192;
const privateDir = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const hex = z.string().regex(/^[a-f0-9]{64}$/u);
const uuid = z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
const id = (max = 256) => z.string().min(1).refine(value => Buffer.byteLength(value) <= max && !/[\x00-\x1f\x7f-\x9f\p{Cs}]/u.test(value));
const binding = z.object({ ownerAgentId: id(), ownerBirth: id(), placeId: id(8192), cwd: id(4096), policyGeneration: id(),
  watchId: id(), watchBirth: uuid }).strict();
const origin = z.object({ holderGeneration: id(), stdoutOrigin: id() }).strict();
const exactAttempt = z.object({ binding, origin }).strict();
const retirement = z.object({ kind: z.literal('retired'), binding, origin: origin.optional(), receiptId: id() }).strict();
const requestSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('watch.stage'), nonce: uuid, binding,
    command: z.string().refine(value => value.trim() !== '' && Buffer.byteLength(value) <= 32 * 1024 && !/[\0\p{Cs}]/u.test(value)),
    predecessor: retirement.optional(), coldAnchor: id().optional() }).strict(),
  z.object({ op: z.literal('watch.start'), nonce: uuid, ...exactAttempt.shape }).strict(),
  z.object({ op: z.literal('watch.retire'), nonce: uuid, ...exactAttempt.shape }).strict(),
  z.object({ op: z.literal('watch.status'), nonce: uuid, binding, origin: origin.optional() }).strict(),
  z.object({ op: z.literal('watch.read'), nonce: uuid, ...exactAttempt.shape }).strict(),
]);
const receiptSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('staged'), opened: exactAttempt, preparedSha256: hex, requestSha256: hex }).strict(),
  z.object({ kind: z.literal('retired'), retirement, requestSha256: hex }).strict(),
  z.object({ kind: z.literal('refused'), op: z.enum(['watch.stage', 'watch.start']), binding, origin: origin.optional(),
    epoch: z.number().int().positive().safe(), sequence: z.number().int().positive().safe(), requestSha256: hex }).strict(),
]).refine(row => row.kind !== 'refused' || (row.op === 'watch.start') === (row.origin !== undefined));
type JournalRow = z.infer<typeof requestSchema> | z.infer<typeof receiptSchema>;
type Kind = 'request' | 'receipt';
export type CodexConductorHostSidecarRequestBody = Readonly<z.infer<typeof requestSchema>>;
export type CodexConductorHostSidecarReceipt = Readonly<z.infer<typeof receiptSchema>>;
export type CodexConductorHostSidecarStore = Readonly<{ directory: CodexConductorPermitDirectory; key: Buffer; scope: CodexConductorAdmissionScope }>;
type StorePin = Readonly<{ fd: number; before: BigIntStats; source: CodexConductorHostSidecarStore }>;
type Operation = Readonly<{ request: CodexConductorHostSidecarRequest; holder: ActiveCodexConductorHolderRecord; head: CodexConductorAdmissionHost;
  effective(state: CodexConductorAdmissionSnapshot): boolean }>;
export type CodexConductorHostSidecarHelperCall = Readonly<{
  holder: ActiveCodexConductorHolderRecord; request: CodexConductorHostSidecarRequest; snapshot: CodexConductorAdmissionSnapshot;
  source: CodexConductorSidecarActorSource;
  admitRead(): boolean;
  dispatch(enqueue: (ticket: CodexConductorSidecarDispatch) => undefined): boolean;
  /** data-only inspection of this physical holder's signed head */
  inspectHead(): CodexConductorAdmissionSnapshot | undefined;
  /** helper-only final stdio write under the original spent actor ticket and actual current lease */
  withHelperWrite(ticket: CodexConductorSidecarDispatch, kind: 'metadata' | 'inference', lineSha256: string,
    current: () => boolean, enqueue: () => undefined): boolean;
  complete(ticket: CodexConductorSidecarDispatch): Promise<CodexConductorSidecarSettlement | undefined>;
  completeNoMainEffect(ticket: CodexConductorSidecarDispatch): Promise<CodexConductorSidecarSettlement | undefined>;
}>;
export type CodexConductorHostSidecarHelper = Readonly<{
  handle(operation: CodexConductorHostSidecarHelperCall): CodexConductorSidecarResult | Promise<CodexConductorSidecarResult>;
  stop(): Promise<boolean>;
}>;
export type CodexConductorHostSidecarsOptions = CodexConductorHostSidecarStore & Readonly<{
  policy?: CodexConductorHostPolicy;
  program: CodexConductorFile;
  /** immutable physical host sources only; never reenter Head while an actor is spending */
  current(): boolean;
  helper?: CodexConductorHostSidecarHelper;
  /** immediate predecessor from this Host's sealed cold descriptor, not from a request */
  coldWatchAnchor?: string;
}>;
export type CodexConductorHostSidecars = Readonly<{
  source: CodexConductorSidecarActorSource;
  handle(operation: Operation): Promise<CodexConductorSidecarResult>;
  stop(): Promise<boolean>;
  close(): void;
}>;

const unknown = Object.freeze({ kind: 'unknown' as const });
const accepted = Object.freeze({ kind: 'accepted' as const });

// hash bounded scalar row bytes without exposing the private request behind its digest
function sha(value: string): string { return createHash('sha256').update(value).digest('hex'); }

// identify only the actual private directory unchanged by pathname alias or owner drift
function pinCurrent(pin: StorePin): boolean {
  const selected = pin.source.directory;
  const named = lstatSync(selected.path, { bigint: true });
  const opened = fstatSync(pin.fd, { bigint: true });
  return realpathSync(selected.path) === selected.path && opened.isDirectory() && named.isDirectory()
    && opened.dev === named.dev && opened.ino === named.ino && opened.dev === pin.before.dev && opened.ino === pin.before.ino
    && String(opened.dev) === selected.device && String(opened.ino) === selected.inode && Number(opened.uid) === selected.uid
    && named.uid === opened.uid && opened.mode === named.mode && (opened.mode & 0o7777n) === 0o700n;
}

// hold one exact kernel directory lock across the entire positive durability proof
function stored<T>(source: CodexConductorHostSidecarStore, mode: 'shared' | 'exclusive', perform: (pin: StorePin) => T): T | undefined {
  let fd: number | undefined;
  try {
    const { path, uid } = source.directory;
    // trusted keys remain in memory and the store never follows a caller-chosen alternative directory
    if (!Buffer.isBuffer(source.key) || source.key.length !== 32 || uid !== process.getuid?.() || !isAbsolute(path)
        || normalize(path) !== path || path === '/' || realpathSync(path) !== path) return undefined;
    fd = openSync(path, privateDir);
    const pin = { fd, source, before: fstatSync(fd, { bigint: true }) };
    const flock = spawnSync('/usr/bin/flock', [`--${mode}`, '--nonblock', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 500 });
    // a competing writer or unavailable actual kernel lock cannot authorize either publication or disclosure
    if (flock.error !== undefined || flock.signal !== null || flock.status !== 0 || !pinCurrent(pin)) return undefined;
    return perform(pin);
  } catch { return undefined; }
  finally {
    // the inherited description releases only the exact lock acquired by this transaction
    if (fd !== undefined) closeSync(fd);
  }
}

// authenticate each actor row under the exact role, private location and purpose
function mac(pin: StorePin, kind: Kind, row: JournalRow): string {
  const { directory: d, scope: s, key } = pin.source;
  return createHmac('sha256', key).update(`rac-conductor/private-host-sidecar/${kind}/v1\0`)
    .update(JSON.stringify([[d.path, d.device, d.inode, d.uid], [s.instanceId, s.ownerAgentId, s.placeId, s.projectId, s.holderId, s.generation,
      s.descriptorSha256, s.evidenceSha256, s.policySha256, s.accountDigest, s.catalogSha256, s.selectionSha256,
      s.selection.method, s.selection.method === 'thread/resume' ? s.selection.threadId : null], row])).digest('hex');
}

// anchor only fixed hash-named evidence under the pinned private descriptor
function evidencePath(pin: StorePin, kind: Kind, digest: string): string {
  return `/proc/self/fd/${pin.fd}/${kind}-${hex.parse(digest)}.json`;
}

// preserve mutation evidence across reads and fsync barriers
function stamp(value: BigIntStats): string {
  return [value.dev, value.ino, value.uid, value.mode, value.nlink, value.size, value.mtimeNs, value.ctimeNs].join(':');
}

// parse only actual bounded private bytes under the caller's existing directory lock
function readRow<T extends JournalRow>(pin: StorePin, kind: Kind, digest: string, schema: z.ZodType<T>): T | undefined {
  const name = evidencePath(pin, kind, digest);
  let fd: number | undefined;
  try { fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    // proven absence differs from corrupt or foreign state and is never positive authority
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    const previous = stamp(opened);
    // no alternate or world-readable inode can hold a trusted request body
    if (!opened.isFile() || opened.nlink !== 1n || opened.uid !== pin.before.uid || (opened.mode & 0o7777n) !== 0o600n
        || opened.size < 2n || opened.size > BigInt(maximum) || stamp(lstatSync(name, { bigint: true })) !== previous) throw new Error(unavailable);
    const bytes = Buffer.alloc(Number(opened.size) + 1);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    const document = z.object({ row: schema, mac: hex }).strict().parse(JSON.parse(bytes.subarray(0, count).toString('utf8')));
    // exact canonical bytes are required independently of the row's authentication and wire hash
    if (document.row === undefined || count !== Number(opened.size) || !bytes.subarray(0, count).equals(Buffer.from(`${JSON.stringify(document)}\n`))
        || sha(JSON.stringify(document.row)) !== digest
        || !timingSafeEqual(Buffer.from(document.mac, 'hex'), Buffer.from(mac(pin, kind, document.row), 'hex'))) throw new Error(unavailable);
    fsyncSync(fd);
    fsyncSync(pin.fd);
    // neither a renamed pathname nor a plausible prior inode survives the final durability recheck
    if (stamp(fstatSync(fd, { bigint: true })) !== previous || stamp(lstatSync(name, { bigint: true })) !== previous || !pinCurrent(pin)) throw new Error(unavailable);
    return document.row;
  } finally { closeSync(fd); }
}

// publish one exact immutable actor row without replacement or cleanup of unrelated history
function publish<T extends JournalRow>(source: CodexConductorHostSidecarStore, kind: Kind, supplied: T, schema: z.ZodType<T>): string | undefined {
  return stored(source, 'exclusive', pin => {
    const row = schema.parse(supplied);
    const digest = sha(JSON.stringify(row));
    const prior = readRow(pin, kind, digest, schema);
    // a retry crosses the same exact positive durability barrier before returning the diagnostic
    if (prior !== undefined) return isDeepStrictEqual(row, prior) ? digest : undefined;
    const entries = opendirSync(`/proc/self/fd/${pin.fd}`, { bufferSize: 4 });
    let count = 0;
    try {
      // no writer may accumulate an unbounded private request history
      while (entries.readSync() !== null) {
        if (++count >= maxEntries) return undefined;
      }
    } finally { entries.closeSync(); }
    const bytes = Buffer.from(`${JSON.stringify({ row, mac: mac(pin, kind, row) })}\n`);
    // a document unreadable by the bounded source parser cannot be published
    if (bytes.length > maximum) return undefined;
    const name = evidencePath(pin, kind, digest);
    const temporary = `${name}.${randomBytes(12).toString('hex')}.tmp`;
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const original = fstatSync(fd, { bigint: true });
    let published = false;
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
      // an unexpected predecessor or replaced stage is retained as uncertainty
      if (!pinCurrent(pin) || readRow(pin, kind, digest, schema) !== undefined
          || stamp(lstatSync(temporary, { bigint: true })) !== stamp(fstatSync(fd, { bigint: true }))) return undefined;
      renameSync(temporary, name);
      published = true;
      return isDeepStrictEqual(readRow(pin, kind, digest, schema), row) && lstatSync(name, { bigint: true }).ino === original.ino ? digest : undefined;
    } finally {
      closeSync(fd);
      // discard only an exact unfinished stage that is still independently ours
      if (!published) {
        try {
          const named = lstatSync(temporary, { bigint: true });
          if (named.dev === original.dev && named.ino === original.ino && named.nlink === 1n) unlinkSync(temporary);
        } catch { /* preserve unknown evidence */ }
      }
    }
  });
}

// admit only this same Main Place; cross-place selectors require separate actual target policy and disk evidence
function owned(scope: CodexConductorAdmissionScope, candidate: CodexCommandWatchAttempt, cwd?: string): boolean {
  return candidate.binding.ownerAgentId === scope.ownerAgentId && candidate.binding.ownerBirth === scope.generation
    && candidate.binding.placeId === scope.placeId && candidate.binding.policyGeneration === scope.policySha256
    && (cwd === undefined || candidate.binding.cwd === cwd);
}

/** persist a private request from the trusted RAC caller without issuing any wall-clock or native effect grant */
export function publishCodexConductorHostSidecarRequest(options: CodexConductorHostSidecarStore &
  Readonly<{ request: CodexConductorHostSidecarRequestBody }>): string | undefined {
  const row = requestSchema.safeParse(options.request);
  // wire ids and policy sources must not substitute for the exact typed owner scope
  if (!row.success || !owned(options.scope, row.data)) return undefined;
  return publish(options, 'request', row.data, requestSchema);
}

/** read an authenticated host artifact as diagnostic data, never as a shutdown or action authorization */
export function readCodexConductorHostSidecarReceipt(options: CodexConductorHostSidecarStore &
  Readonly<{ receiptSha256: string }>): CodexConductorHostSidecarReceipt | undefined {
  return stored(options, 'shared', pin => {
    const row = readRow(pin, 'receipt', options.receiptSha256, receiptSchema);
    // an authenticated filename alone cannot move a receipt to another role
    return row !== undefined && owned(options.scope, row.kind === 'staged' ? row.opened : row.kind === 'retired' ? row.retirement : row)
      ? row : undefined;
  });
}

type StagedWatch = Readonly<{ stage: CodexConductorHostWatchStage; receiptSha256: string; preparedSha256: string; commandSha256: string }>;
type RetiredWatch = Readonly<{ receipt: CodexCommandWatchRetirement; receiptSha256: string }>;
type NoStageWatch = Readonly<{ binding: CodexCommandWatchAttempt['binding']; receiptSha256: string; predecessor?: CodexCommandWatchRetirement;
  coldAnchor?: string; commandSha256: string }>;

// resolve a single exact known attempt from the signed private body behind the wire hash
function requestFor(source: CodexConductorHostSidecarStore, request: CodexConductorHostSidecarRequest, cwd: string): CodexConductorHostSidecarRequestBody | undefined {
  return stored(source, 'shared', pin => {
    const selected = readRow(pin, 'request', request.frame.requestSha256, requestSchema);
    // the retained birth is never borrowed for another operation, generation or working directory
    return selected !== undefined && selected.op === request.frame.op && selected.binding.watchBirth === request.frame.operationId
      && owned(source.scope, selected, cwd) && codexCommandWatchAttempt({ binding: selected.binding,
        ...('origin' in selected ? { origin: selected.origin } : {}) }) !== undefined ? selected : undefined;
  });
}

// normalize only the bounded fixed stdout wire page
function wirePage(request: CodexConductorHostSidecarRequest, page: ReturnType<CodexConductorHostWatches['read']>): CodexConductorSidecarResult {
  if (page === undefined || request.frame.op !== 'watch.read') return unknown;
  const lines = [...page.lines];
  // cap the whole encoded page rather than widening the socket's byte budget
  while (lines.length > 0 && Buffer.byteLength(JSON.stringify({ kind: 'page', ...page, lines })) > 64 * 1024) lines.pop();
  // a single undisclosable line cannot return successful non-progress forever
  if (lines.length === 0 && page.lines.length > 0) return unknown;
  return codexConductorSidecarResult(request.frame, { kind: 'page', ...page, lines, next: (page.gap ? page.first : page.from) + lines.length }) ?? unknown;
}

// compose one physical host-side actor source with the concrete head and watch lifecycle
export function openCodexConductorHostSidecars(options: CodexConductorHostSidecarsOptions): CodexConductorHostSidecars | undefined {
  const key = Buffer.isBuffer(options.key) ? Buffer.from(options.key) : Buffer.alloc(0);
  const source = Object.freeze({ directory: Object.freeze({ ...options.directory }), scope: options.scope, key });
  const actor = createCodexConductorSidecarActor();
  const stages = new Map<string, StagedWatch>();
  const retires = new Map<string, RetiredWatch>();
  const noStages = new Map<string, NoStageWatch>();
  const pending = new Set<Promise<unknown>>();
  const preparing = new Set<Promise<unknown>>();
  let registry: CodexConductorHostWatches | undefined;
  let registryPolicy: NonNullable<ReturnType<CodexConductorHostPolicy['watchPolicy']>> | undefined;
  let initialized = false;
  let closing = false;
  let closed = false;
  let terminal: Promise<boolean> | undefined;

  // durable watch processing survives controller loss but not host source withdrawal
  const physical = (): boolean => {
    try { return !closed && options.current() === true; } catch { return false; }
  };
  // a source cannot be registered against foreign or unavailable private storage
  if (!physical() || stored(source, 'shared', () => true) !== true) {
    key.fill(0);
    return undefined;
  }

  // allocate only the authorized actor's fresh private subtree after the exact stage grant is spent
  const startRegistry = (): CodexConductorHostWatches | undefined => {
    if (registry !== undefined) return registry;
    // no process-local map may adopt partially prepared or retained foreign storage
    if (initialized || closing || options.policy === undefined) return undefined;
    initialized = true;
    return stored(source, 'exclusive', pin => {
      const watch = join(source.directory.path, 'watch');
      const anchor = `/proc/self/fd/${pin.fd}/watch`;
      mkdirSync(anchor, { mode: 0o700 });
      // these recompile sentinels and the real per-attempt windows share one protected watch-only mask
      for (const name of ['compiler-home', 'compiler-temp', 'windows']) mkdirSync(join(anchor, name), { mode: 0o700 });
      const stage = openSync(anchor, privateDir);
      try { fsyncSync(stage); } finally { closeSync(stage); }
      fsyncSync(pin.fd);
      const policy = options.policy?.watchPolicy({ privateRoot: watch, roleHomeSource: join(watch, 'compiler-home'), tempDirectorySource: join(watch, 'compiler-temp') });
      // a copied main profile or absent actual recompile cannot stage even a paused watch actor
      if (policy === undefined || options.policy?.launch.source === undefined || !physical() || !pinCurrent(pin)) return undefined;
      const path = join(watch, 'windows');
      const observed = lstatSync(path, { bigint: true });
      registry = openCodexConductorHostWatches({
        directory: { path, uid: Number(observed.uid), device: String(observed.dev), inode: String(observed.ino) }, key,
        owner: { ownerAgentId: source.scope.ownerAgentId, ownerBirth: source.scope.generation, placeId: source.scope.placeId,
          cwd: options.policy.launch.native.cwd, policyGeneration: source.scope.policySha256 },
        policy, program: options.program, featureInventory: options.policy.launch.source.featureInventory,
        // native output observation and cleanup own only the physical holder/source lifetime
        current: physical,
      });
      // retain the actual compiled brand only alongside its new physical actor owner
      if (registry !== undefined) registryPolicy = policy;
      return registry;
    });
  };

  // register a bounded actor operation until its actual settlement or withdrawal
  const track = async <T>(task: Promise<T>, staging = false): Promise<T> => {
    pending.add(task);
    // explicit host shutdown must give an in-flight paused preparation an exact owner to retire
    if (staging) preparing.add(task);
    try { return await task; }
    finally { pending.delete(task); preparing.delete(task); }
  };

  // only the actor's actual dispatch ticket can settle the independently spent head grant
  const complete = async (operation: Operation, ticket: CodexConductorSidecarDispatch,
    kind: 'complete' | 'no-main-effect' = 'complete'): Promise<CodexConductorSidecarSettlement | undefined> => {
    const proof = kind === 'complete' ? actor.complete(ticket) : actor.completeNoMainEffect(ticket);
    // no alternate settlement kind or newly minted proof may repair a missing original
    if (proof === undefined) return undefined;
    // retry only transient kernel contention on the exact still-unused in-memory proof
    for (let attempt = 0; attempt < 6; attempt++) {
      const outcome = operation.head.settleSidecarOutcome(operation.holder, proof);
      // release the opaque proof only after actual durable head settlement
      if (outcome === 'settled') return proof;
      // a possibly consumed proof can never be replayed
      if (outcome !== 'busy' || codexConductorSidecarSettlementState(actor.source, proof) !== 'available' || attempt === 5) return undefined;
      await delay(20);
    }
    return undefined;
  };

  // capture the current signed head and independently enforce the real connected actor scope
  const handle = async (operation: Operation): Promise<CodexConductorSidecarResult> => {
    const { request, holder, head } = operation;
    const { frame } = request;
    try {
      // the peer proof and scoped physical owner must already be current before any journal disclosure
      if (closing || !physical() || !request.current()) return unknown;
      const inspected = head.inspect();
      if (!inspected.ok || inspected.head.phase !== 'effects-released' || inspected.head.controller !== 'active'
          || !isDeepStrictEqual(inspected.head.scope, source.scope)) return unknown;
      const snapshot = inspected.head;
      // preserve exact one-use opaque socket and Head evidence through the actor transaction
      const admitRead = (): boolean => !closing && physical() && request.current() && head.admitSidecarRead(holder, request.peer, request.proof, frame);
      // a metadata selector never receives a mutation ticket, even through a helper seam
      const dispatch = (action: (ticket: CodexConductorSidecarDispatch) => undefined): boolean => {
        if (closing || !physical() || !request.current() || !codexConductorSidecarMutation(frame)) return false;
        const needsEffect = frame.op !== 'watch.retire';
        // require current M0 source evidence for staging and command release, not for exact no-new-effect retirement
        if (needsEffect && !operation.effective(snapshot)) return false;
        return head.withSidecarWrite(holder, request.peer, request.proof, frame, ticket => {
          // recheck underlying role policy inside the effect transaction without calling Head again
          if (!physical() || needsEffect && !operation.effective(snapshot)) throw new Error(unavailable);
          const result = action(ticket);
          if (!physical() || needsEffect && !operation.effective(snapshot)) throw new Error(unavailable);
          return result;
        });
      };

      // the helper lane owns its own typed journal and actual host operation, never a Watch fallback
      if (frame.op === 'compact-helper.begin' || frame.op === 'compact-helper.status') {
        if (options.helper === undefined) return unknown;
        const reply = await options.helper.handle(Object.freeze({ holder, request, snapshot, source: actor.source, admitRead, dispatch,
          inspectHead() {
            // data-only polling is not a sidecar or Main write grant
            const seen = physical() ? head.inspect() : undefined;
            return seen?.ok && isDeepStrictEqual(seen.head.scope, source.scope) ? seen.head : undefined;
          },
          withHelperWrite(ticket, kind, lineSha256, current, enqueue) {
            // the original begin receipt may already have completed its socket exchange
            return !closing && physical() && head.withHelperWrite(holder, ticket, kind, lineSha256,
              state => !closing && physical() && current() === true && (kind === 'metadata' || operation.effective(state)), enqueue);
          },
          complete: ticket => complete(operation, ticket), completeNoMainEffect: ticket => complete(operation, ticket, 'no-main-effect') }));
        return physical() && request.current() ? codexConductorSidecarResult(frame, reply) ?? unknown : unknown;
      }

      const cwd = options.policy?.launch.native.cwd;
      const loaded = cwd === undefined ? undefined : requestFor(source, request, cwd);
      // operations without an authenticated same-main-place private body cannot run any actor
      if (loaded === undefined) return unknown;
      const id = loaded.binding.watchBirth;
      const stage = stages.get(id);
      const retired = retires.get(id);
      const noStage = noStages.get(id);

      // only a current compiled host actor can attest no enqueue for the exact watch attempt
      const watchCurrent = () => !closing && physical() && options.policy?.current() === true;
      // retain authenticated same-host proof across controller loss but never infer from an absent attempt
      const finishRefusal = async (spent: boolean, ticket: CodexConductorSidecarDispatch | undefined, stillUnstarted: () => boolean,
        predecessor?: CodexCommandWatchRetirement, coldAnchor?: string): Promise<CodexConductorSidecarResult> => {
        const epoch = snapshot.lease?.epoch;
        // refusal is scoped to a genuinely spent current watch grant
        if (!spent || ticket === undefined || !watchCurrent() || !stillUnstarted() || epoch === undefined
            || (loaded.op !== 'watch.stage' && loaded.op !== 'watch.start')) return unknown;
        return await track((async () => {
          const settled = await complete(operation, ticket, 'no-main-effect');
          // a visible or uncertain head replacement cannot produce a positive refusal artifact
          if (settled === undefined || !watchCurrent() || !stillUnstarted()) return unknown;
          const receiptSha256 = publish(source, 'receipt', {
            kind: 'refused', op: loaded.op, binding: loaded.binding, epoch, sequence: frame.sequence,
            requestSha256: frame.requestSha256, ...(loaded.op === 'watch.start' ? { origin: loaded.origin } : {}),
          }, receiptSchema);
          // uncertain artifact publication is never translated into retirement metadata
          if (receiptSha256 === undefined || !watchCurrent() || !stillUnstarted()) return unknown;
          // only a stage that never acquired containment is terminal without a native origin
          if (loaded.op === 'watch.stage') noStages.set(id, Object.freeze({ binding: loaded.binding, receiptSha256, predecessor,
            coldAnchor, commandSha256: sha(loaded.command) }));
          return request.current() ? { kind: 'refused', receiptSha256 } as const : unknown;
        })());
      };

      // disclose originless terminal status only from the exact retained and independently flushed no-stage artifact
      if (loaded.op === 'watch.status' && noStage !== undefined) {
        // a request naming an origin cannot use an originless terminal proof
        if (loaded.origin !== undefined || !isDeepStrictEqual(noStage.binding, loaded.binding) || !admitRead()) return unknown;
        const proof = readCodexConductorHostSidecarReceipt({ ...source, receiptSha256: noStage.receiptSha256 });
        return proof?.kind === 'refused' && proof.op === 'watch.stage' && isDeepStrictEqual(proof.binding, loaded.binding)
          && request.current() && physical() ? { kind: 'retired', receiptSha256: noStage.receiptSha256 } : unknown;
      }

      // only the exact typed stage mutation may start preparing a paused app-server namespace
      if (loaded.op === 'watch.stage') {
        // keep private stage bodies restricted to the corresponding exact wire op
        if (frame.op !== 'watch.stage') return unknown;
        // a positive refusal has retired this birth even though no containment ever started
        if (stage !== undefined || retired !== undefined || noStage !== undefined || !watchCurrent()) return unknown;
        let predecessor = loaded.predecessor;
        let coldAnchor = loaded.coldAnchor;
        // translate a positively refused stage to the last actual native predecessor rather than inventing an origin
        if (predecessor !== undefined && predecessor.origin === undefined) {
          const old = noStages.get(predecessor.binding.watchBirth);
          const proof = old === undefined ? undefined : readCodexConductorHostSidecarReceipt({ ...source, receiptSha256: old.receiptSha256 });
          // require the exact private refusal behind the same-host predecessor selector
          if (old === undefined || predecessor.receiptId !== old.receiptSha256 || predecessor.binding.watchId !== loaded.binding.watchId
              || !isDeepStrictEqual(old.binding, predecessor.binding) || proof?.kind !== 'refused' || proof.op !== 'watch.stage'
              || !isDeepStrictEqual(proof.binding, old.binding) || coldAnchor !== undefined
              || old.coldAnchor !== undefined && old.commandSha256 !== sha(loaded.command)) return unknown;
          predecessor = old.predecessor;
          coldAnchor = old.coldAnchor;
        }
        // this current-generation signed request attests old data, not a reusable old effect or controller grant
        if (coldAnchor !== undefined && (coldAnchor !== options.coldWatchAnchor || predecessor?.origin === undefined
            || predecessor.binding.ownerBirth === source.scope.generation)) return unknown;
        let ticket: CodexConductorSidecarDispatch | undefined;
        let task: Promise<CodexConductorHostWatchStage | undefined> | undefined;
        let declined = false;
        const stillUnstarted = () => !stages.has(id) && !retires.has(id) && !noStages.has(id);
        const released = head.withSidecarWrite(holder, request.peer, request.proof, frame, issued => {
          // recheck the physical controller before spending into any actor work
          if (!watchCurrent() || !request.current() || !stillUnstarted()) throw new Error(unavailable);
          ticket = issued;
          // check the effective generation inside the spend and deliberately do not invoke the registry on refusal
          if (!operation.effective(snapshot)) {
            declined = true;
            return undefined;
          }
          const actor = startRegistry();
          const policy = registryPolicy;
          // a missing actual branded registry cannot simulate an accepted stage
          if (actor === undefined || policy === undefined) throw new Error(unavailable);
          task = actor.stage({ binding: loaded.binding, command: loaded.command, policy,
            ...(predecessor === undefined ? {} : { predecessor }) }, coldAnchor === undefined ? undefined : predecessor);
          // after registry invocation an uncertain release is no longer a refusal
          if (!watchCurrent() || !operation.effective(snapshot)) throw new Error(unavailable);
          return undefined;
        });
        // a spent denial never touched the registry or its native process
        if (declined) return await finishRefusal(released, ticket, stillUnstarted, predecessor, coldAnchor);
        // preserve possible physical preparation if an already-spent transaction becomes uncertain
        if (task === undefined || ticket === undefined) return unknown;
        return await track((async () => {
          const paused = await task;
          if (!released || paused === undefined || !physical() || !isDeepStrictEqual(paused.opened.binding, loaded.binding)) return unknown;
          const preparedSha256 = sha(JSON.stringify(paused.prepared));
          const receiptSha256 = publish(source, 'receipt', { kind: 'staged', opened: paused.opened, preparedSha256,
            requestSha256: frame.requestSha256 }, receiptSchema);
          if (receiptSha256 === undefined) return unknown;
          stages.set(id, Object.freeze({ stage: paused, receiptSha256, preparedSha256, commandSha256: sha(loaded.command) }));
          return (await complete(operation, ticket)) !== undefined && request.current() ? accepted : unknown;
        })(), true);
      }

      // a status read may discover the actual stage origin after a lost acknowledgement; all other ops require the exact origin
      if (stage === undefined || registry === undefined || !isDeepStrictEqual(stage.stage.opened.binding, loaded.binding)
          || loaded.origin !== undefined && !isDeepStrictEqual(stage.stage.opened.origin, loaded.origin)) return unknown;
      const opened = codexCommandWatchOpened(stage.stage.opened, { binding: loaded.binding, ...(loaded.origin === undefined ? {} : { origin: loaded.origin }) });
      if (opened === undefined) return unknown;

      if (loaded.op === 'watch.status') {
        if (!admitRead()) return unknown;
        const status = registry.status(opened);
        const artifact = readCodexConductorHostSidecarReceipt({ ...source, receiptSha256: retired?.receiptSha256 ?? stage.receiptSha256 });
        if (status.kind === 'unknown' || artifact === undefined || !request.current() || !physical()) return unknown;
        if (status.kind === 'exited') return status.status >= 0 && status.status <= 255
          ? { kind: 'exited', origin: opened.origin, exitStatus: status.status } : unknown;
        if (status.kind === 'retired') return retired !== undefined && artifact.kind === 'retired' && isDeepStrictEqual(status, artifact.retirement)
          ? { kind: 'retired', origin: opened.origin, receiptSha256: retired.receiptSha256 } : unknown;
        // an enqueue is not proof the shell actually began or completed
        return artifact.kind === 'staged' ? { kind: status.kind, origin: opened.origin,
          ...(status.kind === 'staged' ? { receiptSha256: stage.receiptSha256 } : {}) } : unknown;
      }
      if (loaded.op === 'watch.read') {
        if (!admitRead() || frame.op !== 'watch.read') return unknown;
        const page = registry.read(opened, frame.read.from, frame.read.limit);
        return request.current() && physical() ? wirePage(request, page) : unknown;
      }

      if (!codexConductorSidecarMutation(frame) || retired !== undefined) return unknown;
      // start requires the exact original durable paused-origin artifact and an already recorded parent grant selector
      if (loaded.op === 'watch.start') {
        // keep private start bodies restricted to the corresponding exact wire op
        if (frame.op !== 'watch.start') return unknown;
        const artifact = readCodexConductorHostSidecarReceipt({ ...source, receiptSha256: stage.receiptSha256 });
        if (artifact?.kind !== 'staged' || artifact.preparedSha256 !== stage.preparedSha256 || !isDeepStrictEqual(artifact.opened, opened)
            || !snapshot.sidecarGrants.some(grant => grant.op === frame.op
              && grant.operationId === id && grant.sequence === frame.sequence && grant.status === 'dispatch-unknown')
            || registry.status(opened).kind !== 'staged') return unknown;
        // a refused start leaves the exact existing paused origin available for a fresh grant
        if (!operation.effective(snapshot)) {
          let ticket: CodexConductorSidecarDispatch | undefined;
          const stillUnstarted = () => registry?.status(opened).kind === 'staged';
          const spent = head.withSidecarWrite(holder, request.peer, request.proof, frame, issued => {
            // spend the exact opaque ticket without calling the registry or native writer
            if (!watchCurrent() || !request.current() || !stillUnstarted()) throw new Error(unavailable);
            ticket = issued;
            return undefined;
          });
          return await finishRefusal(spent, ticket, stillUnstarted);
        }
        let ticket: CodexConductorSidecarDispatch | undefined;
        const result = await track(registry.start(stage.stage.capability, (exact, enqueue) => {
          if (!isDeepStrictEqual(exact.opened, opened) || sha(JSON.stringify(exact.prepared)) !== stage.preparedSha256
              || exact.commandSha256 !== stage.commandSha256) return false;
          return dispatch(issued => { ticket = issued; return enqueue(); });
        }));
        return result === 'enqueued' && ticket !== undefined && (await complete(operation, ticket)) !== undefined && request.current() ? accepted : unknown;
      }
      // exact retirement does not require model authority to remain enabled for another turn
      if (loaded.op === 'watch.retire') {
        let ticket: CodexConductorSidecarDispatch | undefined;
        let task: Promise<CodexCommandWatchRetirement | undefined> | undefined;
        const selected = registry;
        const released = dispatch(issued => { ticket = issued; task = selected.retire(opened); return undefined; });
        if (task === undefined || ticket === undefined) return unknown;
        return await track((async () => {
          const receipt = codexCommandWatchRetirement(await task, opened);
          if (!released || receipt === undefined || !physical()) return unknown;
          const receiptSha256 = publish(source, 'receipt', { kind: 'retired', retirement: receipt, requestSha256: frame.requestSha256 }, receiptSchema);
          if (receiptSha256 === undefined) return unknown;
          retires.set(id, Object.freeze({ receipt, receiptSha256 }));
          return (await complete(operation, ticket)) !== undefined && request.current() ? accepted : unknown;
        })());
      }
      return unknown;
    } catch { return unknown; }
  };

  return Object.freeze({ source: actor.source, handle,
    // wait for physical retirement before allowing the owning runtime to close its verifier and report terminal
    stop() {
      closing = true;
      // receiver and holder terminal paths await the same actor retirement work
      return terminal ??= (async () => {
        await Promise.allSettled([...preparing]);
        const outcomes = await Promise.allSettled([registry?.stop() ?? true, options.helper?.stop() ?? true]);
        await Promise.allSettled([...pending]);
        // unavailable actor-terminal evidence must not be normalized to an empty holder
        return outcomes.every(value => value.status === 'fulfilled' && value.value === true);
      })();
    },
    // erase this in-memory journal key only when the owning runtime has ended
    close() { closed = true; key.fill(0); },
  });
}
