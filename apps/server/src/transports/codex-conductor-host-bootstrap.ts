import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Socket } from 'node:net';
import type { CodexConductorControlPeer, CodexConductorHostSidecarRequest } from './codex-conductor-control-socket.js';
import { z } from 'zod';
import { readCodexConductorPolicySource } from '../adapters/codex-conductor-policy.js';
import { codexConductorContextSource } from './codex-conductor-context.js';
import { codexConductorColdHandoffSchema } from './codex-conductor-cold-handoff.js';
import { codexConductorPrivateTempCurrent, type CodexConductorBirth, type CodexConductorContainmentSpec,
  type CodexConductorPrepared } from './codex-conductor-containment.js';
import { codexConductorCatalogFingerprint, startCodexConductorHostHolder, type ActiveCodexConductorHolderRecord,
  type CodexConductorHostControllerAdmission, type CodexConductorHostHolder, type CodexConductorNativeWrite, type RetiredCodexConductorHolderRecord } from './codex-conductor-holder.js';
import type { CodexConductorLease, CodexConductorNativeIdle, CodexConductorNativeSettlement, CodexConductorNativeSettlementSource } from './codex-conductor-holder-control.js';
import { codexConductorQuestionReplyFields, type CodexConductorPermitDirectory } from './codex-conductor-operator-permits.js';
import { CodexConductorAcceptedAnswers, codexConductorQuestionPresentation } from './codex-conductor-accepted-answers.js';
import { isObject } from './structured.js';
import type { CodexConductorSidecarResult } from './codex-conductor-sidecar-control.js';
export { runCodexConductorHostBootstrapReceiver } from './codex-conductor-host-receiver.js';

const keyBytes = 32;
const maxDescriptor = 1152 * 1024;
const maxDescriptors = 512;
const args = ['app-server', '--strict-config', '--ignore-project-config', '--listen', 'stdio://'] as const;
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const numberId = z.string().regex(/^\d{1,24}$/u);
const identity = z.string().regex(/^[a-zA-Z0-9_.:-]{1,160}$/u);
const modelSelector = z.string().min(1).max(256).refine(value => Buffer.byteLength(value) <= 256 && value.trim() === value
  && !/[\x00-\x1f\x7f-\x9f\p{Cs}]/u.test(value));
const systemRoots = ['/bin', '/boot', '/dev', '/etc', '/lib', '/lib64', '/mnt', '/proc', '/role', '/run', '/runtime', '/sbin', '/sys', '/usr'];
const path = z.string().max(4096).refine(value => value !== '/' && !value.endsWith('/') && isAbsolute(value) && normalize(value) === value
  && !/[\x00-\x1f\x7f\p{Cs}]/u.test(value));
const inode = z.object({ device: numberId, inode: numberId }).strict();
const directory = inode.extend({ path, uid: z.number().int().nonnegative().safe() }).strict();
const file = inode.extend({ path, sha256: digest }).strict();
const placeId = z.string().min(1).max(4096).refine(value => Buffer.byteLength(value) <= 4096 && !/[\x00-\x1f\x7f\p{Cs}]/u.test(value));
const scopeSchema = z.object({ instanceId: identity.optional(), ownerAgentId: identity, placeId, projectId: identity, holderId: identity, generation: identity }).strict();
const sandboxTransitionSelection = z.object({ previousPolicySha256: digest, nextPolicySha256: digest,
  holderId: identity, restoreGeneration: identity }).strict();
const selection = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('start'), model: modelSelector, modelProvider: identity, developerInstructions: z.string().min(1).max(16_384).refine(value => Buffer.byteLength(value) <= 16_384 && !/[\x00\p{Cs}]/u.test(value)) }).strict(),
  z.object({ kind: z.literal('resume'), threadId: identity, handoff: codexConductorColdHandoffSchema.optional(),
    sandboxTransition: sandboxTransitionSelection.optional() }).strict(),
]);
const descriptorSchema = z.object({ schema: z.literal('rac-codex-conductor-host-bootstrap/v1'), scope: scopeSchema,
  holderDirectory: directory, permitDirectory: directory,
  containment: z.object({ program: file, helper: file.optional(), config: file, requirements: file, egress: file,
    certificateAuthority: file.optional(), modelCatalog: file.optional(), sandboxTransition: file.optional(), cwd: directory, homeSource: directory,
    tempSource: directory, credentialDirectory: directory.optional(), readOnlyPaths: z.array(path).max(128), hiddenPaths: z.array(path).max(128),
    network: z.enum(['host-managed-provider', 'private-fixture']) }).strict(),
  qualification: z.object({ evidenceSha256: digest, policySha256: digest, accountDigest: digest, catalogSha256: digest,
    externalPolicySources: z.object({ packagedPolicySha256: digest,
      cloud: z.object({ kind: z.enum(['verified-empty', 'verified-pinned']), sourceSha256: digest }).strict() }).strict().optional() }).strict(),
  selection, approvedCatalog: z.array(z.unknown()).max(128),
  roleLaunch: z.object({ policy: z.unknown().transform((value, context) => {
    const source = readCodexConductorPolicySource(value);
    // parsing data never confers a compiler brand or authorizes a path
    if (source === undefined) { context.addIssue({ code: z.ZodIssueCode.custom, message: 'Conductor policy source unavailable' }); return z.NEVER; }
    return source;
  }), featureInventory: z.string().min(1).max(128 * 1024), providerOrigins: z.array(z.string().max(2048)).min(1).max(32),
  toolMode: z.enum(['direct', 'code-mode-only']), model: modelSelector, effort: modelSelector.nullable(),
  expected: z.object({ ephemeral: z.literal(false), environments: z.array(z.object({ environmentId: z.literal('local'), cwd: path,
    runtimeWorkspaceRoots: z.array(path).max(32) }).strict()).max(1), runtimeWorkspaceRoots: z.array(path).max(32),
    instructionSources: z.array(path).max(32) }).strict().optional() }).strict().optional() }).strict();

export type CodexConductorBootstrapDescriptor = Readonly<z.infer<typeof descriptorSchema>>;
export type CodexConductorSandboxTransitionSelection = Readonly<z.infer<typeof sandboxTransitionSelection>>;
declare const publicationBrand: unique symbol;
export type CodexConductorBootstrapPublication = Readonly<{ [publicationBrand]: never }>;
export type CodexConductorBootstrapLocationProof = Readonly<{
  /** independently prove the exact private location against every active native/model view, including a predecessor */
  current(): boolean;
}>;
export type CodexConductorBootstrapPreparation = Readonly<{
  descriptor: CodexConductorBootstrapDescriptor;
  directory: CodexConductorPermitDirectory;
  derivedKey: Buffer;
  /** independent parent decision secret, never derived from or exposed as the controller key */
  answerKey: Buffer;
  /** trusted kernel/model-view observer, not a serialized marker or caller assertion */
  proveLocation(binding: CodexConductorHostBootstrapBinding, directory: CodexConductorPermitDirectory):
    CodexConductorBootstrapLocationProof | undefined | Promise<CodexConductorBootstrapLocationProof | undefined>;
}>;
export type CodexConductorHostBootstrapBinding = Readonly<{ descriptor: CodexConductorBootstrapDescriptor; descriptorSha256: string }>;
export type CodexConductorHostBootstrapAdmission = Readonly<{
  /** external admission must verify the exact qualification, sources and selected generation */
  prepared(binding: CodexConductorHostBootstrapBinding, prepared: CodexConductorPrepared): boolean | Promise<boolean>;
  /** final synchronous preboot approval after kernel containment checks */
  release(binding: CodexConductorHostBootstrapBinding, prepared: CodexConductorPrepared): boolean;
  observation(holder: ActiveCodexConductorHolderRecord, lease?: CodexConductorLease): boolean;
  activation(holder: ActiveCodexConductorHolderRecord, lease: CodexConductorLease, cut: number): boolean;
  /** attest the accepted rac process independently of its hmac or a serialized controller label */
  controllerPeer(socket: Socket, holder: ActiveCodexConductorHolderRecord, signal: AbortSignal): CodexConductorControlPeer | undefined | Promise<CodexConductorControlPeer | undefined>;
  controllerAdmission: CodexConductorHostControllerAdmission;
  /** retain the shared admission lock through the actual synchronous native enqueue */
  nativeWrite(request: CodexConductorNativeWrite, enqueue: () => undefined): boolean;
  /** bind the exact local native control without trusting a serialized receipt or callback assertion */
  settlementSource(source: CodexConductorNativeSettlementSource): undefined;
  nativeSettlement(holder: ActiveCodexConductorHolderRecord, proof: CodexConductorNativeSettlement): boolean;
  /** optional when testing boot metadata without protected sidecar authority */
  sidecar?(holder: ActiveCodexConductorHolderRecord, request: CodexConductorHostSidecarRequest): Promise<CodexConductorSidecarResult>;
  /** root-owned terminal path only; controller detach never calls this */
  stopSidecars?(): Promise<boolean>;
  retirement(holder: ActiveCodexConductorHolderRecord, observation: unknown, idle?: CodexConductorNativeIdle): boolean;
  revoke(lease: CodexConductorLease): undefined;
}>;
export type CodexConductorHostBootstrapOptions = Readonly<{
  source: CodexConductorBootstrapPublication;
  /** trusted in-process factory; bootstrap bytes are never a verifier or authority */
  qualify?(binding: CodexConductorHostBootstrapBinding): CodexConductorHostBootstrapAdmission | undefined | Promise<CodexConductorHostBootstrapAdmission | undefined>;
  /** exact owner shutdown only; never forwarded to a different holder or native pid */
  signal?: AbortSignal;
}>;
export type CodexConductorHostBootstrap = Readonly<{
  path: string;
  observe(): ActiveCodexConductorHolderRecord | undefined;
  nativeIdle(): CodexConductorNativeIdle | undefined;
  retire(observation: unknown): Promise<RetiredCodexConductorHolderRecord | undefined>;
  waitForExit(): Promise<RetiredCodexConductorHolderRecord>;
}>;
export type CodexConductorHostBootstrapOutcome = Readonly<{ ok: true; host: CodexConductorHostBootstrap }
  | { ok: false; reason: 'missing-admission' | 'bootstrap-refused' | 'startup-refused' }>;
type Expected = { path: string; device: string; inode: string };
type Pin = { fd: number; named: Expected; directory: boolean; stamp?: string };

type Publication = { binding: CodexConductorHostBootstrapBinding; directory: CodexConductorPermitDirectory; proof: CodexConductorBootstrapLocationProof; key: Buffer; answerKey: Buffer };
const publications = new WeakMap<CodexConductorBootstrapPublication, Publication>();

// compare an actual kernel dev/inode pair rather than the selector strings
function same(entry: { dev: bigint; ino: bigint }, expected: { device: string; inode: string }): boolean {
  return String(entry.dev) === expected.device && String(entry.ino) === expected.inode;
}

// retain content-mutation evidence without repeatedly hashing the running executable
function fileStamp(entry: { dev: bigint; ino: bigint; uid: bigint; mode: bigint; nlink: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }): string {
  return [entry.dev, entry.ino, entry.uid, entry.mode, entry.nlink, entry.size, entry.mtimeNs, entry.ctimeNs].join(':');
}

// forbid aliases and borrowed directories; never chmod an existing object
function checkPin(pin: Pin): void {
  const opened = fstatSync(pin.fd, { bigint: true });
  const named = lstatSync(pin.named.path, { bigint: true });
  // same-inode edits must withdraw admission just like replacement or aliasing
  if (realpathSync(pin.named.path) !== pin.named.path || !same(opened, pin.named) || !same(named, pin.named)
    || (pin.directory ? !opened.isDirectory() || !named.isDirectory()
      : !opened.isFile() || !named.isFile() || pin.stamp !== fileStamp(opened) || pin.stamp !== fileStamp(named))) throw new Error('Conductor source changed');
}

// pin the expected source, not a path discovered from bootstrap labels
function pin(named: Expected, directory: boolean): Pin {
  const before = lstatSync(named.path, { bigint: true });
  // reject device nodes, pipes and aliases before any open as well as after it
  if (!same(before, named) || realpathSync(named.path) !== named.path
    || (directory ? !before.isDirectory() : !before.isFile())) throw new Error('Conductor source unavailable');
  const fd = openSync(named.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (directory ? constants.O_DIRECTORY : 0));
  const value = { fd, named, directory, ...(directory ? {} : { stamp: fileStamp(before) }) };
  try { checkPin(value); return value; }
  catch (error) { closeSync(fd); throw error; }
}

// only the source coordination files require the exact owner-private directory mode
function privateDirectory(value: CodexConductorPermitDirectory, fd: number): void {
  const stat = fstatSync(fd, { bigint: true });
  if (value.uid !== process.getuid?.() || Number(stat.uid) !== value.uid || (stat.mode & 0o7777n) !== 0o700n) {
    throw new Error('Conductor private directory unavailable');
  }
}

// freeze an externally admitted descriptor down to nested catalog properties
function freeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

// refuse a key custody location mapped through any proposed role or host control source
function overlaps(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

// check the exact private inode and trusted model-view proof on each handoff boundary
function locationCurrent(location: CodexConductorPermitDirectory, proof?: CodexConductorBootstrapLocationProof): boolean {
  try {
    const opened = pin(location, true);
    try {
      privateDirectory(location, opened.fd);
      // an independently observed predecessor can invalidate an otherwise private pathname
      if (proof !== undefined && proof.current() !== true) return false;
      checkPin(opened);
      privateDirectory(location, opened.fd);
      return true;
    } finally { closeSync(opened.fd); }
  } catch { return false; }
}

/** canonicalize public inputs only; this binding grants no source or launch authority */
export function bindCodexConductorHostBootstrapDescriptor(input: unknown): CodexConductorHostBootstrapBinding {
  try {
    const descriptor = descriptorSchema.parse(input);
    const value = descriptor.containment;
    const transition = value.sandboxTransition;
    const selected = descriptor.selection;
    const request = selected.kind === 'resume' ? selected.sandboxTransition : undefined;
    // an unpaired fd or resume echo cannot authorize a transition
    if ((transition === undefined) !== (request === undefined)) throw new Error('Conductor bootstrap unavailable');
    // a transition capability belongs only to a productive cold resume
    if (transition !== undefined && request !== undefined && (selected.kind !== 'resume' || selected.handoff === undefined
      || selected.handoff.threadId !== selected.threadId || descriptor.roleLaunch?.effort == null
      || request.holderId !== descriptor.scope.holderId || request.restoreGeneration !== selected.handoff.restoreGeneration
      || request.previousPolicySha256 === request.nextPolicySha256 || request.nextPolicySha256 !== descriptor.qualification.policySha256
      || value.network !== 'host-managed-provider'
      || [...systemRoots, descriptor.holderDirectory.path, descriptor.permitDirectory.path, value.cwd.path,
        value.homeSource.path, value.tempSource.path, value.credentialDirectory?.path, value.program.path, value.helper?.path,
        value.config.path, value.requirements.path, value.egress.path, value.modelCatalog?.path, value.certificateAuthority?.path]
        .some(root => root !== undefined && overlaps(transition.path, root)))) throw new Error('Conductor bootstrap unavailable');
    // validate the data-only catalog before any unknown object is serialized
    if (codexConductorCatalogFingerprint(descriptor.approvedCatalog) !== descriptor.qualification.catalogSha256) throw new Error('Conductor bootstrap unavailable');
    const encoded = JSON.stringify(descriptor);
    // the same bounded canonical bytes identify parent admission and the sealed receiver
    if (Buffer.byteLength(encoded) > maxDescriptor) throw new Error('Conductor bootstrap unavailable');
    return freeze({ descriptor: descriptorSchema.parse(JSON.parse(encoded)), descriptorSha256: createHash('sha256').update(encoded).digest('hex') });
  } catch { throw new Error('Conductor bootstrap unavailable'); }
}

/** mint only a process-local one-use handoff; no descriptor or key is ever published to a pathname */
export async function prepareCodexConductorHostBootstrap(input: CodexConductorBootstrapPreparation): Promise<CodexConductorBootstrapPublication | undefined> {
  try {
    const location = Object.freeze(directory.parse(input.directory));
    const binding = bindCodexConductorHostBootstrapDescriptor(input.descriptor);
    const descriptor = binding.descriptor;
    const borrowedKey = input.derivedKey;
    const borrowedAnswerKey = input.answerKey;
    const value = descriptor.containment;
    // fixed disjointness is required even when a trusted verifier is supplied
    const excluded = [...systemRoots, value.cwd.path, value.homeSource.path, value.tempSource.path, value.credentialDirectory?.path,
      descriptor.holderDirectory.path, descriptor.permitDirectory.path, value.program.path, value.config.path, value.requirements.path,
      value.egress.path, value.modelCatalog?.path, value.certificateAuthority?.path, value.helper?.path, value.sandboxTransition?.path,
      ...value.readOnlyPaths, ...value.hiddenPaths];
    if (excluded.some(root => root !== undefined && overlaps(location.path, root)) || !locationCurrent(location)
      || typeof input.proveLocation !== 'function' || !Buffer.isBuffer(borrowedKey) || borrowedKey.length !== keyBytes
      || !Buffer.isBuffer(borrowedAnswerKey) || borrowedAnswerKey.length !== keyBytes || borrowedAnswerKey.equals(borrowedKey)
      || codexConductorCatalogFingerprint(descriptor.approvedCatalog) !== descriptor.qualification.catalogSha256) return undefined;
    // do not copy even one key byte until the independent proof and local inode agree
    const observed = await input.proveLocation(binding, location);
    if (observed == null || typeof observed.current !== 'function') return undefined;
    const proof = Object.freeze({ current: observed.current.bind(observed) });
    if (!locationCurrent(location, proof) || !Buffer.isBuffer(borrowedKey) || borrowedKey.length !== keyBytes
      || !Buffer.isBuffer(borrowedAnswerKey) || borrowedAnswerKey.length !== keyBytes || borrowedAnswerKey.equals(borrowedKey)) return undefined;
    const publication = Object.freeze(Object.create(null) as CodexConductorBootstrapPublication);
    publications.set(publication, { binding, directory: location, proof, key: Buffer.from(borrowedKey), answerKey: Buffer.from(borrowedAnswerKey) });
    return publication;
  } catch { return undefined; }
}

// destroy abandoned custody without contacting a process or a filesystem path
export function cancelCodexConductorHostBootstrap(source: CodexConductorBootstrapPublication): void {
  const publication = publications.get(source);
  publications.delete(source);
  publication?.key.fill(0);
  publication?.answerKey.fill(0);
}

// consume the exact opaque object before any child launch or external admission
function consume(source: CodexConductorBootstrapPublication): Publication {
  const publication = publications.get(source);
  publications.delete(source);
  if (publication === undefined) throw new Error('Conductor bootstrap publication unavailable');
  // stale custody never reaches the native holder, even if its key was valid before
  if (!locationCurrent(publication.directory, publication.proof)) {
    publication.key.fill(0);
    publication.answerKey.fill(0);
    throw new Error('Conductor bootstrap publication unavailable');
  }
  return publication;
}

// project only the reviewed fixed no-login launch and typed frozen file descriptors
function containment(value: CodexConductorBootstrapDescriptor['containment']): CodexConductorContainmentSpec {
  const file = (input: Expected & { sha256: string }) => ({ path: input.path, sha256: input.sha256 });
  return { program: file(value.program), config: file(value.config), requirements: file(value.requirements), egress: file(value.egress),
    ...(value.helper === undefined ? {} : { helper: file(value.helper) }),
    ...(value.certificateAuthority === undefined ? {} : { certificateAuthority: file(value.certificateAuthority) }),
    ...(value.modelCatalog === undefined ? {} : { modelCatalog: file(value.modelCatalog) }),
    ...(value.sandboxTransition === undefined ? {} : { sandboxTransition: value.sandboxTransition }),
    ...(value.credentialDirectory === undefined ? {} : { credentialDirectory: value.credentialDirectory.path,
      credentialDirectoryIdentity: { device: value.credentialDirectory.device, inode: value.credentialDirectory.inode, uid: value.credentialDirectory.uid } }),
    cwd: value.cwd.path, homeSource: value.homeSource.path, tempSource: value.tempSource.path,
    network: value.network, readOnlyPaths: value.readOnlyPaths, hiddenPaths: value.hiddenPaths, args };
}

// the role's full declaration set, not a name-only grant, remains authoritative
function tools(value: readonly unknown[]): Readonly<{ name: string; namespace?: string }>[] {
  return value.flatMap(entry => {
    if (!isObject(entry) || typeof entry.name !== 'string') throw new Error('Conductor catalog unavailable');
    if (entry.type === 'function') return [{ name: entry.name }];
    if (entry.type !== 'namespace' || !Array.isArray(entry.tools)) throw new Error('Conductor catalog unavailable');
    const namespace = entry.name;
    return entry.tools.map(member => {
      if (!isObject(member) || typeof member.name !== 'string') throw new Error('Conductor catalog unavailable');
      return { name: member.name, namespace };
    });
  });
}

// compare the currently adopted kernel birth without trusting a metadata label
function birthCurrent(expected: CodexConductorBirth): boolean {
  // the app-server PID and its own start time/boot id are bound at preparation
  const stat = lstatSync(`/proc/${expected.pid}`, { bigint: true });
  if (!stat.isDirectory()) return false;
  const fd = openSync(`/proc/${expected.pid}/stat`, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const bytes = Buffer.alloc(4096);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    const text = bytes.subarray(0, count).toString('utf8');
    const closing = text.lastIndexOf(')');
    const fields = text.slice(closing + 2).split(' ');
    return count < bytes.length && closing > 0 && fields[0] !== 'Z' && fields[19] === expected.startTime
      && readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() === expected.bootId;
  } finally { closeSync(fd); }
}

// prove only the exact externally pinned credential directory descriptor without reading credentials
function holdsCredential(pid: number, expected: Expected): boolean {
  const dir = opendirSync(`/proc/${pid}/fd`);
  let count = 0;
  let matches = 0;
  try {
    // native may close unrelated descriptors during observation
    for (let fd = dir.readSync(); fd !== null; fd = dir.readSync()) {
      if (++count > maxDescriptors || !/^\d+$/u.test(fd.name)) return false;
      try {
        const target = statSync(`/proc/${pid}/fd/${fd.name}`, { bigint: true });
        if (target.isDirectory() && same(target, expected)) matches++;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false; }
    }
    return matches === 1;
  } finally { dir.closeSync(); }
}

// match the already verified containment staging receipts to the bootstrap's frozen inputs
function preparedMatches(value: CodexConductorBootstrapDescriptor['containment'], prepared: CodexConductorPrepared): boolean {
  return prepared.programSha256 === value.program.sha256 && prepared.configSha256 === value.config.sha256
    && prepared.requirementsSha256 === value.requirements.sha256 && prepared.egressSha256 === value.egress.sha256
    && prepared.helperSha256 === value.helper?.sha256 && prepared.certificateAuthoritySha256 === value.certificateAuthority?.sha256
    && prepared.modelCatalogSha256 === value.modelCatalog?.sha256
    && prepared.sandboxTransitionSha256 === value.sandboxTransition?.sha256 && prepared.network === value.network;
}

// match actual guest destinations to pinned host sources and reject host-private aliases
function guestMatches(descriptor: CodexConductorBootstrapDescriptor, bootstrap: CodexConductorPermitDirectory, birth: CodexConductorBirth): boolean {
  if (!birthCurrent(birth)) return false;
  const root = `/proc/${birth.pid}/root`;
  const value = descriptor.containment;
  // only the workspace and home are bound to their exact source inodes
  for (const [target, source] of [[value.cwd.path, value.cwd], ['/role/home', value.homeSource]] as const) {
    const bound = statSync(`${root}${target}`, { bigint: true });
    if (!bound.isDirectory() || !same(bound, source)) return false;
  }
  // active scratch is a bounded private mount, not a bind of the durable backing stub
  if (!codexConductorPrivateTempCurrent(birth.pid, value.tempSource)) return false;
  // bootstrap/permit credentials and state may not be exposed at their real host names
  for (const source of [bootstrap, descriptor.holderDirectory, descriptor.permitDirectory, value.credentialDirectory]) {
    if (source === undefined) continue;
    try { if (same(statSync(`${root}${source.path}`, { bigint: true }), source)) return false; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false; }
  }
  // the private transition has no ordinary filename in the guest
  if (value.sandboxTransition !== undefined) {
    try {
      lstatSync(`${root}${value.sandboxTransition.path}`, { bigint: true });
      return false;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false; }
  }
  return (value.credentialDirectory === undefined || holdsCredential(birth.pid, value.credentialDirectory)) && birthCurrent(birth);
}

// reject an unimplemented production admission backend rather than falling back to callbacks that say yes
function qualified(value: CodexConductorHostBootstrapAdmission | undefined): value is CodexConductorHostBootstrapAdmission {
  return value != null && [value.prepared, value.release, value.observation, value.activation, value.controllerPeer, value.nativeWrite,
    value.retirement, value.revoke, value.settlementSource, value.nativeSettlement,
    value.controllerAdmission?.observe, value.controllerAdmission?.activate, value.controllerAdmission?.detach].every(fn => typeof fn === 'function');
}

/** host-only sealed bootstrap; no exported CLI or registry admission is created here */
export async function startCodexConductorHostBootstrap(options: CodexConductorHostBootstrapOptions): Promise<CodexConductorHostBootstrapOutcome> {
  if (typeof options.qualify !== 'function') return { ok: false, reason: 'missing-admission' };
  let captured: ReturnType<typeof consume>;
  try { captured = consume(options.source); }
  catch { return { ok: false, reason: 'bootstrap-refused' }; }
  const { binding, key, answerKey, directory: bootstrap } = captured;
  const { descriptor } = binding;
  const value = descriptor.containment;
  const pins: Pin[] = [];
  const privatePins = new Map<Pin, CodexConductorPermitDirectory>();
  let answers: CodexConductorAcceptedAnswers | undefined;
  let retained: CodexConductorHostHolder | undefined;
  let disposed = false;
  let authorized = true;

  // discard all in-memory authority before closing retained observations
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    authorized = false;
    options.signal?.removeEventListener('abort', stopOnSignal);
    answers?.close();
    answerKey.fill(0);
    for (const source of pins.splice(0)) closeSync(source.fd);
    privatePins.clear();
  };

  // exact object retirement works even after evidence or callback authority has been revoked
  const stopOnSignal = (): void => {
    authorized = false;
    if (retained !== undefined) void retained.stop().then(dispose, dispose);
  };

  // path and mode checks are deliberate on each privileged boundary
  const sourcesCurrent = (): boolean => {
    if (!authorized || disposed || options.signal?.aborted) return false;
    try {
      for (const source of pins) {
        checkPin(source);
        const expected = privatePins.get(source);
        if (expected !== undefined) privateDirectory(expected, source.fd);
      }
      return true;
    } catch { return false; }
  };

  try {
    options.signal?.addEventListener('abort', stopOnSignal, { once: true });
    if (!sourcesCurrent()) throw new Error('Conductor bootstrap unavailable');
    const dirs = [descriptor.holderDirectory, descriptor.permitDirectory, value.cwd, value.homeSource, value.tempSource,
      ...(value.credentialDirectory === undefined ? [] : [value.credentialDirectory])];
    // private control sources cannot alias the projected workspace or each other
    if (new Set(dirs.map(dir => `${dir.device}:${dir.inode}`)).size !== dirs.length
      || dirs.some(dir => dir.device === bootstrap.device && dir.inode === bootstrap.inode)) throw new Error('Conductor bootstrap source alias');
    // no projected role-storage alias may contain control, permit or bootstrap files
    const controls = [bootstrap, descriptor.holderDirectory, descriptor.permitDirectory];
    const projected = [value.homeSource, value.tempSource, value.credentialDirectory];
    if (controls.some(control => projected.some(source => source !== undefined
      && (control.path.startsWith(`${source.path}/`) || source.path.startsWith(`${control.path}/`))))) throw new Error('Conductor control projection unavailable');
    for (const source of dirs) {
      const retained = pin(source, true);
      pins.push(retained);
      // only the selected workspace may have non-private authorized permissions
      if (source !== value.cwd) {
        privateDirectory(source, retained.fd);
        privatePins.set(retained, source);
      }
    }
    const files = [value.program, value.config, value.requirements, value.egress, value.helper, value.certificateAuthority, value.modelCatalog];
    // containment separately hashes these exact frozen input bytes
    for (const source of files) {
      if (source !== undefined) pins.push(pin(source, false));
    }
    // the transition source requires exact ownership and mode beyond a normal pinned file
    if (value.sandboxTransition !== undefined) {
      const source = pin(value.sandboxTransition, false);
      pins.push(source);
      const stat = fstatSync(source.fd, { bigint: true });
      // the baseline stamp also retains these facts on every later source check
      if (Number(stat.uid) !== process.getuid?.() || (stat.mode & 0o7777n) !== 0o600n || stat.nlink !== 1n) throw new Error('Conductor transition source unavailable');
    }
    const admission = await options.qualify(binding);
    if (!qualified(admission)) { dispose(); return { ok: false, reason: 'missing-admission' }; }
    if (!sourcesCurrent() || !locationCurrent(bootstrap, captured.proof)) throw new Error('Conductor bootstrap unavailable');
    // the application instance binds admission but is not part of a native question presentation
    const { instanceId: _instanceId, ...scope } = descriptor.scope;

    // guard exact source and native guest evidence at each synchronous boundary
    const view = (birth: CodexConductorBirth): boolean => {
      try { return sourcesCurrent() && guestMatches(descriptor, bootstrap, birth); } catch { return false; }
    };
    const staged = (prepared: CodexConductorPrepared): boolean => locationCurrent(bootstrap, captured.proof)
      && preparedMatches(value, prepared) && view(prepared.init.birth);
    const live = (holder: ActiveCodexConductorHolderRecord): boolean => holder.holderId === scope.holderId && holder.generation === scope.generation
      && holder.catalogSha256 === descriptor.qualification.catalogSha256 && preparedMatches(value, holder.prepared) && view(holder.active.birth);
    const selected = descriptor.selection;
    const control = selected.kind === 'resume'
      ? { selection: { method: 'thread/resume' as const, params: { threadId: selected.threadId, contextRefreshSource: codexConductorContextSource,
        ...(selected.sandboxTransition === undefined ? {} : { racSandboxTransition: selected.sandboxTransition }) } },
        approvedResume: { threadId: selected.threadId, catalogSha256: descriptor.qualification.catalogSha256 },
        ...(selected.handoff === undefined ? {} : { coldRestore: { generation: selected.handoff.restoreGeneration,
          checkpointSha256: selected.handoff.checkpointSha256 } }) }
      : { selection: { method: 'thread/start' as const, params: { cwd: value.cwd.path, permissions: 'rac-conductor', approvalPolicy: 'never',
        contextRefreshSource: codexConductorContextSource, model: selected.model, modelProvider: selected.modelProvider,
        developerInstructions: selected.developerInstructions, dynamicTools: descriptor.approvedCatalog } } };

    const started = startCodexConductorHostHolder({
      directory: descriptor.holderDirectory.path, containment: containment(value),
      // the actual factory owns observer, transfer and activation decisions
      controllerAdmission: admission.controllerAdmission,
      control: { holderId: scope.holderId, generation: scope.generation, key, ...control, approvedCatalog: descriptor.approvedCatalog, toolCatalog: tools(descriptor.approvedCatalog) },
      // the factory captures only the opaque source belonging to the actual control about to own native
      nativeSettlementSource(source) { return admission.settlementSource(source); },
      // native success observations are never accepted from the controller socket
      nativeSettlement(holder, proof) { return live(holder) && admission.nativeSettlement(holder, proof) === true && live(holder); },
      ...(admission.sidecar === undefined ? {} : {
        // verify the actual immutable bootstrap and native source around each sidecar invocation
        async sidecar(holder, request) {
          if (!live(holder) || !request.current()) return { kind: 'unknown' } as const;
          const result = await admission.sidecar!(holder, request);
          return live(holder) && request.current() ? result : { kind: 'unknown' } as const;
        },
      }),
      ...(admission.stopSidecars === undefined ? {} : { stopSidecars: () => admission.stopSidecars!() }),
      // no challenge or replay can precede an independently measured accepted controller
      async attestPeer(socket, signal) {
        const holder = retained?.observe();
        // a guessed early connection cannot adopt a not-yet-published native holder
        if (holder === undefined || signal.aborted || !live(holder)) return undefined;
        const proof = await admission.controllerPeer(socket, holder, signal);
        // delayed proof cannot revive a retired or changed physical generation
        if (proof === undefined || typeof proof.current !== 'function' || signal.aborted || !live(holder) || proof.current() !== true) return undefined;
        // wrapping or copying this token would lose its actual kernel peer identity
        return proof;
      },
      // actual preboot source/credential receipts gate both staged admission and the final release byte
      async admitPrepared(prepared) {
        // create the verifier only for the actual paused native birth and never grant browser minting
        if (answers !== undefined || !staged(prepared)) return false;
        answers = new CodexConductorAcceptedAnswers(descriptor.permitDirectory, answerKey, { ...scope, native: prepared.init.birth });
        answerKey.fill(0);
        return await admission.prepared(binding, prepared) === true && staged(prepared);
      },
      admitRelease(prepared) { return staged(prepared) && admission.release(binding, prepared) === true && staged(prepared); },
      admitObservation(lease, holder) { return live(holder) && admission.observation(holder, lease) === true && live(holder); },
      admitActivation(lease, cut, holder) { return live(holder) && admission.activation(holder, lease, cut) === true && live(holder); },
      // the trusted factory keeps cross-process revocation and this exact enqueue in one lock
      withAdmittedNativeWrite(request, enqueue) {
        if (!live(request.holder)) return false;
        const admitted = admission.nativeWrite(request, () => {
          // recheck actual source and guest identities inside the shared admission transaction
          if (!live(request.holder)) throw new Error('Conductor native write refused');
          return enqueue();
        });
        return admitted === true && live(request.holder);
      },
      confirmQuestion(request, answer, lease, projection) {
        const holder = retained?.observe();
        // preserve native own keys while rejecting a widened or partial answer body
        const fields = codexConductorQuestionReplyFields(answer);
        // reconstruct provenance from this host's live callback and activation cut, not browser data
        if (holder === undefined || !live(holder) || answers === undefined || fields === undefined) return false;
        const display = { ...scope, native: holder.active.birth, epoch: lease.epoch, cut: projection.cut, frame: projection.frame };
        const questionId = codexConductorQuestionPresentation(display, request);
        // only a durable parent acceptance can produce a single-use physical dispatch
        return questionId !== undefined && answers.consumeDispatch({ ...display, questionId }, request, fields, () => live(holder));
      },
      // only a fresh native readback counts; older candidates that omit it remain held
      readRestoredCatalog({ holder, nativeResult }) { return live(holder) && Object.hasOwn(nativeResult, 'restoredDynamicTools') ? nativeResult.restoredDynamicTools : undefined; },
      revoke: lease => admission.revoke(lease),
    });
    // holder copies the controller key synchronously before reaching its first staging await
    key.fill(0);
    retained = await started;
    const host = retained;
    const original = host.observe();
    if (original === undefined || !live(original)) { await host.stop(); throw new Error('Conductor startup unavailable'); }
    void host.waitForExit().then(dispose, dispose);
    return { ok: true, host: Object.freeze({
      path: host.path,
      // live diagnostics are gated separately from possession of a valid data record
      observe() {
        try {
          const holder = host.observe();
          return holder !== undefined && live(holder) && admission.observation(holder) === true && live(holder) ? holder : undefined;
        } catch { return undefined; }
      },
      // report only the still-owned physical control's idle observation
      nativeIdle: () => disposed ? undefined : host.nativeIdle(),
      async retire(observation: unknown) {
        // only the already-owned physical object may be stopped
        try { if (disposed || admission.retirement(original, observation, host.nativeIdle()) !== true) return undefined; }
        catch { return undefined; }
        authorized = false;
        try { return await host.stop(); } catch { return undefined; } finally { dispose(); }
      },
      waitForExit: () => host.waitForExit(),
    }) };
  } catch {
    // failures expose no credentials, descriptor text, arbitrary path or provider diagnostics
    if (retained !== undefined) await retained.stop().catch(() => undefined);
    dispose();
    return { ok: false, reason: 'startup-refused' };
  } finally { key.fill(0); answerKey.fill(0); }
}
