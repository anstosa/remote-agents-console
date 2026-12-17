import { spawnSync } from 'node:child_process';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, opendirSync, readSync, realpathSync,
  unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { codexConductorFeatureInventory, codexConductorLaunchPolicyDigest, isCompiledCodexConductorLaunch } from '../adapters/codex-conductor-launch.js';
import type { CodexConductorAdmissionSnapshot } from './codex-conductor-admission-head.js';
import { codexCompactionAbandonedTransition, parseCodexConductorCompactionDocument,
  type CodexCompactionAbandonment, type CodexCompactionDocument } from './codex-conductor-compaction.js';
import type { CodexConductorPrepared } from './codex-conductor-containment.js';
import { codexConductorCachedReadback } from './codex-conductor-context.js';
import { codexFocusedHandoffInputBudget, parseCodexHistoricalCheckpoint, prepareCodexFocusedHandoff } from './codex-conductor-handoff.js';
import { isCodexConductorHelperRetirement, runCodexConductorHelper,
  type CodexConductorHelperResult, type CodexConductorHelperRetirement } from './codex-conductor-helper.js';
import { codexConductorHistoricalSource, collectCodexConductorHistoryTail, type CodexConductorHistoryTail } from './codex-conductor-history.js';
import { readCodexConductorOperatorAuthored } from './codex-conductor-prompt-provenance.js';
import type { ActiveCodexConductorHolderRecord } from './codex-conductor-holder.js';
import type { CodexConductorSidecarMainHold, CodexConductorSidecarMainSnapshot } from './codex-conductor-holder-control.js';
import type { CodexConductorHostBootstrapBinding } from './codex-conductor-host-bootstrap.js';
import type { CodexConductorHostPolicy } from './codex-conductor-host-policy.js';
import type { CodexConductorHostSidecarHelper, CodexConductorHostSidecarHelperCall, CodexConductorHostSidecarStore } from './codex-conductor-host-sidecars.js';
import type { CodexConductorPermitDirectory } from './codex-conductor-operator-permits.js';
import { codexConductorCachedHandoffMetadata, verifyCodexConductorCachedReadback, type CodexConductorReadbackSelection } from './codex-conductor-readback.js';
import { codexConductorRuntimeScope, readCodexConductorRuntimeActivation, readCodexConductorRuntimeCredentialGeneration,
  verifyCodexConductorRuntimeNativeSnapshot } from './codex-conductor-runtime-receipts.js';
import type { CodexConductorSidecarDispatch, CodexConductorSidecarResult } from './codex-conductor-sidecar-control.js';

const unavailable = 'Conductor host helper unavailable';
const dirFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const opId = z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/u);
const counter = z.number().int().safe().nonnegative();
const holderSchema = z.object({ holderId: id, generation: id, controllerEpoch: counter.positive() }).strict();
const frontierSchema = z.object({ revision: counter, cursor: counter, historyDigest: digest, lastTurnId: id.nullable() }).strict();
const requestSchema = z.object({ operationId: opId, threadId: id, epoch: counter.positive(), from: counter, cut: counter,
  operatorFocus: z.string().refine(value => Buffer.byteLength(value) <= 8192 && !/[\x00\p{Cs}]/u.test(value)).nullable() }).strict();
const attemptSchema = z.object({ operationId: opId, requestSha256: digest, historyDigest: digest, inputDigest: digest }).strict();
const common = { operationId: opId, requestSha256: digest, threadId: id, holder: holderSchema, before: frontierSchema,
  helperRetiredSha256: digest };
const resultSchema = z.object({ kind: z.literal('ready'), ...common, inputSha256: digest, historicalSha256: digest,
  historicalJson: z.string().max(16 * 1024), model: id, effort: id, accountDigest: digest, credentialGenerationSha256: digest }).strict();
const noEffectSchema = z.object({ kind: z.literal('no-main-effect'), ...common, requestDigest: z.null(), neverReleased: z.literal(true),
  recovery: z.object({ baselineSha256: digest, heldSha256: digest, inactiveSha256: digest }).strict().optional() }).strict();
const releaseSchema = z.object({ operationId: opId, requestSha256: digest, receiptSha256: digest }).strict();
const receiptSchema = z.discriminatedUnion('kind', [resultSchema, noEffectSchema]);
type Request = z.infer<typeof requestSchema>;
type Receipt = z.infer<typeof receiptSchema>;
type Kind = 'request' | 'attempt' | 'result' | 'no-effect' | 'released';
type Dir = Readonly<{ fd: number; anchor: string; source: CodexConductorPermitDirectory }>;
type ActiveJournal = NonNullable<CodexCompactionDocument['active']>;
type HelperOwner = Readonly<{ holder: ActiveCodexConductorHolderRecord; snapshot: CodexConductorAdmissionSnapshot }>;
type Entry = {
  owner: HelperOwner; body: Request; requestSha256: string; initial: ActiveJournal; abort: AbortController; baselineSha256: string | null;
  task?: Promise<void>; hold?: CodexConductorSidecarMainHold; prepared?: CodexConductorPrepared; ticket?: CodexConductorSidecarDispatch;
  retired?: CodexConductorHelperRetirement; resultSha?: string; finalAccountGeneration?: string;
  phase: 'staging' | 'running' | 'ready' | 'arming' | 'armed' | 'finished' | 'failed';
};
export type CodexConductorHostHelperRequest = Readonly<Request>;
export type CodexConductorHostHelperReceipt = Readonly<Receipt>;
export type CodexConductorHostHelperOptions = Readonly<{
  store: CodexConductorHostSidecarStore;
  owner: CodexConductorPermitDirectory;
  compaction: CodexConductorPermitDirectory;
  binding: CodexConductorHostBootstrapBinding;
  policy: CodexConductorHostPolicy;
  /** only the independently qualified selected environment may validate the cached native response */
  expectedMain: Omit<CodexConductorReadbackSelection, 'threadId'>;
  /** exact current physical owner and host source pins, not a controller or model decision */
  current(): boolean;
}>;
const unknown = Object.freeze({ kind: 'unknown' as const });
const accepted = Object.freeze({ kind: 'accepted' as const });
const maxArtifact = 64 * 1024;
const maxFiles = 160;

// keep exact canonical artifact digests separate from policy or content authenticity
function sha(value: string): string { return createHash('sha256').update(value).digest('hex'); }

// refuse malformed paths or any change in the actual retained private directory
function currentDirectory(dir: Dir): boolean {
  const { path, uid, device, inode } = dir.source;
  const opened = fstatSync(dir.fd, { bigint: true });
  const named = lstatSync(path, { bigint: true });
  return realpathSync(path) === path && opened.isDirectory() && named.isDirectory() && Number(opened.uid) === uid
    && Number(named.uid) === uid && String(opened.dev) === device && String(opened.ino) === inode
    && opened.dev === named.dev && opened.ino === named.ino && (opened.mode & 0o7777n) === 0o700n && named.mode === opened.mode;
}

// keep every helper artifact relative to the exact same opened directory
function pin<T>(source: CodexConductorPermitDirectory, use: (dir: Dir) => T): T | undefined {
  let fd: number | undefined;
  try {
    // path strings and a claimed uid alone do not open an owning journal
    if (source.uid !== process.getuid?.() || !isAbsolute(source.path) || normalize(source.path) !== source.path || source.path === '/') return undefined;
    fd = openSync(source.path, dirFlags);
    const dir = { fd, anchor: `/proc/self/fd/${fd}`, source };
    return currentDirectory(dir) ? use(dir) : undefined;
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
}

// bind the real held lock before publishing any helper artifact
function lock(fd: number, mode: 'shared' | 'exclusive'): boolean {
  const result = spawnSync('/usr/bin/flock', [`--${mode}`, '--nonblock', '3'], { timeout: 1000, stdio: ['ignore', 'ignore', 'ignore', fd] });
  return result.status === 0 && result.error === undefined && result.signal === null;
}

// compare opened and still-named file generation without accepting aliases
function stamp(st: BigIntStats): string { return [st.dev, st.ino, st.uid, st.mode, st.nlink, st.size, st.mtimeNs, st.ctimeNs].join(':'); }

// load one bounded private exact inode; absence never becomes authenticated evidence
function file<T>(dir: Dir, path: string, limit: number, use: (bytes: Buffer, stat: BigIntStats) => T): T {
  const fd = openSync(path, flags);
  try {
    const before = fstatSync(fd, { bigint: true });
    // copied or editable public metadata cannot stand in for a private receipt or journal
    if (!before.isFile() || before.nlink !== 1n || Number(before.uid) !== dir.source.uid || (before.mode & 0o7777n) !== 0o600n
        || before.size < 2n || before.size > BigInt(limit) || stamp(before) !== stamp(lstatSync(path, { bigint: true }))) throw new Error(unavailable);
    const bytes = Buffer.alloc(Number(before.size) + 1);
    const n = readSync(fd, bytes, 0, bytes.length, 0);
    // a valid prefix or raced replacement does not authenticate a complete document
    if (n !== Number(before.size) || stamp(fstatSync(fd, { bigint: true })) !== stamp(before)
        || stamp(lstatSync(path, { bigint: true })) !== stamp(before) || !currentDirectory(dir)) throw new Error(unavailable);
    return use(bytes.subarray(0, n), before);
  } finally { closeSync(fd); }
}

// sign the precise role, private store and receipt identity against its actual inode
function signature(store: CodexConductorHostSidecarStore, kind: Kind, info: BigIntStats, row: unknown): string {
  return createHmac('sha256', store.key).update(`rac-conductor/private-helper/${kind}/v1\0`)
    .update(JSON.stringify([store.directory, store.scope, String(info.dev), String(info.ino), row])).digest('hex');
}

// resolve only fixed, typed helper artifact names under a pinned private store
function artifact(dir: Dir, kind: Kind, selector: string): string {
  return join(dir.anchor, `helper-${kind}-${(kind === 'attempt' ? opId : digest).parse(selector)}.json`);
}

// independently authenticate both canonical bytes and the exact runtime role allocation
function load<T>(store: CodexConductorHostSidecarStore, kind: Kind, selector: string, schema: z.ZodType<T>): T | undefined {
  // no fallback reaches a public path or another generation's key
  if (!Buffer.isBuffer(store.key) || store.key.length !== 32) return undefined;
  return pin(store.directory, dir => {
    if (!lock(dir.fd, 'shared')) return undefined;
    const selected = file(dir, artifact(dir, kind, selector), maxArtifact, (bytes, info) => {
      const found = z.object({ row: schema, mac: digest }).strict().parse(JSON.parse(bytes.toString('utf8')));
      // a valid hash filename alone is not a durable or authentic actor record
      if (!bytes.equals(Buffer.from(JSON.stringify(found) + '\n')) || !timingSafeEqual(Buffer.from(found.mac, 'hex'),
        Buffer.from(signature(store, kind, info, found.row), 'hex'))) return undefined;
      return found.row;
    });
    // independently finish the durability barrier before disclosing a visible artifact
    if (selected === undefined) return undefined;
    fsyncSync(dir.fd);
    return currentDirectory(dir) ? selected : undefined;
  });
}

// publish an exclusive durable record, never reusing an orphaned or already published slot
function publish<T>(store: CodexConductorHostSidecarStore, kind: Kind, selector: string, schema: z.ZodType<T>, supplied: T): string | undefined {
  if (!Buffer.isBuffer(store.key) || store.key.length !== 32) return undefined;
  return pin(store.directory, dir => {
    if (!lock(dir.fd, 'exclusive')) return undefined;
    const target = artifact(dir, kind, selector);
    // keep attempted artifacts charged; no old evidence is evicted to repair capacity
    const entries = opendirSync(dir.anchor);
    try {
      let n = 0;
      while (entries.readSync() !== null) if (++n >= maxFiles) return undefined;
    } finally { entries.closeSync(); }
    // every target is strictly write-once, including a repeated identical begin
    try { lstatSync(target); return undefined; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined; }
    const row = schema.parse(supplied);
    const temp = `${target}.pending`;
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      const raw = Buffer.from(JSON.stringify({ row, mac: signature(store, kind, fstatSync(fd, { bigint: true }), row) }) + '\n');
      if (raw.length > maxArtifact) return undefined;
      writeFileSync(fd, raw);
      fsyncSync(fd);
      // never replace a different target or clean a partial publication by assumption
      if (!currentDirectory(dir) || stamp(lstatSync(temp, { bigint: true })) !== stamp(fstatSync(fd, { bigint: true }))) return undefined;
      linkSync(temp, target);
      unlinkSync(temp);
      fsyncSync(dir.fd);
      return currentDirectory(dir) && stamp(lstatSync(target, { bigint: true })) === stamp(fstatSync(fd, { bigint: true }))
        ? sha(JSON.stringify(row)) : undefined;
    } finally { closeSync(fd); }
  });
}

/** publish only bounded focus and exact native read coordinates, not a raw helper prompt or run command */
export function publishCodexConductorHostHelperRequest(store: CodexConductorHostSidecarStore, supplied: CodexConductorHostHelperRequest): string | undefined {
  const row = requestSchema.safeParse(supplied);
  // a nonadvancing or empty read selection cannot start a helper
  if (!row.success || row.data.from >= row.data.cut) return undefined;
  const selector = sha(JSON.stringify(row.data));
  return publish(store, 'request', selector, requestSchema, row.data);
}

/** read only the exact receipt previously identified by the owning sidecar */
export function readCodexConductorHostHelperReceipt(store: CodexConductorHostSidecarStore, requestSha256: string,
  receiptSha256: string): CodexConductorHostHelperReceipt | undefined {
  // try only fixed roles; mismatched hashes never become positive no-effect evidence
  const result = load(store, 'result', requestSha256, resultSchema);
  const retired = load(store, 'no-effect', requestSha256, noEffectSchema);
  const selected = [result, retired].find(value => value?.requestSha256 === requestSha256 && sha(JSON.stringify(value)) === receiptSha256);
  // do not expose a copied checkpoint which fails its recorded exact historical digest
  if (selected?.kind === 'ready' && (sha(selected.historicalJson) !== selected.historicalSha256
      || parseCodexHistoricalCheckpoint(selected.historicalJson) === undefined)) return undefined;
  return selected;
}

// sample the exact private Main journal under its actual stable compaction lock
function journal(source: CodexConductorPermitDirectory): CodexCompactionDocument | undefined {
  return pin(source, dir => {
    const path = join(dir.anchor, 'compaction.lock');
    const fd = openSync(path, flags);
    try {
      const original = fstatSync(fd, { bigint: true });
      if (!original.isFile() || original.nlink !== 1n || original.size !== 0n || Number(original.uid) !== source.uid
          || (original.mode & 0o7777n) !== 0o600n || !lock(fd, 'shared')) return undefined;
      return file(dir, join(dir.anchor, 'compaction.json'), 96 * 1024, bytes => {
        const supplied: unknown = JSON.parse(bytes.toString('utf8'));
        const selected = parseCodexConductorCompactionDocument(supplied);
        // the journal writer preserves its own field order when transitioning phases
        if (selected === undefined || !bytes.equals(Buffer.from(JSON.stringify(supplied)))) return undefined;
        // an observed rename is not a continuation until the owning directory durability barrier
        fsyncSync(dir.fd);
        return currentDirectory(dir)
          && stamp(fstatSync(fd, { bigint: true })) === stamp(original) && stamp(lstatSync(path, { bigint: true })) === stamp(original)
          ? supplied as CodexCompactionDocument : undefined;
      });
    } finally { closeSync(fd); }
  });
}

/** read only authenticated abandonment for this physical generation and signed baseline */
export function readCodexConductorAbandonedCompaction(options: Readonly<{ store: CodexConductorHostSidecarStore;
  compaction: CodexConductorPermitDirectory; threadId: string; priorEpoch: number; baselineSha256: string }>)
  : Readonly<{ document: CodexCompactionDocument; recovery: CodexCompactionAbandonment }> | undefined {
  const { store, threadId, priorEpoch, baselineSha256 } = options;
  const document = journal(options.compaction);
  const scope = store.scope;
  // an old positive helper receipt cannot clear another journal, a prepared request or a dispatched compact
  if (document === undefined || document.scope.threadId !== threadId || document.scope.ownerAgentId !== scope.ownerAgentId
      || document.scope.placeId !== scope.placeId || document.scope.accountDigest !== scope.accountDigest
      || document.active !== null && document.active.phase !== 'held') return undefined;
  const selected = document.active ?? document.retired;
  if (selected === null || selected.holder.holderId !== scope.holderId || selected.holder.generation !== scope.generation
      || selected.holder.controllerEpoch !== priorEpoch) return undefined;
  const attempt = load(store, 'attempt', selected.operationId, attemptSchema);
  if (attempt?.operationId !== selected.operationId || document.active !== null
      && (attempt.historyDigest !== document.active.source.historyDigest || attempt.inputDigest !== document.active.source.inputDigest)) return undefined;
  const receipt = load(store, 'no-effect', attempt.requestSha256, noEffectSchema);
  const witness = receipt?.recovery;
  if (receipt === undefined || witness === undefined || receipt.operationId !== selected.operationId
      || receipt.requestSha256 !== attempt.requestSha256 || receipt.threadId !== threadId || witness.baselineSha256 !== baselineSha256
      || !isDeepStrictEqual(receipt.holder, selected.holder) || !isDeepStrictEqual(receipt.before, selected.before)) return undefined;
  const proof = { operationId: receipt.operationId, holder: receipt.holder, before: receipt.before, threadId,
    requestDigest: null, neverReleased: true as const };
  const recovery = { ...witness, proof };
  // the exact already-published bytes are idempotent across an observer death before activation
  if (document.active === null) return isDeepStrictEqual(document.retired, proof)
    && sha(JSON.stringify(document)) === witness.inactiveSha256 ? { document, recovery } : undefined;
  const next = codexCompactionAbandonedTransition(document, proof);
  return next !== undefined && next.baselineSha256 === witness.baselineSha256 && next.heldSha256 === witness.heldSha256
    && next.inactiveSha256 === witness.inactiveSha256 ? { document: next.document, recovery } : undefined;
}

// native rows are readback data; a caller-provided projection grants no authority
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// match the same-thread metadata and recent history independently captured by HolderControl
export function correlateCodexConductorHostHelperHistory(body: CodexConductorHostHelperRequest, main: CodexConductorSidecarMainSnapshot):
  (Readonly<{ cached: unknown; lastTurnId: string | null }> & CodexConductorHistoryTail) | undefined {
  if (main.threadId !== body.threadId || main.frontier !== body.cut || body.from >= body.cut) return undefined;
  const window = main.reads.filter(read => read.epoch === body.epoch && read.sequence > body.from && read.sequence <= body.cut);
  const first = window[0];
  const last = window.at(-1);
  // exact ordered thread, bounded history tail and one final cached read root the helper
  if (window.length < 3 || window.length > 10 || first?.method !== 'thread/read' || !isDeepStrictEqual(first.params, { threadId: body.threadId, includeTurns: false })
      || !record(first.result) || !record(first.result.thread) || first.result.thread.id !== body.threadId
      || last?.method !== codexConductorCachedReadback || last.sequence !== body.cut || !isDeepStrictEqual(last.params, { threadId: body.threadId })) return undefined;
  try {
    const reading = collectCodexConductorHistoryTail(body.threadId);
    let frame = first.sequence;
    // each page must continue precisely the actual native cursor from the preceding response
    for (const read of window.slice(1, -1)) {
      const expected = reading.next();
      if (expected === undefined || read.method !== 'thread/turns/list' || read.sequence <= frame || !isDeepStrictEqual(read.params, expected)) return undefined;
      reading.append(read.result);
      frame = read.sequence;
    }
    const tail = reading.finish();
    const final = tail.turns.at(-1);
    const lastTurnId = record(final) && id.safeParse(final.id).success ? String(final.id) : null;
    // omission applies only to older turns and cannot hide the active or changed Main frontier
    if (frame >= last.sequence || final !== undefined && (lastTurnId === null || record(final) && final.status === 'inProgress')
        || main.terminalTurnId !== undefined && main.terminalTurnId !== lastTurnId) return undefined;
    return Object.freeze({ ...tail, cached: last.result, lastTurnId });
  } catch { return undefined; }
}

// complete only coordination promises; they are never treated as an actor or process outcome
function acceptedLatch(): { result: Promise<boolean>; signal(value: boolean): void } {
  let signal!: (value: boolean) => void;
  const result = new Promise<boolean>(resolve => { signal = resolve; });
  return { result, signal };
}

// preserve actual managed native sources and independent journal receipts across the helper lifetime
export function openCodexConductorHostHelper(options: CodexConductorHostHelperOptions): CodexConductorHostSidecarHelper | undefined {
  const { binding, policy, expectedMain } = options;
  const { descriptor } = binding;
  const { containment } = descriptor;
  const launch = policy.launch;
  const allocation = dirname(descriptor.holderDirectory.path);
  const store = options.store;
  const scope = store.scope;
  const credential = containment.credentialDirectory;
  let sourceScope: typeof scope;
  let expected: typeof expectedMain;
  let featureNames: readonly string[];
  try {
    sourceScope = codexConductorRuntimeScope(binding, scope.instanceId);
    expected = structuredClone(expectedMain);
    featureNames = launch.source === undefined ? [] : codexConductorFeatureInventory(launch.source.featureInventory);
  } catch { return undefined; }
  // no source, requested Lookalike or changed layout can select an alternate helper profile
  if (containment.network !== 'host-managed-provider' || credential === undefined || !isCompiledCodexConductorLaunch(launch)
      || !Object.isFrozen(binding) || !isDeepStrictEqual(scope, sourceScope)
      || codexConductorLaunchPolicyDigest(launch) !== scope.policySha256 || expectedMain.ephemeral !== false
      || options.owner.path !== join(allocation, 'owner') || options.compaction.path !== join(allocation, 'compaction')
      || store.directory.path !== join(allocation, 'sidecars') || !Buffer.isBuffer(store.key) || store.key.length !== 32
      || launch.native.effort === null || launch.source === undefined) return undefined;
  const effort = launch.native.effort;
  const model = launch.native.model;
  let active: Entry | undefined;
  let closing = false;
  let cleanupUnproved = false;

  // source checks must be synchronous and independent of the real head lock
  const physical = (): boolean => {
    try { return options.current() === true && policy.current() === true; }
    catch { return false; }
  };
  if (!physical()) return undefined;

  // verify the actual current native policy, account generation and exact holder lease
  const activation = (snapshot: CodexConductorAdmissionSnapshot, entry: HelperOwner, threadId: string) => {
    const current = snapshot.lease;
    if (current === null || !isDeepStrictEqual(current, entry.snapshot.lease) || snapshot.phase !== 'effects-released' || snapshot.controller !== 'active'
        || snapshot.selected?.threadId !== threadId || !isDeepStrictEqual(snapshot.holder, entry.snapshot.holder)
        || !isDeepStrictEqual(snapshot.scope, scope)) return undefined;
    // an exact helper cannot borrow an unconfirmed or provisional main activation receipt
    const anchor = snapshot.activeAnchor;
    if (anchor === null || !isDeepStrictEqual(anchor.lease, current) || !isDeepStrictEqual(anchor.rac, snapshot.rac)) return undefined;
    const receipt = readCodexConductorRuntimeActivation({ directory: options.owner, key: store.key, scope, rac: snapshot.rac,
      holder: snapshot.holder, lease: current, headRevision: snapshot.revision, slot: anchor.slot });
    // same account, actual cached continuity and current credential inode must all agree
    return receipt !== undefined && snapshot.selected.receiptSha256 === (receipt.originSelectionReceiptSha256 ?? receipt.selectionReceiptSha256)
      && verifyCodexConductorRuntimeNativeSnapshot(receipt.nativeSnapshot, { binding, scope, threadId })
      && receipt.nativeSnapshot.credentialGenerationSha256 === readCodexConductorRuntimeCredentialGeneration({ directory: credential, key: store.key, scope })
      ? receipt : undefined;
  };

  // check typed fsynced Main journal state without exposing the raw native selection or history outside this owner
  const docFor = (body: Request): CodexCompactionDocument | undefined => {
    const found = journal(options.compaction);
    return found !== undefined && isDeepStrictEqual(found.scope, { ownerAgentId: scope.ownerAgentId, placeId: scope.placeId,
      threadId: body.threadId, accountDigest: scope.accountDigest, model, effort }) ? found : undefined;
  };

  // compare the actual durable reservation across phases, never using a provider-supplied frontier
  const sameAttempt = (candidate: ActiveJournal | null | undefined, initial: ActiveJournal): candidate is ActiveJournal =>
    candidate !== undefined && candidate !== null && candidate.operationId === initial.operationId
    && isDeepStrictEqual(candidate.holder, initial.holder) && isDeepStrictEqual(candidate.before, initial.before)
    && isDeepStrictEqual(candidate.source, initial.source);

  // exact positive helper cleanup proves absence of a later Main dispatch only while the original held phase is current
  const retireUnbound = async (entry: Entry, operation: CodexConductorHostSidecarHelperCall): Promise<void> => {
    const proof = entry.retired;
    const ticket = entry.ticket;
    const hold = entry.hold;
    const selected = docFor(entry.body)?.active;
    // do not convert an absent process, incomplete cleanup or already bound native N into no-effect
    if (!physical() || proof === undefined || !isCodexConductorHelperRetirement(proof) || proof.prepared !== entry.prepared
        || active !== entry || entry.phase !== 'failed' && entry.phase !== 'ready'
        || ticket === undefined || hold === undefined || !sameAttempt(selected, entry.initial) || selected.phase !== 'held') return;
    // a competing status must not arm Main while the exact actor is proving no effect
    entry.phase = 'failed';
    const row: z.infer<typeof noEffectSchema> = { kind: 'no-main-effect', operationId: entry.body.operationId,
      requestSha256: entry.requestSha256, holder: entry.initial.holder, before: entry.initial.before, threadId: entry.body.threadId,
      helperRetiredSha256: sha(JSON.stringify(proof.prepared)), requestDigest: null, neverReleased: true };
    const settled = await operation.completeNoMainEffect(ticket);
    // an unavailable Head receipt cannot clear the physical Main hold
    if (settled === undefined) return;
    // a previously admitted pure read can drain without minting another proof or attempting Main
    for (let attempt = 0; attempt < 20; attempt++) {
      const now = docFor(entry.body)?.active;
      if (!physical() || active !== entry || !sameAttempt(now, entry.initial) || now.phase !== 'held') return;
      if (hold.releaseNoEffect(settled)) {
        // bind the deterministic recovery to the original signed baseline and exact currently held bytes
        const held = docFor(entry.body);
        const recovery = held === undefined ? undefined : codexCompactionAbandonedTransition(held, row);
        const commitment = recovery?.baselineSha256 === entry.baselineSha256 ? {
          baselineSha256: recovery.baselineSha256, heldSha256: recovery.heldSha256, inactiveSha256: recovery.inactiveSha256,
        } : undefined;
        // publish the write-ahead witness only after the actor and physical Main hold both settle
        const receipt = publish(store, 'no-effect', entry.requestSha256, noEffectSchema,
          commitment === undefined ? row : { ...row, recovery: commitment });
        if (receipt === undefined) return;
        entry.phase = 'finished';
        active = undefined;
        return;
      }
      await delay(25);
    }
  };

  // retain parsed immutable helper output only from the actual positive cleaned-up runner
  const saveResult = (entry: Entry, result: CodexConductorHelperResult): string | undefined => {
    const retired = entry.retired;
    const stable = docFor(entry.body)?.active;
    // result text cannot prove model, account, actual helper retirement or the untouched Main reservation
    if (retired === undefined || !isCodexConductorHelperRetirement(retired) || retired.prepared !== entry.prepared || !physical()
        || retired.cleanupComplete !== true || result.cleanupComplete !== true || result.ephemeral !== true || result.accountDigest !== scope.accountDigest
        || result.model !== model || result.effort !== effort || result.inputSha256 !== entry.initial.source.inputDigest
        || sha(result.historicalJson) !== result.historicalSha256 || parseCodexHistoricalCheckpoint(result.historicalJson) === undefined
        || !sameAttempt(stable, entry.initial) || stable.phase !== 'held' || entry.finalAccountGeneration === undefined) return undefined;
    return publish(store, 'result', entry.requestSha256, resultSchema, { kind: 'ready', operationId: entry.body.operationId,
      requestSha256: entry.requestSha256, holder: entry.initial.holder, before: entry.initial.before, threadId: entry.body.threadId,
      helperRetiredSha256: sha(JSON.stringify(retired.prepared)), inputSha256: result.inputSha256, historicalSha256: result.historicalSha256,
      historicalJson: result.historicalJson, model, effort, accountDigest: result.accountDigest, credentialGenerationSha256: entry.finalAccountGeneration });
  };

  // stage a no-effect native helper, then spend the exact live sidecar grant across its one exec byte
  const begin = async (operation: CodexConductorHostSidecarHelperCall, body: Request, requestSha256: string): Promise<CodexConductorSidecarResult> => {
    const { request, holder, snapshot } = operation;
    const { main } = request;
    const owner = { holder, snapshot };
    const startCurrent = (): boolean => !closing && physical() && request.current() && main?.current() === true;
    // ordinary busy or an unproved selected Main can neither reuse nor claim a new actor slot
    if (active !== undefined || cleanupUnproved || main === undefined || !startCurrent() || snapshot.lease?.epoch !== body.epoch
        || snapshot.holder === null || !isDeepStrictEqual(snapshot.holder.owner, holder.owner)
        || !isDeepStrictEqual(snapshot.holder.native, holder.active.birth)) return unknown;
    const correlated = correlateCodexConductorHostHelperHistory(body, main.snapshot);
    const doc = docFor(body);
    const initial = doc?.active;
    const previous = doc?.retained?.checkpoint ?? null;
    if (correlated === undefined || initial?.phase !== 'held' || initial.operationId !== body.operationId
        || !isDeepStrictEqual(initial.holder, { holderId: holder.holderId, generation: holder.generation, controllerEpoch: body.epoch })
        || initial.before.cursor !== body.cut || initial.before.lastTurnId !== correlated.lastTurnId
        || initial.source.focusDigest !== (body.operatorFocus === null ? null : sha(body.operatorFocus))
        || initial.source.previousCheckpointDigest !== (previous === null ? null : sha(previous))) return unknown;
    const readback = await verifyCodexConductorCachedReadback({ binding, launch, credential: { directory: credential, key: store.key, scope },
      expected: { ...expected, threadId: body.threadId }, current: startCurrent,
      // this reader is exactly one verified actual HolderControl correlation, never an extra native read
      async read(method, params) {
        if (method !== codexConductorCachedReadback || params.threadId !== body.threadId || !startCurrent()) throw new Error(unavailable);
        return correlated.cached;
      } });
    const activated = activation(snapshot, owner, body.threadId);
    const metadata = codexConductorCachedHandoffMetadata(readback, model, effort);
    const capacity = metadata === undefined ? undefined : codexFocusedHandoffInputBudget(metadata);
    if (!startCurrent() || activated === undefined || metadata === undefined || capacity === undefined
        || !isDeepStrictEqual(activated.nativeSnapshot, readback.nativeSnapshot)) return unknown;
    const history = codexConductorHistoricalSource({ turns: correlated.turns, olderHistoryOmitted: correlated.olderHistoryOmitted,
      previousCheckpoint: previous, inputBudget: capacity, operatorAuthored: readCodexConductorOperatorAuthored(
        { directory: options.owner, key: store.key, scope }, body.threadId, correlated.turns),
      ...(body.operatorFocus === null ? {} : { operatorFocus: body.operatorFocus }) });
    const plan = prepareCodexFocusedHandoff({ model: { model, effort }, nativeModel: { provider: 'openai', id: model } }, metadata, featureNames, history.input);
    if (!startCurrent() || active !== undefined || plan === undefined || history.historyDigest !== initial.before.historyDigest
        || history.historyDigest !== initial.source.historyDigest || plan.inputSha256 !== initial.source.inputDigest) return unknown;
    const selected = docFor(body)?.active;
    if (!sameAttempt(selected, initial) || selected.phase !== 'held'
        || publish(store, 'attempt', body.operationId, attemptSchema, { operationId: body.operationId, requestSha256,
          historyDigest: history.historyDigest, inputDigest: history.inputDigest }) === undefined) return unknown;
    const entry: Entry = { owner, body, requestSha256, initial, phase: 'staging', abort: new AbortController(),
      baselineSha256: activated.compactionBaselineDigest };
    active = entry;
    const received = acceptedLatch();
    // after release the actor uses its physical Main hold, not the expired begin response callback
    const actorCurrent = (): boolean => !closing && !entry.abort.signal.aborted && active === entry && physical()
      && (entry.hold === undefined ? startCurrent() : entry.hold.current());
    const preparedCurrent = (value: CodexConductorPrepared): boolean => {
      const init = value.init;
      // helper owns a separate actual namespace and exact fixed no-principal config and catalog bytes
      return actorCurrent() && value.network === 'host-managed-provider' && value.programSha256 === containment.program.sha256
        && value.configSha256 === sha(plan.config) && value.modelCatalogSha256 === sha(plan.catalog) && value.helperSha256 === undefined
        && value.requirementsSha256 === containment.requirements.sha256 && value.egressSha256 === containment.egress.sha256
        && value.certificateAuthoritySha256 === containment.certificateAuthority?.sha256 && init.namespacePid === 1 && init.children.length === 0
        && init.parentPid === value.monitor.pid && init.birth.bootId === holder.active.birth.bootId
        && init.namespaces.net === holder.active.namespaces.net && init.namespaces.pid !== holder.active.namespaces.pid
        && init.namespaces.mnt !== holder.active.namespaces.mnt && init.namespaces.user !== holder.active.namespaces.user;
    };
    const confirm = async (account: string): Promise<boolean> => {
      // poll only actual signed parent activation after a cooperating rotation, never a native account claim
      if (account !== scope.accountDigest) return false;
      const deadline = performance.now() + 5000;
      while (actorCurrent() && performance.now() < deadline) {
        const current = operation.inspectHead();
        const verified = current === undefined ? undefined : activation(current, owner, body.threadId);
        if (verified !== undefined && actorCurrent()) {
          entry.finalAccountGeneration = verified.nativeSnapshot.credentialGenerationSha256;
          return true;
        }
        await delay(40, undefined, { signal: entry.abort.signal });
      }
      return false;
    };
    entry.task = (async () => {
      // after peer loss retire only the actual helper, without clearing a pending Main operation
      const monitor = setInterval(() => { if (!actorCurrent()) entry.abort.abort(); }, 100);
      let result: CodexConductorHelperResult | undefined;
      try {
        result = await runCodexConductorHelper({ plan, accountDigest: scope.accountDigest,
          shared: { program: containment.program, requirements: containment.requirements, egress: containment.egress,
            credentialDirectory: credential.path, credentialDirectoryIdentity: credential, network: 'host-managed-provider',
            ...(containment.certificateAuthority === undefined ? {} : { certificateAuthority: containment.certificateAuthority }) },
          current: actorCurrent, signal: entry.abort.signal,
          admitPrepared(value) { if (!preparedCurrent(value)) return false; entry.prepared = value; return true; },
          admitRelease(value, enqueue) {
            // hold Main and spend the exact begin grant before releasing the actual helper's exec gate
            if (value !== entry.prepared || !preparedCurrent(value)) return false;
            const dispatched = operation.dispatch(ticket => {
              entry.ticket = ticket;
              const hold = main.hold(operation.source, ticket);
              if (hold === undefined || !hold.current()) throw new Error(unavailable);
              entry.hold = hold;
              return enqueue();
            });
            if (dispatched) { entry.phase = 'running'; received.signal(true); }
            return dispatched;
          },
          confirmAccount: (_phase, account) => confirm(account),
          admitNativeWrite(kind, line, enqueue) {
            // a runner callback without the original spent helper grant can never enqueue metadata or input
            return entry.ticket !== undefined && actorCurrent() && operation.withHelperWrite(entry.ticket, kind, line, actorCurrent, enqueue);
          },
          observeRetired(proof) {
            // a detached or failed helper may prove cleanup without any result on its control socket
            if (isCodexConductorHelperRetirement(proof) && proof.prepared === entry.prepared) entry.retired = proof;
          },
        });
      } catch { /* the owning cleanup receipt, not the exception, decides whether Main stayed untouched */ }
      finally { clearInterval(monitor); received.signal(false); }
      // publish only while the exact old actor is still live and its actual account is current
      const head = actorCurrent() ? operation.inspectHead() : undefined;
      const receipt = head === undefined ? undefined : activation(head, owner, body.threadId);
      if (result !== undefined && receipt !== undefined && receipt.nativeSnapshot.credentialGenerationSha256 === entry.finalAccountGeneration) {
        entry.resultSha = saveResult(entry, result);
      }
      if (entry.resultSha === undefined) {
        entry.phase = 'failed';
        if (entry.retired === undefined) cleanupUnproved = true;
        await retireUnbound(entry, operation);
        return;
      }
      entry.phase = 'ready';
      // do not mint the success ticket until a durable native N exists; until then detach can prove no Main effect
      while (active === entry && entry.phase === 'ready' && actorCurrent()) await delay(100);
      if (entry.phase === 'ready') await retireUnbound(entry, operation);
    })().catch(() => { entry.phase = 'failed'; cleanupUnproved ||= entry.retired === undefined; received.signal(false); });
    return await received.result ? accepted : unknown;
  };

  // disclose only authenticated status; allow one already prepared native compact continuation
  const status = async (operation: CodexConductorHostSidecarHelperCall, body: Request, requestSha256: string): Promise<CodexConductorSidecarResult> => {
    if (!operation.admitRead()) return unknown;
    const entry = active;
    if (entry === undefined || entry.requestSha256 !== requestSha256 || entry.body.operationId !== body.operationId) {
      // only independently positive private evidence survives a previously answered status read
      const retired = load(store, 'no-effect', requestSha256, noEffectSchema);
      if (retired?.operationId === body.operationId && retired.requestSha256 === requestSha256) {
        return { kind: 'retired', receiptSha256: sha(JSON.stringify(retired)) };
      }
      const released = load(store, 'released', requestSha256, releaseSchema);
      if (released?.operationId !== body.operationId || released.requestSha256 !== requestSha256) return unknown;
      const receipt = readCodexConductorHostHelperReceipt(store, requestSha256, released.receiptSha256);
      return receipt?.kind === 'ready' && receipt.operationId === body.operationId
        ? { kind: 'exited', receiptSha256: released.receiptSha256 } : unknown;
    }
    const doc = docFor(body);
    const selected = doc?.active;
    if (entry.phase === 'staging' || entry.phase === 'running') return { kind: 'running' };
    if (entry.resultSha === undefined || entry.ticket === undefined || entry.hold === undefined) return unknown;
    const artifact = readCodexConductorHostHelperReceipt(store, requestSha256, entry.resultSha);
    if (artifact?.kind !== 'ready') return unknown;
    if (entry.phase === 'ready' && sameAttempt(selected, entry.initial) && selected.phase === 'prepared') {
      // only the exact immutable helper checkpoint may arm the already reserved Main N
      const line = JSON.stringify({ id: selected.request.id, method: 'thread/compact/start', params: { threadId: body.threadId } });
      if (selected.request.digest !== sha(line) || selected.checkpoint !== artifact.historicalJson
          || selected.checkpointDigest !== artifact.historicalSha256 || !entry.hold.current() || !operation.request.current()) return unknown;
      entry.phase = 'arming';
      const completed = await operation.complete(entry.ticket);
      const current = docFor(body)?.active;
      if (completed === undefined || closing || !physical() || !entry.hold.current() || !operation.request.current()
          || !isDeepStrictEqual(current, selected) || !entry.hold.allowContinuation(completed, { id: selected.request.id, lineSha256: selected.request.digest })) {
        entry.phase = 'failed';
        return unknown;
      }
      entry.phase = 'armed';
    } else if (entry.phase === 'armed' && selected === null && doc?.retained?.operationId === body.operationId
        && doc.retained.checkpointDigest === artifact.historicalSha256 && entry.hold.releaseCompleted()) {
      // positive application baseline and private actual Control terminal are both mandatory
      if (publish(store, 'released', requestSha256, releaseSchema, {
        operationId: body.operationId, requestSha256, receiptSha256: entry.resultSha,
      }) === undefined) {
        entry.phase = 'failed';
        return unknown;
      }
      entry.phase = 'finished';
      active = undefined;
      return { kind: 'exited', receiptSha256: entry.resultSha };
    }
    // only an actual continuation permits the parent to proceed with its exact reserved request
    if (entry.phase === 'armed') return { kind: 'running', receiptSha256: entry.resultSha };
    return entry.phase === 'ready' && sameAttempt(selected, entry.initial) && selected.phase === 'held'
      ? { kind: 'ready', receiptSha256: entry.resultSha } : unknown;
  };

  return Object.freeze({
    async handle(operation: CodexConductorHostSidecarHelperCall) {
      try {
        const { frame } = operation.request;
        if (closing || !physical() || !operation.request.current() || !isDeepStrictEqual(operation.snapshot.scope, scope)
            || (frame.op !== 'compact-helper.begin' && frame.op !== 'compact-helper.status')) return unknown;
        const body = load(store, 'request', frame.requestSha256, requestSchema);
        if (body === undefined || body.operationId !== frame.operationId || body.from >= body.cut
            || sha(JSON.stringify(body)) !== frame.requestSha256) return unknown;
        return frame.op === 'compact-helper.begin' ? await begin(operation, body, frame.requestSha256) : await status(operation, body, frame.requestSha256);
      } catch { return unknown; }
    },
    async stop() {
      // shutdown owns only this actual helper, never a Main or replacement holder
      closing = true;
      const entry = active;
      entry?.abort.abort();
      await entry?.task;
      return !cleanupUnproved && (entry === undefined || entry.retired !== undefined);
    },
  });
}
