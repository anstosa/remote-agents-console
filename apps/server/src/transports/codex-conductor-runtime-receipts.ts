import { spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, renameSync, statfsSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { codexConductorAdmissionTerminal, type CodexConductorAdmissionLease, type CodexConductorAdmissionScope,
  type CodexConductorAdmissionSnapshot, type CodexConductorRetirementIdle } from './codex-conductor-admission-head.js';
import { codexConductorContextSource } from './codex-conductor-context.js';
import { parseCodexConductorCompactionDocument, type CodexCompactionDocument } from './codex-conductor-compaction.js';
import type { CodexConductorHostBootstrapBinding } from './codex-conductor-host-bootstrap.js';
import type { CodexConductorPermitDirectory } from './codex-conductor-operator-permits.js';

const refused = 'Conductor private runtime receipt unavailable';
const limit = 32 * 1024;
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const epochDigest = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/u);
const ordinal = z.number().int().nonnegative().safe();
const decimal = z.string().regex(/^(?:0|[1-9]\d{0,19})$/u);
const file = z.object({ device: decimal, inode: decimal }).strict();
const birth = z.object({ pid: z.number().int().min(2).max(0x7fff_ffff), startTime: z.string().regex(/^\d{1,24}$/u),
  bootId: z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u) }).strict();
const holder = z.object({ owner: birth, native: birth, endpoint: file, mountsSha256: hash }).strict();
const lease = z.object({ epoch: ordinal.positive(), cut: ordinal }).strict();
// constrain process selectors to actual kernel namespace spellings
const namespace = (name: 'pid' | 'net' | 'user' | 'mnt') => z.string().regex(new RegExp(`^${name}:\\[[1-9]\\d{0,19}\\]$`, 'u'));
const candidate = z.object({ rac: birth,
  namespaces: z.object({ pid: namespace('pid'), net: namespace('net'), user: namespace('user'), mnt: namespace('mnt') }).strict(),
  executable: file }).strict();
const cloud = z.object({ kind: z.enum(['verified-empty', 'verified-pinned']), accountDigest: hash, sourceSha256: hash }).strict();
// use a fixed content-free projection of the independently verified native policy sources
const continuity = z.object({ schema: z.literal('rac-codex-conductor-native-continuity/v1'), threadId: id,
  profile: z.literal('rac-conductor'), accountDigest: hash, policySha256: hash, catalogSha256: hash,
  configSha256: hash, requirementsSha256: hash, effectivePolicySha256: hash, packagedPolicySha256: hash, credentialGenerationSha256: hash,
  cloud }).strict();
const activation = z.object({ rac: birth, holder, lease, headRevision: ordinal.positive(), nativeSnapshotDigest: hash, nativeSnapshot: continuity,
  originSelectionReceiptSha256: hash.nullable(), selectionReceiptSha256: hash, intentRevision: ordinal.positive(),
  intentEpochDigest: epochDigest, answerCutDigest: hash, compactionBaselineDigest: hash.nullable(), policyExternal: z.literal('verified') }).strict();
const nonce = z.string().regex(/^[a-f0-9]{64}$/u);
const retirement = z.object({ rac: birth, holder, headRevision: ordinal.positive(), nonce }).strict();
const retirementSelector = z.object({ nonce }).strict();
const nativeIdle = z.object({ holder, threadId: id, lease, headRevision: ordinal.positive(), frontier: ordinal }).strict();
const fileNames = { candidate: 'candidate.json', activation: 'activation.json', activationAlternate: 'activation-alternate.json',
  retirement: 'retirement.json', nativeIdle: 'native-idle.json' } as const;
type Purpose = keyof typeof fileNames;
type PrivateLocation = Pick<CodexConductorRuntimeReceiptOptions, 'directory' | 'key'>;
type InternalPin = Readonly<{ fd: number; path: string; anchor: string; stamp: BigIntStats }>;
type Document<T> = Readonly<{ row: T; mac: string }>;
export type CodexConductorRuntimeCandidate = Readonly<z.infer<typeof candidate>>;
export type CodexConductorRuntimeNativeSnapshot = Readonly<z.infer<typeof continuity>>;
export type CodexConductorRuntimeActivation = Readonly<z.infer<typeof activation>>;
export type CodexConductorRuntimeRetirement = Readonly<z.infer<typeof retirement>>;
export type CodexConductorRuntimeReceiptOptions = Readonly<{
  directory: CodexConductorPermitDirectory;
  key: Buffer;
  scope: CodexConductorAdmissionScope;
}>;

// preserve the actual bootstrap's exact wire selection including nested key order
export function codexConductorRuntimeSelection(binding: CodexConductorHostBootstrapBinding) {
  const { descriptor } = binding;
  const selected = descriptor.selection;
  return selected.kind === 'resume'
    ? { method: 'thread/resume' as const, params: { threadId: selected.threadId, contextRefreshSource: codexConductorContextSource,
      ...(selected.sandboxTransition === undefined ? {} : { racSandboxTransition: selected.sandboxTransition }) } as const }
    : { method: 'thread/start' as const, params: { cwd: descriptor.containment.cwd.path, permissions: 'rac-conductor', approvalPolicy: 'never',
      contextRefreshSource: codexConductorContextSource, model: selected.model, modelProvider: selected.modelProvider,
      developerInstructions: selected.developerInstructions, dynamicTools: descriptor.approvedCatalog } };
}

// digest only the reviewed exact wire or bounded proof projection
function sha(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }

// map the sealed descriptor to the same role and native selection head coordinates on both sides
export function codexConductorRuntimeScope(binding: CodexConductorHostBootstrapBinding, instanceId: string): CodexConductorAdmissionScope {
  const { descriptor, descriptorSha256 } = binding;
  const { instanceId: sealedInstance, ...physicalScope } = descriptor.scope;
  // production must maintain the actual instance identity sealed in the descriptor
  if (!id.safeParse(instanceId).success || sealedInstance !== undefined && instanceId !== sealedInstance) throw new Error(refused);
  const selection = codexConductorRuntimeSelection(binding);
  const { evidenceSha256, policySha256, accountDigest, catalogSha256 } = descriptor.qualification;
  return Object.freeze({ instanceId, ...physicalScope, descriptorSha256, evidenceSha256, policySha256, accountDigest, catalogSha256, selectionSha256: sha(selection),
    selection: Object.freeze(selection.method === 'thread/start' ? { method: selection.method }
      : { method: selection.method, threadId: selection.params.threadId }) });
}

// include full actual source binding in the bounded only native-state evidence digest
export function codexConductorRuntimeNativeSnapshotDigest(value: CodexConductorRuntimeNativeSnapshot): string {
  return sha(continuity.parse(value));
}

// compare the bounded owner-signed projection against expected actual native configuration and scope
export function verifyCodexConductorRuntimeNativeSnapshot(value: unknown, options: Readonly<{ binding: CodexConductorHostBootstrapBinding;
  scope: CodexConductorAdmissionScope; threadId?: string }>): value is CodexConductorRuntimeNativeSnapshot {
  const found = continuity.safeParse(value);
  const expected = options.binding.descriptor.qualification.externalPolicySources;
  // unknown or unaudited native package or cloud layers are not absence
  if (!found.success || expected === undefined || options.binding.descriptorSha256 !== options.scope.descriptorSha256) return false;
  const facts = found.data;
  return facts.profile === 'rac-conductor' && facts.accountDigest === options.scope.accountDigest
    && facts.policySha256 === options.scope.policySha256 && facts.effectivePolicySha256 === options.scope.policySha256
    && facts.catalogSha256 === options.scope.catalogSha256 && facts.cloud.accountDigest === facts.accountDigest
    && facts.packagedPolicySha256 === expected.packagedPolicySha256
    && facts.cloud.kind === expected.cloud.kind && facts.cloud.sourceSha256 === expected.cloud.sourceSha256
    && facts.configSha256 === options.binding.descriptor.containment.config.sha256
    && facts.requirementsSha256 === options.binding.descriptor.containment.requirements.sha256
    && (options.threadId === undefined || options.threadId === facts.threadId);
}

// reject private locations with unusual ownership or aliased inode identity
function checkPin(pin: InternalPin, options: Pick<PrivateLocation, 'directory'>): void {
  const named = lstatSync(pin.path, { bigint: true });
  const opened = fstatSync(pin.fd, { bigint: true });
  // recheck both named and opened root before or after a durable transaction
  if (!named.isDirectory() || !opened.isDirectory() || realpathSync(pin.path) !== pin.path || String(opened.dev) !== options.directory.device
      || String(opened.ino) !== options.directory.inode || Number(opened.uid) !== options.directory.uid || Number(named.uid) !== options.directory.uid
      || opened.ino !== named.ino || opened.dev !== named.dev || named.ino !== pin.stamp.ino || named.dev !== pin.stamp.dev
      || (opened.mode & 0o7777n) !== 0o700n || (named.mode & 0o7777n) !== 0o700n) throw new Error(refused);
}

// pin one declared owner-private directory for all fixed relative names
function openPrivateDirectory(options: Pick<PrivateLocation, 'directory'>): InternalPin {
  const { path, uid } = options.directory;
  // this module never creates arbitrary parent paths
  if (uid !== process.getuid?.() || !isAbsolute(path)
      || path === '/' || path.endsWith('/') || normalize(path) !== path || Buffer.byteLength(path) > 4096
      || /[\x00-\x1f\x7f\p{Cs}]/u.test(path) || statfsSync('/proc/self/fd', { bigint: true }).type !== 0x9fa0n) throw new Error(refused);
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const pin = { fd, path, anchor: `/proc/self/fd/${fd}`, stamp: fstatSync(fd, { bigint: true }) };
    checkPin(pin, options);
    return pin;
  } catch (error) { closeSync(fd); throw error; }
}

// an authenticated receipt operation still requires its exact per-generation key
function openPin(options: PrivateLocation): InternalPin {
  if (!Buffer.isBuffer(options.key) || options.key.length !== 32) throw new Error(refused);
  return openPrivateDirectory(options);
}

// a signed document is bound to its role, fixed purpose, and exact owner location
function mac(options: CodexConductorRuntimeReceiptOptions, purpose: Purpose, row: unknown): string {
  return createHmac('sha256', options.key).update(`rac-conductor/runtime-${purpose}/v1\0`)
    .update(JSON.stringify([[options.directory.path, options.directory.uid, options.directory.device, options.directory.inode],
      [options.scope.instanceId, options.scope.ownerAgentId, options.scope.placeId, options.scope.projectId,
        options.scope.holderId, options.scope.generation, options.scope.descriptorSha256, options.scope.evidenceSha256,
        options.scope.policySha256, options.scope.accountDigest, options.scope.catalogSha256, options.scope.selectionSha256,
        options.scope.selection.method, options.scope.selection.method === 'thread/resume' ? options.scope.selection.threadId : null], row])).digest('hex');
}

// only an ordinary unaliased owner-private file can hold one bounded receipt
function validFile(stat: BigIntStats, uid: number): boolean {
  return stat.isFile() && (stat.mode & 0o7777n) === 0o600n && Number(stat.uid) === uid && stat.nlink === 1n
    && stat.size > 0n && stat.size <= BigInt(limit);
}

// detect replacement and in-place edits throughout a bounded read
function sameStamp(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.mode === b.mode && a.nlink === b.nlink
    && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs && a.size === b.size;
}

// hold the actual opened directory description across receipt reads and writes
function lockReceipts(pin: InternalPin, mode: 'shared' | 'exclusive'): boolean {
  const lock = spawnSync('/usr/bin/flock', [`--${mode}`, '--nonblock', '3'], {
    stdio: ['ignore', 'ignore', 'ignore', pin.fd], timeout: 500,
  });
  return lock.error === undefined && lock.status === 0 && lock.signal === null;
}

// distinguish absence from every corrupt, foreign or unreadable document
function readRow<T>(pin: InternalPin, options: CodexConductorRuntimeReceiptOptions, purpose: Purpose, schema: z.ZodType<T>,
  published?: BigIntStats): T | undefined {
  const path = join(pin.anchor, fileNames[purpose]);
  let named: BigIntStats;
  try { named = lstatSync(path, { bigint: true }); }
  catch (error) {
    // an absent expected name can be initialized but is never proof
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  // do not open a named socket, symlink, device, fifo or another writer's file
  if (!validFile(named, options.directory.uid)) throw new Error(refused);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    // no replaced or resized file can undo the bounded read guarantee
    if (!sameStamp(named, opened) || published !== undefined && (opened.ino !== published.ino || opened.dev !== published.dev)) {
      throw new Error(refused);
    }
    const content = Buffer.alloc(Number(opened.size));
    let offset = 0;
    // a short read cannot become part of an accepted canonical document
    while (offset < content.length) {
      const count = readSync(fd, content, offset, content.length - offset, null);
      // reject truncated reads before parsing
      if (count === 0) throw new Error(refused);
      offset += count;
    }
    const raw = content.toString('utf8');
    const document = z.object({ row: schema, mac: hash }).strict().parse(JSON.parse(raw));
    // require the actual file and canonical bytes including duplicate-free json
    if (!content.equals(Buffer.from(`${JSON.stringify(document)}\n`)) || !sameStamp(opened, fstatSync(fd, { bigint: true }))
        || !sameStamp(opened, lstatSync(path, { bigint: true }))
        || !timingSafeEqual(Buffer.from(document.mac, 'hex'), Buffer.from(mac(options, purpose, document.row), 'hex'))) throw new Error(refused);
    // prove actual durability even when the prior writer exited between rename and directory fsync
    fsyncSync(fd);
    fsyncSync(pin.fd);
    // check the same authenticated inode after the durability barrier before granting any positive result
    if (!sameStamp(opened, fstatSync(fd, { bigint: true })) || !sameStamp(opened, lstatSync(path, { bigint: true }))) throw new Error(refused);
    checkPin(pin, options);
    return document.row;
  } finally { closeSync(fd); }
}

// release the exact opened inode and keep external failures content-free
function inspect<T>(options: CodexConductorRuntimeReceiptOptions, purpose: Purpose, schema: z.ZodType<T>): T | undefined {
  try {
    const pin = openPin(options);
    try {
      // an in-flight publication cannot appear committed to a competing reader
      if (!lockReceipts(pin, 'shared')) return undefined;
      checkPin(pin, options);
      return readRow(pin, options, purpose, schema);
    } finally { closeSync(pin.fd); }
  } catch { return undefined; }
}

// publish one canonical owner-only row after reevaluating its exact predecessor under the os lock
function publish<T>(options: CodexConductorRuntimeReceiptOptions, purpose: Purpose, schema: z.ZodType<T>, supplied: T,
  replace: (before: T, after: T) => boolean, initial?: (row: T) => boolean, guard?: (pin: InternalPin, row: T) => boolean): boolean {
  let pin: InternalPin | undefined;
  let stage: Readonly<{ name: string; stamp: BigIntStats }> | undefined;
  try {
    const row = schema.parse(supplied);
    pin = openPin(options);
    // a concurrent reader or writer cannot be treated as newly committed state
    if (!lockReceipts(pin, 'exclusive')) return false;
    checkPin(pin, options);
    // compare a proposal with the separate committed slot while retaining the same directory lock
    if (guard !== undefined && !guard(pin, row)) return false;
    const before = readRow(pin, options, purpose, schema);
    // exact retries return success only after the same positive durability barrier as a fresh reader
    if (before !== undefined) {
      if (isDeepStrictEqual(before, row)) return true;
      // a different row must meet its particular durable generation progression
      if (!replace(before, row)) return false;
    // a missing selector does not count as a prior activation or terminal request
    } else if (initial !== undefined && !initial(row)) return false;
    const bytes = Buffer.from(`${JSON.stringify({ row, mac: mac(options, purpose, row) } satisfies Document<T>)}\n`);
    // refuse to store a document that its reader could not fully revalidate
    if (bytes.length > limit) return false;
    const name = join(pin.anchor, fileNames[purpose]);
    const temporary = `${name}.${randomBytes(16).toString('hex')}.tmp`;
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      stage = { name: temporary, stamp: fstatSync(fd, { bigint: true }) };
      writeFileSync(fd, bytes);
      fsyncSync(fd);
      const published = fstatSync(fd, { bigint: true });
      // never rename an unknown file in the protected directory
      if (!validFile(published, options.directory.uid) || !sameStamp(published, lstatSync(temporary, { bigint: true }))) return false;
      checkPin(pin, options);
      const prior = readRow(pin, options, purpose, schema);
      // a noncooperating changed predecessor invalidates the transaction rather than overwriting it
      if (!isDeepStrictEqual(prior, before) || guard !== undefined && !guard(pin, row)) return false;
      renameSync(temporary, name);
      stage = undefined;
      // positively flush and revalidate the exact renamed inode before returning success
      return isDeepStrictEqual(readRow(pin, options, purpose, schema, published), row);
    } finally { closeSync(fd); }
  } catch { return false; }
  finally {
    // a normal refusal removes only a temporary name created by this operation
    if (stage !== undefined) {
      try {
        const named = lstatSync(stage.name, { bigint: true });
        // never remove an unproved replacement or aliased staging inode
        if (named.isFile() && named.nlink === 1n && named.dev === stage.stamp.dev && named.ino === stage.stamp.ino
            && named.uid === stage.stamp.uid) unlinkSync(stage.name);
      } catch { /* leave uncertain staging untouched */ }
    }
    // closing the final description releases its os lock
    if (pin !== undefined) closeSync(pin.fd);
  }
}

// a signed same-live candidate is only a selector for subsequent real pid and socket proof
export function readCodexConductorRuntimeCandidate(options: CodexConductorRuntimeReceiptOptions): CodexConductorRuntimeCandidate | undefined {
  return inspect(options, 'candidate', candidate);
}

// candidate replacement cannot mutate the separate accepted activation document
export function publishCodexConductorRuntimeCandidate(options: CodexConductorRuntimeReceiptOptions &
  Readonly<{ row: CodexConductorRuntimeCandidate }>): boolean {
  // only this independent candidate slot may be refreshed without an activation or retirement generation advance
  return publish(options, 'candidate', candidate, options.row, () => true);
}

// check the receipt's exact native-policy projection and account against its own physical scope
function validActivation(options: CodexConductorRuntimeReceiptOptions, row: CodexConductorRuntimeActivation): boolean {
  const native = row.nativeSnapshot;
  return row.nativeSnapshotDigest === sha(native) && native.accountDigest === options.scope.accountDigest
    && native.cloud.accountDigest === native.accountDigest && native.policySha256 === options.scope.policySha256
    && native.effectivePolicySha256 === options.scope.policySha256 && native.catalogSha256 === options.scope.catalogSha256
    && (options.scope.selection.method !== 'thread/resume' || native.threadId === options.scope.selection.threadId)
    && row.rac.pid !== row.holder.owner.pid && row.rac.pid !== row.holder.native.pid && row.holder.owner.pid !== row.holder.native.pid
    && row.rac.bootId === row.holder.owner.bootId && row.rac.bootId === row.holder.native.bootId
    && (row.originSelectionReceiptSha256 === null ? row.lease.cut === 0 : row.lease.epoch > 1);
}

// bind each fixed slot to its own signed purpose and filename
function activationPurpose(slot: 0 | 1 | undefined): 'activation' | 'activationAlternate' {
  if (slot === undefined || slot === 0) return 'activation';
  if (slot === 1) return 'activationAlternate';
  throw new Error(refused);
}

// only the exact physical controller cut can read the independently published activation
export function readCodexConductorRuntimeActivation(options: CodexConductorRuntimeReceiptOptions & Readonly<{
  rac: CodexConductorAdmissionSnapshot['rac']; holder: CodexConductorAdmissionSnapshot['holder'];
  lease: CodexConductorAdmissionLease; headRevision: number; slot?: 0 | 1;
}>): CodexConductorRuntimeActivation | undefined {
  let row: CodexConductorRuntimeActivation | undefined;
  try { row = inspect(options, activationPurpose(options.slot), activation); }
  catch { return undefined; }
  return row !== undefined && validActivation(options, row) && isDeepStrictEqual(row.holder, options.holder)
    && isDeepStrictEqual(row.rac, options.rac) && isDeepStrictEqual(row.lease, options.lease) && row.headRevision <= options.headRevision
    ? row : undefined;
}

// refuse a same-epoch rewrite or a regression to an earlier physical selection revision
export function publishCodexConductorRuntimeActivation(options: CodexConductorRuntimeReceiptOptions &
  Readonly<{ row: CodexConductorRuntimeActivation; slot?: 0 | 1; proposal?: CodexConductorAdmissionSnapshot; readbackRefresh?: CodexConductorAdmissionSnapshot;
    compactionRefresh?: Readonly<{ head: CodexConductorAdmissionSnapshot; directory: CodexConductorPermitDirectory;
      operationId: string; phase: 'applied' | 'never-released'; checkpointDigest: string | null }> }>): boolean {
  const parsed = activation.safeParse(options.row);
  // content-free source claims must also match the actual journal owner's scope
  if (!parsed.success || !validActivation(options, parsed.data)
      || [options.proposal, options.readbackRefresh, options.compactionRefresh].filter(value => value !== undefined).length > 1) return false;
  let purpose: ReturnType<typeof activationPurpose>;
  try { purpose = activationPurpose(options.slot); }
  catch { return false; }
  const proposal = options.proposal;
  const slot = options.slot ?? 0;
  // a same-epoch readback may refresh only this active physical account observation
  const refresh = options.readbackRefresh;
  const refreshAnchor = (options.compactionRefresh?.head ?? refresh)?.activeAnchor;
  // a scoped refresh can only replace its exact last host-activated slot
  if (refreshAnchor != null && (refreshAnchor.slot !== slot || !isDeepStrictEqual(refreshAnchor.lease, parsed.data.lease)
      || !isDeepStrictEqual(refreshAnchor.rac, parsed.data.rac))) return false;
  // check both the actual proposal lease and the still-signed predecessor without lending it to another slot
  const guard = proposal === undefined ? undefined : (pin: InternalPin, row: CodexConductorRuntimeActivation): boolean => {
    const anchor = proposal.activeAnchor;
    if (!isDeepStrictEqual(proposal.scope, options.scope) || !isDeepStrictEqual(proposal.holder, row.holder)
        || !isDeepStrictEqual(proposal.rac, row.rac) || proposal.lease?.epoch !== row.lease.epoch
        || proposal.lease.cut > row.lease.cut || row.headRevision !== proposal.revision) return false;
    if (anchor === null && proposal.bootProposal === null) return slot === 0 && proposal.phase === 'boot-selection' && proposal.controller === 'active'
      && proposal.selected === null && row.lease.epoch === 1 && row.lease.cut === 0 && row.originSelectionReceiptSha256 === null;
    const unconfirmed = anchor === null ? proposal.bootProposal : null;
    const selectedAnchor = anchor ?? (unconfirmed === null ? undefined : { ...unconfirmed, slot: 0 as const });
    if (selectedAnchor === undefined || slot === selectedAnchor.slot || proposal.phase !== 'effects-released' || proposal.controller !== 'observer'
        || proposal.selected?.threadId !== row.nativeSnapshot.threadId || proposal.selected.receiptSha256 !== row.originSelectionReceiptSha256
        || row.lease.epoch <= selectedAnchor.lease.epoch || row.lease.cut < selectedAnchor.lease.cut
        || unconfirmed !== null && (options.scope.selection.method !== 'thread/start' || proposal.grants.length !== 0 || proposal.sidecarGrants.length !== 0)) return false;
    const previous = readRow(pin, options, activationPurpose(selectedAnchor.slot), activation);
    return previous !== undefined && validActivation(options, previous) && isDeepStrictEqual(previous.lease, selectedAnchor.lease)
      && isDeepStrictEqual(previous.rac, selectedAnchor.rac) && isDeepStrictEqual(previous.holder, row.holder)
      && (unconfirmed === null || previous.headRevision === unconfirmed.headRevision && previous.originSelectionReceiptSha256 === null)
      && previous.headRevision < row.headRevision && previous.intentRevision < row.intentRevision
      && previous.nativeSnapshot.threadId === row.nativeSnapshot.threadId
      && (previous.originSelectionReceiptSha256 ?? previous.selectionReceiptSha256) === row.originSelectionReceiptSha256
      && previous.nativeSnapshot.packagedPolicySha256 === row.nativeSnapshot.packagedPolicySha256
      && isDeepStrictEqual(previous.nativeSnapshot.cloud, row.nativeSnapshot.cloud);
  };
  // an attached successor must advance the exact old holder's controller and journal revisions
  return publish(options, purpose, activation, parsed.data, (before, after) => {
    const original = before.originSelectionReceiptSha256 ?? before.selectionReceiptSha256;
    // an abandoned provisional row can be replaced only by a strictly newer exact observer
    if (proposal !== undefined) return before.lease.epoch < after.lease.epoch && before.headRevision < after.headRevision;
    const boundary = options.compactionRefresh;
    // only an inactive exact completed operation may update the same physical controller's restoration baseline
    if (boundary !== undefined) {
      const selected = boundary.head;
      const journalOptions = { ...options, directory: boundary.directory, threadId: after.nativeSnapshot.threadId };
      const observed = readCodexConductorRuntimeCompactionBoundary(journalOptions);
      const document = observed?.document;
      const operation = boundary.phase === 'applied' ? document?.retained : document?.retired;
      const holder = { holderId: options.scope.holderId, generation: options.scope.generation, controllerEpoch: after.lease.epoch };
      return selected.phase === 'effects-released' && selected.controller === 'active' && selected.selected?.receiptSha256 === original
        && selected.selected.threadId === after.nativeSnapshot.threadId && selected.revision === after.headRevision && after.headRevision >= before.headRevision
        && isDeepStrictEqual(selected.scope, options.scope) && isDeepStrictEqual(selected.rac, after.rac)
        && isDeepStrictEqual(selected.holder, after.holder) && isDeepStrictEqual(selected.lease, after.lease)
        && isDeepStrictEqual({ ...before, headRevision: after.headRevision, compactionBaselineDigest: after.compactionBaselineDigest }, after)
        && operation?.operationId === boundary.operationId && isDeepStrictEqual(operation.holder, holder)
        && (boundary.phase === 'applied' ? document?.retained?.checkpointDigest === boundary.checkpointDigest
          : boundary.checkpointDigest === null && document?.retired?.neverReleased === true)
        && after.compactionBaselineDigest !== null && observed?.digest === after.compactionBaselineDigest;
    }
    // a cached refresh never advances a cut or replaces the approved effect journals
    if (refresh !== undefined) {
      return refresh.phase === 'effects-released' && refresh.controller === 'active' && refresh.selected?.receiptSha256 === original
        && refresh.selected.threadId === after.nativeSnapshot.threadId && refresh.revision === after.headRevision && after.headRevision >= before.headRevision
        && isDeepStrictEqual(options.scope, refresh.scope) && isDeepStrictEqual(before.rac, after.rac) && isDeepStrictEqual(after.rac, refresh.rac)
        && isDeepStrictEqual(before.holder, after.holder) && isDeepStrictEqual(after.holder, refresh.holder)
        && isDeepStrictEqual(before.lease, after.lease) && isDeepStrictEqual(after.lease, refresh.lease)
        && before.originSelectionReceiptSha256 === after.originSelectionReceiptSha256
        && before.selectionReceiptSha256 === after.selectionReceiptSha256
        && before.intentRevision === after.intentRevision && before.intentEpochDigest === after.intentEpochDigest
        && before.answerCutDigest === after.answerCutDigest && before.compactionBaselineDigest === after.compactionBaselineDigest
        && before.nativeSnapshot.packagedPolicySha256 === after.nativeSnapshot.packagedPolicySha256
        && before.nativeSnapshot.cloud.kind === after.nativeSnapshot.cloud.kind
        && before.nativeSnapshot.cloud.sourceSha256 === after.nativeSnapshot.cloud.sourceSha256
        && before.nativeSnapshot.configSha256 === after.nativeSnapshot.configSha256
        && before.nativeSnapshot.requirementsSha256 === after.nativeSnapshot.requirementsSha256;
    }
    return before.lease.epoch < after.lease.epoch && before.lease.cut <= after.lease.cut && before.headRevision < after.headRevision
      && before.intentRevision < after.intentRevision && isDeepStrictEqual(before.holder, after.holder)
      && before.nativeSnapshot.packagedPolicySha256 === after.nativeSnapshot.packagedPolicySha256
      && before.nativeSnapshot.cloud.kind === after.nativeSnapshot.cloud.kind
      && before.nativeSnapshot.cloud.sourceSha256 === after.nativeSnapshot.cloud.sourceSha256
      && after.originSelectionReceiptSha256 === original;
  }, row => proposal !== undefined || refresh === undefined && options.compactionRefresh === undefined
    && row.originSelectionReceiptSha256 === null && row.lease.epoch === 1, guard);
}

// authenticate the exact terminal controller and physical holder with one durable private read
function terminalRow(options: CodexConductorRuntimeReceiptOptions & Readonly<{ head: CodexConductorAdmissionSnapshot }>):
CodexConductorRuntimeRetirement | undefined {
  // do not acquire runtime storage for a nonterminal or differently scoped head
  if (options.head.phase !== 'retiring' || !isDeepStrictEqual(options.scope, options.head.scope)) return undefined;
  const row = inspect(options, 'retirement', retirement);
  return row !== undefined && row.headRevision === options.head.revision && isDeepStrictEqual(row.rac, options.head.rac)
    && isDeepStrictEqual(row.holder, options.head.holder) ? row : undefined;
}

// require a terminal head, an exact known physical holder and the independently signed retirement nonce
export function readCodexConductorRuntimeRetirement(options: CodexConductorRuntimeReceiptOptions & Readonly<{
  head: CodexConductorAdmissionSnapshot; observation: unknown;
}>): boolean {
  const selector = retirementSelector.safeParse(options.observation);
  return selector.success && selectCodexConductorRuntimeRetirement(options)?.nonce === selector.data.nonce;
}

// retain one terminal selector without treating it as evidence that the processes exited
export function publishCodexConductorRuntimeRetirement(options: CodexConductorRuntimeReceiptOptions &
  Readonly<{ row: CodexConductorRuntimeRetirement }>): boolean {
  // a published terminal request can only be read idempotently
  return publish(options, 'retirement', retirement, options.row, () => false);
}

// select only an exact published handoff for the already-owned terminal host object
export function selectCodexConductorRuntimeRetirement(options: CodexConductorRuntimeReceiptOptions &
  Readonly<{ head: CodexConductorAdmissionSnapshot }>): Readonly<{ nonce: string }> | undefined {
  // a terminal actor can be included in the signed head without recasting the productive lease
  const row = options.head.terminal === undefined ? terminalRow(options)
    : isDeepStrictEqual(options.scope, options.head.scope) ? codexConductorAdmissionTerminal(options.head) : undefined;
  return row === undefined ? undefined : Object.freeze({ nonce: row.nonce });
}

type NativeIdleOptions = CodexConductorRuntimeReceiptOptions & Readonly<{ head: CodexConductorAdmissionSnapshot }>;

// bind host idle evidence to one detached signed head
function nativeIdleRow(options: NativeIdleOptions, threadId: string, frontier: number): z.infer<typeof nativeIdle> | undefined {
  const { head, scope } = options;
  // spent boot refresh is the only native grant an idle head can retain
  if (head.phase !== 'effects-released' || head.controller !== 'detached' || head.holder === null || head.lease === null
      || head.selected?.threadId !== threadId || head.sidecarGrants.length !== 0
      || head.grants.some(grant => grant.refresh === null || grant.status !== 'spent') || !isDeepStrictEqual(head.scope, scope)
      || frontier < Math.max(head.lease.cut, head.nativeSettlementFrame)) return undefined;
  return { holder: head.holder, threadId, lease: head.lease, headRevision: head.revision, frontier };
}

// publish only the host's current detached native lifecycle observation
export function publishCodexConductorRuntimeIdle(options: NativeIdleOptions & Readonly<{ threadId: string; frontier: number }>): boolean {
  const row = nativeIdleRow(options, options.threadId, options.frontier);
  return row !== undefined && publish(options, 'nativeIdle', nativeIdle, row, (before, after) => after.headRevision > before.headRevision);
}

// an older host or admission revision cannot prove a live native idle
export function readCodexConductorRuntimeIdle(options: NativeIdleOptions): CodexConductorRetirementIdle | undefined {
  const row = inspect(options, 'nativeIdle', nativeIdle);
  return row !== undefined && isDeepStrictEqual(row, nativeIdleRow(options, row.threadId, row.frontier))
    ? Object.freeze({ headRevision: row.headRevision, frontier: row.frontier }) : undefined;
}

const intentBinding = z.object({ ownerAgentId: id, placeId: z.string().min(1).max(4096),
  projectId: id, holderId: id, holderGeneration: id, controllerEpoch: ordinal.positive(), threadId: id }).strict();
const committedIntents = z.object({ version: z.literal(1), revision: ordinal.positive(),
  head: z.object({ binding: intentBinding, digest: epochDigest, turn: z.null() }).strict(),
  retiredEpochs: z.array(epochDigest).max(2048), records: z.tuple([]) }).strict();

// inspect one fixed owner journal through a pinned source without creating any missing state
function journalFile(options: CodexConductorRuntimeReceiptOptions, name: 'intents.json' | 'compaction.json', maximum: number): Buffer {
  const pin = openPin(options);
  try {
    const path = join(pin.anchor, name);
    const named = lstatSync(path, { bigint: true });
    // never open an alias or an unbounded candidate journal
    if (!named.isFile() || Number(named.uid) !== options.directory.uid || (named.mode & 0o7777n) !== 0o600n
        || named.nlink !== 1n || named.size <= 0n || named.size > BigInt(maximum)) throw new Error(refused);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      // do not consume bytes from a renamed or replaced document
      if (!sameStamp(named, fstatSync(fd, { bigint: true }))) throw new Error(refused);
      const bytes = Buffer.alloc(Number(named.size));
      let offset = 0;
      // ensure bounded reads cover the complete journal rather than a prefix
      while (offset < bytes.length) {
        const found = readSync(fd, bytes, offset, bytes.length - offset, null);
        // truncated evidence cannot reconcile journal state
        if (found === 0) throw new Error(refused);
        offset += found;
      }
      // a visible rename alone is not a durable release boundary after a process loss
      fsyncSync(fd);
      fsyncSync(pin.fd);
      // verify the exact inode and bytes' stamp after the positive durability barrier
      if (!sameStamp(named, fstatSync(fd, { bigint: true })) || !sameStamp(named, lstatSync(path, { bigint: true }))) throw new Error(refused);
      checkPin(pin, options);
      return bytes;
    } finally { closeSync(fd); }
  } finally { closeSync(pin.fd); }
}

// verify the actual just-committed observer intent epoch without acquiring the admission head again
export function verifyCodexConductorRuntimeIntentEpoch(options: CodexConductorRuntimeReceiptOptions &
  Readonly<{ activation: CodexConductorRuntimeActivation; retiredIntentEpoch?: string }>): boolean {
  try {
    const bytes = journalFile(options, 'intents.json', 128 * 1024);
    const doc = committedIntents.parse(JSON.parse(bytes.toString('utf8')));
    const { scope, activation } = options;
    const expected = { ownerAgentId: scope.ownerAgentId, placeId: scope.placeId, projectId: scope.projectId, holderId: scope.holderId,
      holderGeneration: scope.generation, controllerEpoch: activation.lease.epoch, threadId: activation.nativeSnapshot.threadId };
    const digest = createHash('sha256').update(JSON.stringify(expected)).digest('base64url');
    return bytes.equals(Buffer.from(JSON.stringify(doc))) && doc.revision === activation.intentRevision
      && doc.head.digest === digest && digest === activation.intentEpochDigest && isDeepStrictEqual(doc.head.binding, expected)
      && (options.retiredIntentEpoch === undefined || doc.retiredEpochs.includes(options.retiredIntentEpoch))
      && !doc.retiredEpochs.includes(digest) && new Set(doc.retiredEpochs).size === doc.retiredEpochs.length;
  } catch { return false; }
}

// preserve the active anchor when a detached observer left the original journal or an empty draft
export function readCodexConductorRuntimeAbandonedObserver(options: CodexConductorRuntimeReceiptOptions &
  Readonly<{ head: CodexConductorAdmissionSnapshot; intents: CodexConductorPermitDirectory }>): CodexConductorRuntimeActivation | undefined {
  try {
    const { head, scope } = options;
    const anchor = head.activeAnchor;
    const lease = head.lease;
    // only the spent boot refresh can survive into an abandoned observer
    if (!isDeepStrictEqual(head.scope, scope) || head.controller !== 'detached' || head.holder === null || head.selected === null
      || anchor === null || lease === null || lease.epoch <= anchor.lease.epoch || lease.cut < anchor.lease.cut
      || head.grants.some(grant => grant.refresh === null || grant.status !== 'spent' || grant.method !== null
        || grant.lease.epoch > anchor.lease.epoch || !isDeepStrictEqual(grant.lease, head.bootProposal?.lease))
      || head.sidecarGrants.length !== 0 || head.requestGrantHigh !== 0 || head.sidecarRequestHigh !== 0
      || head.phase !== 'effects-released' && (head.phase !== 'retiring' || selectCodexConductorRuntimeRetirement(options) === undefined)) return undefined;
    const previous = readCodexConductorRuntimeActivation({ ...options, rac: anchor.rac, holder: head.holder,
      lease: anchor.lease, headRevision: head.revision, slot: anchor.slot });
    const origin = previous?.originSelectionReceiptSha256 ?? previous?.selectionReceiptSha256;
    // both journal paths must use the same signed selection and restoration baseline
    if (previous === undefined || origin !== head.selected.receiptSha256 || previous.nativeSnapshot.threadId !== head.selected.threadId
      || previous.compactionBaselineDigest === null) return undefined;
    const journal = { ...options, directory: options.intents };
    // an unchanged empty journal needs no receipt from the failed observer
    if (verifyCodexConductorRuntimeIntentEpoch({ ...journal, activation: previous })) return previous;
    const draft = inspect(options, activationPurpose(anchor.slot === 0 ? 1 : 0), activation);
    // a prospective cut may move forward but is never the host's committed cut
    if (draft === undefined || !validActivation(options, draft)
      || !isDeepStrictEqual(draft.rac, head.rac) || !isDeepStrictEqual(draft.holder, head.holder)
      || draft.lease.epoch !== lease.epoch || draft.lease.cut < lease.cut
      || draft.headRevision <= previous.headRevision || draft.headRevision >= head.revision
      || draft.intentRevision <= previous.intentRevision || draft.originSelectionReceiptSha256 !== origin
      || draft.nativeSnapshotDigest !== previous.nativeSnapshotDigest || draft.compactionBaselineDigest !== previous.compactionBaselineDigest
      || !verifyCodexConductorRuntimeIntentEpoch({ ...journal, activation: draft, retiredIntentEpoch: previous.intentEpochDigest })) return undefined;
    return previous;
  } catch { return undefined; }
}

// independently pin an inactive exact compaction journal generation for an activation receipt
export function readCodexConductorRuntimeCompactionBoundary(options: CodexConductorRuntimeReceiptOptions &
  Readonly<{ threadId: string }>): Readonly<{ document: CodexCompactionDocument; digest: string }> | undefined {
  try {
    const bytes = journalFile(options, 'compaction.json', 96 * 1024);
    const raw: unknown = JSON.parse(bytes.toString('utf8'));
    const doc = parseCodexConductorCompactionDocument(raw);
    // do not fold a foreign or unrecognized compaction scope into a successor cut
    if (doc === undefined || doc.active !== null || !bytes.equals(Buffer.from(JSON.stringify(raw))) || doc.scope.ownerAgentId !== options.scope.ownerAgentId
        || doc.scope.placeId !== options.scope.placeId || doc.scope.threadId !== options.threadId
        || doc.scope.accountDigest !== options.scope.accountDigest) return undefined;
    return { document: doc, digest: createHash('sha256').update(bytes).digest('hex') };
  } catch { return undefined; }
}

// return typed data only after independently flushing its exact still-named inactive journal generation
export function readCodexConductorRuntimeCompactionDocument(options: CodexConductorRuntimeReceiptOptions &
  Readonly<{ threadId: string }>): CodexCompactionDocument | undefined {
  return readCodexConductorRuntimeCompactionBoundary(options)?.document;
}

// hash only a positively flushed typed inactive journal from this exact physical private directory
export function readCodexConductorRuntimeCompactionDigest(options: CodexConductorRuntimeReceiptOptions &
  Readonly<{ threadId: string }>): string | undefined {
  return readCodexConductorRuntimeCompactionBoundary(options)?.digest;
}

// derive only a file generation from the already selected credential source without reading bytes
export function readCodexConductorRuntimeCredentialGeneration<T extends Pick<PrivateLocation, 'directory'>>(options: T): string | undefined {
  try {
    const pin = openPrivateDirectory(options);
    try {
      const name = join(pin.anchor, 'auth.json');
      const named = lstatSync(name, { bigint: true });
      // only the already selected owner-private regular token store may supply a generation
      if (!named.isFile() || (named.mode & 0o7777n) !== 0o600n || Number(named.uid) !== options.directory.uid
          || named.nlink !== 1n || named.size <= 0n || named.size > 1024n * 1024n) return undefined;
      // linux o_path grants inode observation only and never reads credential bytes
      const fd = openSync(name, (1 << 21) | constants.O_NOFOLLOW);
      try {
        const seen = fstatSync(fd, { bigint: true });
        // a same-name replacement or a concurrent same-inode edit needs a fresh native account readback
        if (!sameStamp(named, seen) || !sameStamp(seen, lstatSync(name, { bigint: true }))) return undefined;
        checkPin(pin, options);
        return sha(['rac-native-credential-generation/v1', options.directory.device, options.directory.inode,
          seen.dev, seen.ino, seen.uid, seen.mode, seen.nlink, seen.size, seen.ctimeNs, seen.mtimeNs].map(value => String(value)));
      } finally { closeSync(fd); }
    } finally { closeSync(pin.fd); }
  } catch { return undefined; }
}
