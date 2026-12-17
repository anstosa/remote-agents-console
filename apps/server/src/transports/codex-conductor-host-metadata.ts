import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, opendirSync, readSync, readFileSync,
  realpathSync, rmdirSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { codexConductorLaunchPolicyDigest, compileCodexConductorLaunch } from '../adapters/codex-conductor-launch.js';
import { compileCodexConductorPolicySource, readCodexConductorPolicySource } from '../adapters/codex-conductor-policy.js';
import { codexConductorCachedReadback, codexConductorContextSource } from './codex-conductor-context.js';
import { prepareCodexConductorContainment, type CodexConductorBirth, type CodexConductorContainment, type CodexConductorPrepared } from './codex-conductor-containment.js';
import { captureCodexConductorHostSources, isCodexConductorHostSources, type CodexConductorHostSourceExpectation } from './codex-conductor-host-sources.js';
import { codexConductorCatalogFingerprint, codexConductorCatalogMaximumBytes } from './codex-conductor-holder.js';
import type { CodexConductorPermitDirectory } from './codex-conductor-operator-permits.js';
import { codexConductorCachedMetadataSchema, codexConductorCatalogReadbackMaximumBytes, verifyCodexConductorCachedMetadata } from './codex-conductor-readback.js';
import { readCodexConductorRuntimeCredentialGeneration } from './codex-conductor-runtime-receipts.js';
import { runCodexConductorTargetProbe } from './codex-conductor-target-probe.js';
import { parseCodexRpcLine } from './codex.js';
import { isObject } from './structured.js';

export const codexConductorHostMetadataSchema = 'rac-codex-conductor-host-metadata/v1';
const unavailable = 'Conductor sealed metadata unavailable';
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const directoryFlags = flags | constants.O_DIRECTORY;
const descriptorLimit = 1152 * 1024;
const artifactLimit = 512 * 1024;
const rpcLimit = 256 * 1024;
const profile = 'rac-conductor';
const args = ['app-server', '--strict-config', '--ignore-project-config', '--listen', 'stdio://'] as const;
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const decimal = z.string().regex(/^(?:0|[1-9]\d{0,23})$/u);
const nonce = z.string().uuid();
const identifier = z.string().regex(/^[a-zA-Z0-9_.:-]{1,160}$/u);
const coordinates = z.object({ device: decimal, inode: decimal }).strict();
const birth = z.object({ pid: z.number().int().min(2).max(0x7fff_ffff), startTime: decimal, bootId: nonce }).strict();
const path = z.string().refine(value => isAbsolute(value) && normalize(value) === value && value !== '/' && !value.endsWith('/')
  && Buffer.byteLength(value) <= 4096 && !/[\x00-\x1f\x7f\p{Cs}]/u.test(value));
const dir = coordinates.extend({ path, uid: z.number().int().nonnegative().safe() }).strict();
const file = coordinates.extend({ path, sha256: digest }).strict();
const providerOrigin = z.enum(['https://chatgpt.com:443', 'https://auth.openai.com:443', 'wss://chatgpt.com:443']);
const descriptorSchema = z.object({ schema: z.literal(codexConductorHostMetadataSchema),
  allocation: dir, bootstrap: dir, inputs: dir,
  approvedCatalog: z.array(z.unknown()).max(128).optional(),
  containment: z.object({ program: file, helper: file.optional(), config: file, requirements: file, egress: file, cwd: dir,
    homeSource: dir, tempSource: dir, credentialDirectory: dir, readOnlyPaths: z.array(path).max(128), hiddenPaths: z.array(path).max(128) }).strict(),
  roleLaunch: z.object({ policy: z.unknown().transform((value, context) => {
    const parsed = readCodexConductorPolicySource(value);
    // a data projection is not a local compiler capability
    if (parsed === undefined) { context.addIssue({ code: 'custom', message: unavailable }); return z.NEVER; }
    return parsed;
  }), model: identifier, effort: identifier.nullable(), featureInventory: z.string().min(1).max(128 * 1024),
  providerOrigins: z.array(providerOrigin).min(2).max(3), toolMode: z.enum(['direct', 'code-mode-only']),
  expected: z.object({ ephemeral: z.literal(false), environments: z.array(z.object({ environmentId: z.literal('local'), cwd: path,
    runtimeWorkspaceRoots: z.array(path).max(32) }).strict()).max(1), runtimeWorkspaceRoots: z.array(path).max(32),
    instructionSources: z.array(path).max(32) }).strict() }).strict() }).strict();
type Descriptor = z.infer<typeof descriptorSchema>;
export type CodexConductorHostMetadataBinding = Readonly<{ descriptor: Readonly<Descriptor>; descriptorSha256: string }>;
type ArtifactIdentity = Readonly<{ binding: CodexConductorHostMetadataBinding; owner: CodexConductorBirth; nonce: string; key: Buffer }>;
type RunOptions = ArtifactIdentity & Readonly<{ launch: CodexConductorHostSourceExpectation; moduleClosureSha256: string; current(): boolean; signal: AbortSignal }>;
type Pin = Readonly<{ fd: number; directory: CodexConductorPermitDirectory }>;
type Source = z.infer<typeof file>;
type Scope = Descriptor['containment'];
const sources = z.object({ programSha256: digest, helperSha256: digest.nullable(), configSha256: digest, requirementsSha256: digest,
  egressSha256: digest, moduleClosureSha256: digest, localSystemSourcesSha256: digest, policySha256: digest }).strict();
const metadataReceipt = z.object({ schema: z.literal('rac-codex-conductor-host-metadata-receipt/v1'), nonce, descriptorSha256: digest,
  owner: birth, native: birth, monitor: birth, preparedSha256: digest, activeMountsSha256: digest, activeDescriptorsSha256: digest,
  synthetic: z.object({ sha256: digest, resourceSha256: digest, runnerPid: z.number().int().min(2).max(0x7fff_ffff),
    runnerStartTime: decimal, outerNetworkNamespace: z.string().regex(/^net:\[[1-9]\d{0,19}\]$/u) }).strict(),
  sources, observed: codexConductorCachedMetadataSchema }).strict();
export type CodexConductorHostMetadataReceipt = Readonly<z.infer<typeof metadataReceipt>>;
const rpcMethod = z.enum(['initialize', 'account/read', 'model/list', 'thread/start', codexConductorCachedReadback]);
type MetadataMethod = z.infer<typeof rpcMethod>;
const methodPhase = { initialize: 'init', 'account/read': 'account', 'model/list': 'model', 'thread/start': 'select',
  [codexConductorCachedReadback]: 'readback' } as const;
const rpcCode = z.number().int().min(-2147483648).max(2147483647);
const methodToken = z.string().max(128).regex(/^[A-Za-z][A-Za-z0-9]*(?:\/[A-Za-z][A-Za-z0-9]*)*$/u);
const protocolRefusal = z.object({ kind: z.enum(['unexpected-request', 'unexpected-notification', 'response-id', 'invalid-frame',
  'rpc-error', 'stream-closed', 'aborted']), method: methodToken.optional() }).strict();
const metadataFailure = z.object({ schema: z.literal('rac-codex-conductor-host-metadata-failure/v1'), nonce, descriptorSha256: digest,
  owner: birth, native: birth, monitor: birth, moduleClosureSha256: digest,
  phase: z.enum(['init', 'account', 'model', 'select', 'readback', 'cleanup']),
  rpc: z.object({ method: rpcMethod, code: rpcCode }).strict().optional(), protocol: protocolRefusal.optional() }).strict()
  .refine(row => row.rpc === undefined || methodPhase[row.rpc.method] === row.phase);
export type CodexConductorHostMetadataFailure = Readonly<z.infer<typeof metadataFailure>>;
const receiptFilename = 'metadata.json';
const failureFilename = 'metadata-failure.json';
const deliveryFilename = 'metadata-delivered.json';

// retain only canonical json accepted by the bounded schema
function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    // deep freeze data shared with the independently checked receiver
    for (const nested of Object.values(value)) freeze(nested);
    Object.freeze(value);
  }
  return value;
}

// hash only explicit bounded wire or previously verified compiler bytes
function sha(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex'); }

// detect ancestor, descendant and equal paths without substring aliases
function overlaps(a: string, b: string): boolean { return a === b || a.startsWith(b + '/') || b.startsWith(a + '/'); }

/** parse metadata selectors only; no credential, process or effect capability is created here */
export function bindCodexConductorHostMetadataDescriptor(input: unknown): CodexConductorHostMetadataBinding {
  const descriptor = descriptorSchema.parse(input);
  // admit the same schema shape and finite budget as the productive holder
  if (descriptor.approvedCatalog !== undefined) {
    if (Buffer.byteLength(JSON.stringify(descriptor.approvedCatalog)) > codexConductorCatalogMaximumBytes) throw new Error(unavailable);
    codexConductorCatalogFingerprint(descriptor.approvedCatalog);
  }
  const { allocation, bootstrap, inputs, containment: c, roleLaunch } = descriptor;
  const privateDirs = [[bootstrap, 'bootstrap'], [inputs, 'inputs'], [c.homeSource, 'home'], [c.tempSource, 'temp']] as const;
  const privateFiles = [[c.config, 'config'], [c.requirements, 'requirements'], [c.egress, 'egress']] as const;
  const external = [c.cwd, c.credentialDirectory, c.program, c.helper].filter(item => item !== undefined);
  const identities = [allocation, ...privateDirs.map(([entry]) => entry), ...privateFiles.map(([entry]) => entry), ...external];
  const storage = roleLaunch.policy.scope.namespaceStorage;
  // forbid aliases, authority fields, and private rollouts under the real credential or project directory
  if (new Set(identities.map(item => `${item.device}:${item.inode}`)).size !== identities.length
      || privateDirs.some(([entry, name]) => entry.path !== join(allocation.path, name) || entry.uid !== allocation.uid || entry.device !== allocation.device)
      || privateFiles.some(([entry, name]) => entry.path !== join(inputs.path, name) || entry.device !== inputs.device)
      || external.some(entry => overlaps(allocation.path, entry.path))
      || overlaps(c.cwd.path, c.credentialDirectory.path) || roleLaunch.policy.scope.cwd !== c.cwd.path
      || storage?.roleHomeSource !== c.homeSource.path || storage.tempDirectorySource !== c.tempSource.path
      || roleLaunch.toolMode === 'code-mode-only' && c.helper === undefined
      || !roleLaunch.providerOrigins.includes('https://chatgpt.com:443') || !roleLaunch.providerOrigins.includes('https://auth.openai.com:443')
      || new Set(roleLaunch.providerOrigins).size !== roleLaunch.providerOrigins.length) throw new Error(unavailable);
  const encoded = JSON.stringify(descriptor);
  // bytes must fit through the existing sealed channel without a second bootstrap path
  if (Buffer.byteLength(encoded) > descriptorLimit) throw new Error(unavailable);
  return freeze({ descriptor, descriptorSha256: sha(encoded) });
}

// compare exact named and opened identities before any read, write or cleanup
function directoryCurrent(pin: Pin): boolean {
  const named = lstatSync(pin.directory.path, { bigint: true });
  const opened = fstatSync(pin.fd, { bigint: true });
  return opened.isDirectory() && named.isDirectory() && realpathSync(pin.directory.path) === pin.directory.path
    && opened.dev === named.dev && opened.ino === named.ino && String(opened.dev) === pin.directory.device
    && String(opened.ino) === pin.directory.inode && opened.uid === named.uid && Number(opened.uid) === pin.directory.uid
    && pin.directory.uid === process.getuid?.() && (opened.mode & 0o7777n) === 0o700n && opened.mode === named.mode;
}

// pin only the exact private location rather than trusting a receipt path
function openDirectory(directory: CodexConductorPermitDirectory): Pin {
  const fd = openSync(directory.path, directoryFlags);
  const pin = { fd, directory };
  try {
    if (!directoryCurrent(pin)) throw new Error(unavailable);
    return pin;
  } catch (error) { closeSync(fd); throw error; }
}

// read all immutable inputs through durable metadata rather than ambient configuration
function sourceStamp(value: BigIntStats): string {
  return [value.dev, value.ino, value.uid, value.mode, value.nlink, value.size, value.ctimeNs, value.mtimeNs].join(':');
}

// keep each independently nominated executable or compiler input pinned over the entire observation
function filePin(source: Source, bytes?: string): Readonly<{ fd: number; current(): boolean }> {
  const fd = openSync(source.path, flags);
  try {
    const entry = fstatSync(fd, { bigint: true });
    const stamp = sourceStamp(entry);
    // mutable files, path aliases, and unowned compiler data cannot enter the protected boot
    if (!entry.isFile() || entry.nlink !== 1n || String(entry.dev) !== source.device || String(entry.ino) !== source.inode
        || (entry.mode & 0o022n) !== 0n || bytes !== undefined && (Number(entry.uid) !== process.getuid?.() || (entry.mode & 0o7777n) !== 0o600n
          || entry.size !== BigInt(Buffer.byteLength(bytes)) || entry.size > 1024n * 1024n || sha(bytes) !== source.sha256)) throw new Error(unavailable);
    if (bytes !== undefined) {
      const expected = Buffer.from(bytes);
      const observed = Buffer.alloc(expected.length + 1);
      const count = readSync(fd, observed, 0, observed.length, 0);
      if (count !== expected.length || !observed.subarray(0, count).equals(expected)) throw new Error(unavailable);
    }
    const current = () => realpathSync(source.path) === source.path && stamp === sourceStamp(fstatSync(fd, { bigint: true }))
      && stamp === sourceStamp(lstatSync(source.path, { bigint: true }));
    // containment hashes executable bytes and this witness pins the named source identity
    if (!current()) throw new Error(unavailable);
    return { fd, current };
  } catch (error) { closeSync(fd); throw error; }
}

// sign only after the exact bootstrap protocol finishes and distinguish delivery from observation
function artifactMac(identity: ArtifactIdentity, name: string, row: unknown): string {
  if (identity.key.length !== 32) throw new Error(unavailable);
  const { bootstrap } = identity.binding.descriptor;
  return createHmac('sha256', identity.key).update('rac-conductor/host-metadata/v1\0')
    .update(JSON.stringify([name, bootstrap, identity.binding.descriptorSha256, identity.nonce, identity.owner, row])).digest('hex');
}

// immutable names commit only after file and retained parent descriptor fsync
function publish(identity: ArtifactIdentity, name: string, row: unknown): void {
  const pin = openDirectory(identity.binding.descriptor.bootstrap);
  const anchor = `/proc/self/fd/${pin.fd}`;
  const temporary = join(anchor, `metadata-${randomBytes(12).toString('hex')}.tmp`);
  let owned = false;
  try {
    const bytes = Buffer.from(JSON.stringify({ row, mac: artifactMac(identity, name, row) }));
    if (bytes.length > artifactLimit) throw new Error(unavailable);
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    owned = true;
    try { writeFileSync(fd, bytes); fsyncSync(fd); }
    finally { closeSync(fd); }
    // exclusive publish never replaces an uncertain earlier artifact
    if (!directoryCurrent(pin)) throw new Error(unavailable);
    linkSync(temporary, join(anchor, name));
    unlinkSync(temporary);
    owned = false;
    fsyncSync(pin.fd);
    if (!directoryCurrent(pin)) throw new Error(unavailable);
  } finally {
    try { if (owned) unlinkSync(temporary); }
    finally { closeSync(pin.fd); }
  }
}

// check the exact bytes and physical recess before passing metadata out of the sealed path
function readArtifact(identity: ArtifactIdentity, name: string): unknown {
  const pin = openDirectory(identity.binding.descriptor.bootstrap);
  let fd: number | undefined;
  try {
    const target = `/proc/self/fd/${pin.fd}/${name}`;
    try { fd = openSync(target, flags); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || (before.mode & 0o7777n) !== 0o600n
        || Number(before.uid) !== pin.directory.uid || before.size < 1n || before.size > BigInt(artifactLimit)) throw new Error(unavailable);
    const bytes = Buffer.alloc(Number(before.size) + 1);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count)));
    if (!isObject(raw) || Object.keys(raw).length !== 2 || count !== Number(before.size)
        || !bytes.subarray(0, count).equals(Buffer.from(JSON.stringify(raw))) || !digest.safeParse(raw.mac).success
        || !timingSafeEqual(Buffer.from(raw.mac as string, 'hex'), Buffer.from(artifactMac(identity, name, raw.row), 'hex'))) throw new Error(unavailable);
    fsyncSync(fd);
    fsyncSync(pin.fd);
    // neither a just-visible rename nor uncertain final source identity is positive evidence
    if (!directoryCurrent(pin) || sourceStamp(before) !== sourceStamp(fstatSync(fd, { bigint: true }))
        || sourceStamp(before) !== sourceStamp(lstatSync(target, { bigint: true }))) throw new Error(unavailable);
    return raw.row;
  } finally {
    if (fd !== undefined) closeSync(fd);
    closeSync(pin.fd);
  }
}

// publish only in the exact parent launch after attested delivery and post-delivery liveness
export function publishCodexConductorHostMetadataDelivery(identity: ArtifactIdentity): void {
  publish(identity, deliveryFilename, { schema: 'rac-codex-conductor-host-metadata-delivery/v1' });
}

// read only the signed metadata receipt; caller must independently confirm supervisor/native retirement
export function readCodexConductorHostMetadataReceipt(identity: ArtifactIdentity): CodexConductorHostMetadataReceipt | undefined {
  try {
    const row = metadataReceipt.parse(readArtifact(identity, receiptFilename));
    const c = identity.binding.descriptor.containment;
    if (row.descriptorSha256 !== identity.binding.descriptorSha256 || row.nonce !== identity.nonce
        || !isDeepStrictEqual(identity.owner, row.owner) || row.sources.programSha256 !== c.program.sha256
        || row.sources.helperSha256 !== (c.helper?.sha256 ?? null) || row.sources.configSha256 !== c.config.sha256
        || row.sources.requirementsSha256 !== c.requirements.sha256 || row.sources.egressSha256 !== c.egress.sha256
        || row.observed.toolCatalogSha256 !== codexConductorCatalogFingerprint(identity.binding.descriptor.approvedCatalog ?? [])
        || row.native.pid === row.owner.pid || row.monitor.pid === row.owner.pid || row.native.pid === row.monitor.pid) return undefined;
    return freeze(row);
  } catch { return undefined; }
}

// failures carry no account or policy result and still need independent physical reaping
export function readCodexConductorHostMetadataFailure(identity: ArtifactIdentity): CodexConductorHostMetadataFailure | undefined {
  try {
    const row = metadataFailure.parse(readArtifact(identity, failureFilename));
    if (row.descriptorSha256 !== identity.binding.descriptorSha256 || row.nonce !== identity.nonce
        || !isDeepStrictEqual(identity.owner, row.owner) || row.native.bootId !== row.owner.bootId || row.monitor.bootId !== row.owner.bootId
        || new Set([row.native.pid, row.monitor.pid, row.owner.pid]).size !== 3) return undefined;
    return freeze(row);
  } catch { return undefined; }
}

// read the mount of the actual held descriptor, not a path's device number
function mountId(fd: number): string {
  const value = /^mnt_id:[\t ]+([1-9]\d{0,19})$/mu.exec(readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))?.[1];
  if (value === undefined) throw new Error(unavailable);
  return value;
}

// after exact native retirement clear only its recursively pinned private home and temp contents
function cleanup(pin: Pin): void {
  const mount = mountId(pin.fd);
  const uid = BigInt(pin.directory.uid);
  let entries = 0;
  const clear = (fd: number, depth: number): void => {
    if (depth > 32 || mountId(fd) !== mount) throw new Error(unavailable);
    const anchor = `/proc/self/fd/${fd}`;
    const directory = opendirSync(anchor);
    try {
      // collect one bounded list before deleting so readdir offsets are not perturbed
      const names: string[] = [];
      for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
        if (++entries > 4096 || !entry.isFile() && !entry.isDirectory()) throw new Error(unavailable);
        names.push(entry.name);
      }
      for (const name of names) {
        const selected = join(anchor, name);
        const stat = lstatSync(selected, { bigint: true });
        const child = openSync(selected, stat.isDirectory() ? directoryFlags : flags);
        try {
          if (stat.uid !== uid || mountId(child) !== mount || !stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1n)
              || sourceStamp(stat) !== sourceStamp(fstatSync(child, { bigint: true }))) throw new Error(unavailable);
          if (stat.isDirectory()) clear(child, depth + 1);
          const checked = lstatSync(selected, { bigint: true });
          if (stat.dev !== checked.dev || stat.ino !== checked.ino
              || sourceStamp(checked) !== sourceStamp(fstatSync(child, { bigint: true }))) throw new Error(unavailable);
          if (stat.isDirectory()) rmdirSync(selected);
          else unlinkSync(selected);
        } finally { closeSync(child); }
      }
      fsyncSync(fd);
    } finally { directory.closeSync(); }
  };
  if (!directoryCurrent(pin)) throw new Error(unavailable);
  clear(pin.fd, 0);
  if (!directoryCurrent(pin)) throw new Error(unavailable);
}

// check one empty fresh storage directory without following native-created filenames
function empty(pin: Pin): boolean {
  const directory = opendirSync(`/proc/self/fd/${pin.fd}`);
  try { return directoryCurrent(pin) && directory.readSync() === null; }
  finally { directory.closeSync(); }
}

// permit only the known no-effect boot notifications and correlate them to the selected thread
function metadataRpc(native: CodexConductorContainment, current: () => boolean, signal: AbortSignal,
  phase: (method: MetadataMethod) => void, approvedCatalog: readonly unknown[]) {
  const maximum = approvedCatalog.length === 0 ? rpcLimit : codexConductorCatalogReadbackMaximumBytes;
  let total = 0;
  let stderr = 0;
  let partial = '';
  let closed = false;
  let next = 0;
  let started: string | undefined;
  let selected: string | undefined;
  let requestedThread = false;
  let pending: { id: string; method: MetadataMethod; accept(value: unknown): void; reject(error: Error): void } | undefined;
  let rpc: CodexConductorHostMetadataFailure['rpc'];
  let protocol: CodexConductorHostMetadataFailure['protocol'];
  const decoder = new TextDecoder('utf-8', { fatal: true });
  // settle only the current observation and never answer an unexpected server request
  const close = () => {
    closed = true;
    pending?.reject(new Error(unavailable));
    pending = undefined;
  };
  // keep only a fixed refusal class and a bounded protocol method name
  const refuse = (kind: NonNullable<CodexConductorHostMetadataFailure['protocol']>['kind'], name?: string) => {
    if (closed) return;
    const method = methodToken.safeParse(name);
    protocol ??= method.success ? { kind, method: method.data } : { kind };
    close();
  };
  native.stdout.on('data', (chunk: Buffer) => {
    if (closed) return;
    try {
      total += chunk.length;
      if (total > 2 * 1024 * 1024 || !current() || signal.aborted) throw new Error(unavailable);
      partial += decoder.decode(chunk, { stream: true });
      for (let index = partial.indexOf('\n'); index >= 0; index = partial.indexOf('\n')) {
        const line = partial.slice(0, index);
        partial = partial.slice(index + 1);
        const bytes = Buffer.byteLength(line);
        if (bytes > maximum) throw new Error(unavailable);
        const message = parseCodexRpcLine(line);
        // only the foreground selected-thread responses can exceed the ordinary frame budget
        if (bytes > rpcLimit && (message.kind !== 'response' || pending?.id !== message.id
            || pending.method !== 'thread/start' && pending.method !== codexConductorCachedReadback)) throw new Error(unavailable);
        if (message.kind === 'response' || message.kind === 'error') {
          if (pending === undefined || pending.id !== message.id) { refuse('response-id'); return; }
          const claimed = pending;
          pending = undefined;
          // never retain native error text, data, or an uncorrelated error code
          if (message.kind === 'error') {
            const code = rpcCode.safeParse(isObject(message.error) ? message.error.code : undefined);
            if (code.success) rpc = { method: claimed.method, code: code.data };
            claimed.reject(new Error(unavailable));
            refuse('rpc-error', claimed.method);
            return;
          }
          claimed.accept(message.result);
        } else if (message.kind === 'notification' && isObject(message.params)) {
          const params = message.params;
          if (message.method === 'thread/started' && requestedThread && started === undefined && isObject(params.thread)
              && typeof params.thread.id === 'string' && identifier.safeParse(params.thread.id).success && (selected === undefined || selected === params.thread.id)) {
            started = params.thread.id;
          } else if (message.method === 'thread/status/changed' && requestedThread && typeof params.threadId === 'string'
              && (selected ?? started) === params.threadId && isObject(params.status) && ['idle', 'notLoaded'].includes(String(params.status.type))) {
            // startup can observe an idle selected actor but never an active or waiting turn
          } else if (message.method === 'remoteControl/status/changed' && params.status === 'disabled') {
            // disabled remote control has no writer or callback lane
          } else if (['warning', 'configWarning', 'skills/changed', 'deprecationNotice',
            'account/updated', 'account/rateLimits/updated'].includes(message.method)) {
            // informational notices never prove policy or account identity or settle a request
          } else { refuse('unexpected-notification', message.method); return; }
        } else { refuse(message.kind === 'request' ? 'unexpected-request' : 'unexpected-notification', message.method); return; }
      }
      if (Buffer.byteLength(partial) > maximum) throw new Error(unavailable);
    } catch { refuse('invalid-frame'); }
  });
  native.stderr.on('data', (chunk: Buffer) => { if ((stderr += chunk.length) > 64 * 1024) refuse('invalid-frame'); });
  // no stdio body or exception message enters the failure receipt
  const streamClosed = () => refuse('stream-closed');
  native.stdout.once('end', streamClosed);
  native.stdout.once('error', streamClosed);
  native.stderr.once('error', streamClosed);
  native.stdin.once('error', streamClosed);
  signal.addEventListener('abort', () => refuse('aborted'), { once: true });
  // use no generic callback client, params or method selector from the bootstrap
  const write = (message: unknown): void => {
    const line = JSON.stringify(message);
    // only the exact catalog-bearing thread start may use the larger write budget
    const limit = isObject(message) && message.method === 'thread/start' ? maximum : rpcLimit;
    if (closed || !current() || signal.aborted || Buffer.byteLength(line) > limit) throw new Error(unavailable);
    native.stdin.write(line + '\n');
  };
  const request = (method: MetadataMethod, params: unknown) =>
    new Promise<unknown>((accept, reject) => {
      if (pending !== undefined) { reject(new Error(unavailable)); return; }
      phase(method);
      const id = `rac-metadata-${++next}`;
      pending = { id, method, accept, reject };
      try { write({ id, method, params }); }
      catch { close(); }
    });
  return { close, current: () => !closed && !signal.aborted && current(), failure: () => ({ rpc, protocol }),
    async prime() {
      const initialized = await request('initialize', { clientInfo: { name: 'rac-conductor-metadata', title: 'RAC Conductor metadata', version: '1' },
        capabilities: { experimentalApi: true } });
      if (!isObject(initialized) || initialized.codexHome !== '/role/home') throw new Error(unavailable);
      write({ method: 'initialized' });
      // normal managed login continuity runs only once in the nonproductive preflight
      await request('account/read', { refreshToken: false });
      await request('model/list', {});
    },
    async select(c: Scope, role: Descriptor['roleLaunch']): Promise<string> {
      requestedThread = true;
      const result = await request('thread/start', { cwd: c.cwd.path, permissions: profile, approvalPolicy: 'never',
        contextRefreshSource: codexConductorContextSource, model: role.model, modelProvider: 'openai', ephemeral: false, dynamicTools: approvedCatalog });
      if (!isObject(result) || !isObject(result.thread) || typeof result.thread.id !== 'string' || !identifier.safeParse(result.thread.id).success
          || started !== undefined && started !== result.thread.id) throw new Error(unavailable);
      selected = result.thread.id;
      return selected;
    },
    read(threadId: string) {
      if (selected !== threadId) throw new Error(unavailable);
      return request(codexConductorCachedReadback, { threadId });
    },
  };
}

/** fixed sealed post-delivery runner, not a role, controller, model turn or admission producer */
export async function runCodexConductorHostMetadata(options: RunOptions): Promise<void> {
  const { binding, signal: upstreamSignal } = options;
  const { allocation, bootstrap, inputs, containment: c, roleLaunch: role } = binding.descriptor;
  const approvedCatalog = binding.descriptor.approvedCatalog ?? [];
  const signal = AbortSignal.any([upstreamSignal, AbortSignal.timeout(430_000)]);
  const pins: Pin[] = [];
  const files: ReturnType<typeof filePin>[] = [];
  const system = captureCodexConductorHostSources(options.launch);
  let native: CodexConductorContainment | undefined;
  let wire: ReturnType<typeof metadataRpc> | undefined;
  let failed = false;
  let phase: CodexConductorHostMetadataFailure['phase'] = 'init';
  let preparationPhase = 'inputs';
  let delivered = false;
  try {
    if (!digest.safeParse(options.moduleClosureSha256).success || !isCodexConductorHostSources(system)
        || bindCodexConductorHostMetadataDescriptor(binding.descriptor).descriptorSha256 !== binding.descriptorSha256) throw new Error(unavailable);
    for (const path of [allocation, bootstrap, inputs, c.homeSource, c.tempSource]) pins.push(openDirectory(path));
    const home = pins[3]!;
    const temp = pins[4]!;
    if (!empty(home) || !empty(temp)) throw new Error(unavailable);
    const policy = compileCodexConductorPolicySource(role.policy);
    const launch = compileCodexConductorLaunch({ cwd: c.cwd.path, policy, model: { model: role.model,
      ...(role.effort === null ? {} : { effort: role.effort }) }, featureInventory: role.featureInventory,
      toolMode: role.toolMode, providerOrigins: role.providerOrigins });
    if (launch.source?.policy.sha256 !== role.policy.sha256 || !isDeepStrictEqual(launch.hiddenPaths, c.hiddenPaths)
        || !isDeepStrictEqual(launch.readOnlyPaths, c.readOnlyPaths)) throw new Error(unavailable);
    files.push(filePin(c.program));
    if (c.helper !== undefined) files.push(filePin(c.helper));
    for (const [source, bytes] of [[c.config, launch.config], [c.requirements, launch.requirements], [c.egress, launch.applicationEgress]] as const) files.push(filePin(source, bytes));
    const cwdCurrent = () => {
      const entry = lstatSync(c.cwd.path, { bigint: true });
      return entry.isDirectory() && realpathSync(c.cwd.path) === c.cwd.path && String(entry.dev) === c.cwd.device
        && String(entry.ino) === c.cwd.inode && Number(entry.uid) === c.cwd.uid;
    };
    const current = () => {
      try { return !signal.aborted && options.current() && system.current() && pins.every(directoryCurrent)
        && files.every(file => file.current()) && cwdCurrent(); }
      catch { return false; }
    };
    // wait for the sender's exact post-FINISH liveness check instead of racing a fast child exit
    while (current() && readArtifact(options, deliveryFilename) === undefined) await delay(20, undefined, { signal });
    if (!current() || !isDeepStrictEqual(readArtifact(options, deliveryFilename), { schema: 'rac-codex-conductor-host-metadata-delivery/v1' })) throw new Error(unavailable);
    delivered = true;
    // even direct-tool installations must prove the pinned helper and synthetic credential isolation before real fd preparation
    if (c.helper === undefined || c.program.sha256 === c.helper.sha256) throw new Error(unavailable);
    preparationPhase = 'synthetic';
    const synthetic = await runCodexConductorTargetProbe({ bootstrap, program: c.program, helper: c.helper, signal, current });
    preparationPhase = 'synthetic-source';
    if (!current() || synthetic.outerNetworkNamespace !== options.launch.owner.namespaces.net) throw new Error(unavailable);
    const preparedMatches = (value: CodexConductorPrepared) => current() && value.programSha256 === c.program.sha256
      && value.helperSha256 === c.helper?.sha256 && value.configSha256 === c.config.sha256 && value.requirementsSha256 === c.requirements.sha256
      && value.egressSha256 === c.egress.sha256 && value.network === 'host-managed-provider' && value.init.namespacePid === 1
      && value.init.children.length === 0;
    preparationPhase = 'containment';
    native = await prepareCodexConductorContainment({ ...c, cwd: c.cwd.path, homeSource: c.homeSource.path, tempSource: c.tempSource.path,
      credentialDirectory: c.credentialDirectory.path, credentialDirectoryIdentity: c.credentialDirectory, args, network: 'host-managed-provider' }, async prepared => {
      if (!preparedMatches(prepared)) throw new Error(unavailable);
    });
    // keep the credential-directory generation exact before exposing the subprocess to any account request
    const credential = { directory: c.credentialDirectory, key: options.key };
    if (readCodexConductorRuntimeCredentialGeneration(credential) === undefined) throw new Error(unavailable);
    wire = metadataRpc(native, current, signal, method => { phase = methodPhase[method]; }, approvedCatalog);
    const active = await native.release(() => preparedMatches(native!.prepared));
    await wire.prime();
    const threadId = await wire.select(c, role);
    phase = 'readback';
    // a newly started native thread may populate its pure cache asynchronously
    const observed = await verifyCodexConductorCachedMetadata({ launch, credential, expected: { ...role.expected, threadId }, initialCache: true,
      current: wire.current, read: async (_method, params) => await wire!.read(params.threadId) }, approvedCatalog);
    const final = native.observe();
    // descriptor use can change during native cache hydration while physical ownership cannot
    if (!wire.current() || !isDeepStrictEqual(final.birth, active.birth) || !isDeepStrictEqual(final.root, active.root)
        || !isDeepStrictEqual(final.namespaces, active.namespaces) || final.mountsSha256 !== active.mountsSha256
        || final.parentPid !== active.parentPid || final.namespacePid !== active.namespacePid) throw new Error(unavailable);
    const prepared = native.prepared;
    phase = 'cleanup';
    wire.close();
    await native.retire();
    // no metadata receipt can outlive an unproved physical retirement or partial private cleanup
    cleanup(home);
    cleanup(temp);
    if (!current() || !empty(home) || !empty(temp)
        || observed.credentialGenerationSha256 !== readCodexConductorRuntimeCredentialGeneration(credential)) throw new Error(unavailable);
    const row = metadataReceipt.parse({ schema: 'rac-codex-conductor-host-metadata-receipt/v1', nonce: options.nonce,
      descriptorSha256: binding.descriptorSha256, owner: options.owner, native: active.birth, monitor: prepared.monitor,
      preparedSha256: sha(JSON.stringify(prepared)), activeMountsSha256: final.mountsSha256, activeDescriptorsSha256: final.descriptorsSha256, synthetic,
      sources: { programSha256: prepared.programSha256, helperSha256: prepared.helperSha256 ?? null, configSha256: prepared.configSha256,
        requirementsSha256: prepared.requirementsSha256, egressSha256: prepared.egressSha256, moduleClosureSha256: options.moduleClosureSha256,
        localSystemSourcesSha256: system.digest, policySha256: codexConductorLaunchPolicyDigest(launch) }, observed });
    publish(options, receiptFilename, row);
  } catch {
    failed = true;
    // this content-free diagnostic never attests native birth, retirement or qualification
    if (native === undefined && delivered) {
      try { publish(options, 'metadata-preparation-diagnostic.json', { schema: 'rac-codex-conductor-metadata-preparation-diagnostic/v1',
        descriptorSha256: binding.descriptorSha256, phase: preparationPhase }); }
      catch { /* diagnostics never replace the original fail-closed result */ }
    }
    throw new Error(unavailable);
  }
  finally {
    wire?.close();
    try {
      await native?.retire();
      // a failed preparation or uncertain physical retirement cannot publish a negative receipt
      if (failed && native !== undefined) {
        const { monitor, init } = native.prepared;
        const row = metadataFailure.parse({ schema: 'rac-codex-conductor-host-metadata-failure/v1', nonce: options.nonce,
          descriptorSha256: binding.descriptorSha256, owner: options.owner, native: init.birth, monitor,
          moduleClosureSha256: options.moduleClosureSha256, phase, ...wire?.failure() });
        publish(options, failureFilename, row);
      }
    }
    finally {
      system?.close();
      for (const pin of [...files, ...pins]) closeSync(pin.fd);
    }
  }
}
