import { randomUUID } from 'node:crypto';
import { constants as fsConstants, existsSync } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { NativeStockOmxProcessSpec } from '../adapters/native-codex-launch.js';
import type { StockOmxForkCreatorIdentity, StockOmxForkCreatorRetirement } from './stock-omx-activation.js';
import type { StockOmxRetirementProof } from './stock-omx-conversation-store.js';
import type { StockOmxOwnerReceipt } from './stock-omx-owner.js';

const controlSchema = 'rac-stock-omx-holder-control/v1' as const;
const requestSchema = 'rac-stock-omx-holder-retire/v1' as const;
const maximumControlBytes = 64 * 1024;
const defaultCloseTimeoutMs = 20_000;
const retirementMessages = {
  process_identity_changed: 'The selected agent process identity changed. Refresh before closing it.',
  lifecycle_log_unavailable: 'The shutdown lifecycle log could not be read safely. Its recovery record was retained.',
  lifecycle_log_corrupt: 'New shutdown lifecycle evidence is damaged. Its recovery record was retained.',
  lifecycle_log_changed: 'The shutdown lifecycle log was replaced or changed unexpectedly. Its recovery record was retained.',
  lifecycle_log_limit: 'New shutdown lifecycle evidence exceeded its safety limit. Its recovery record was retained.',
  storage_failure: 'Shutdown state could not be saved. Check disk space and storage permissions before retrying Close.',
  shutdown_incomplete: 'The agent shutdown could not be verified. Its recovery record has been retained.'
} as const;
type StockOmxHolderRetirementReason = keyof typeof retirementMessages;

// expose only fixed shutdown reasons without private holder diagnostics
export class StockOmxHolderRetirementError extends Error {
  readonly reason: StockOmxHolderRetirementReason;

  // retain a safe public reason across provider and http boundaries
  constructor(reason: StockOmxHolderRetirementReason) {
    super(retirementMessages[reason]);
    this.name = 'StockOmxHolderRetirementError';
    this.reason = reason;
  }

  // classify filesystem failures without exposing their paths or replacing other refusals
  static fromStorage(error: unknown): StockOmxHolderRetirementError | undefined {
    // already classified failures keep their exact public reason
    if (error instanceof StockOmxHolderRetirementError) return error.reason === 'storage_failure' ? error : undefined;
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return typeof code === 'string' && ['ENOSPC', 'EDQUOT', 'EIO', 'EROFS', 'EACCES', 'EPERM'].includes(code)
      ? new StockOmxHolderRetirementError('storage_failure') : undefined;
  }
}

// accept only known reasons from the typed holder error envelope
function retirementFailure(response: unknown): StockOmxHolderRetirementError | undefined {
  const row = response as { schema?: unknown; code?: unknown; reason?: unknown; diagnostic?: unknown } | null;
  // untyped or foreign replies never become trusted public diagnostics
  if (row === null || typeof row !== 'object' || row.schema !== 'rac-stock-omx-holder-retirement-error/v1'
      || row.code !== 'retirement-unproved') return undefined;
  const reason = row.reason ?? row.diagnostic;
  // only literal allowlisted reasons reach the operator
  if (typeof reason === 'string' && Object.hasOwn(retirementMessages, reason)) {
    return new StockOmxHolderRetirementError(reason as StockOmxHolderRetirementReason);
  }
  // older holders report only a bounded terminal mask or timeout
  if (typeof row.diagnostic === 'string'
      && /^(?:settle_timeout|terminal_mask_[0-9a-f]{1,2}_exit_(?:nonzero|signal)_pointer_[0-9a-f]{1,2}_any_end_[01])$/u.test(row.diagnostic)) {
    return new StockOmxHolderRetirementError('shutdown_incomplete');
  }
  return undefined;
}
const boundedIdPattern = /^[A-Za-z0-9._:-]{1,160}$/u;
const bootIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const containedLaunchSchema = 'rac-stock-omx-contained-holder-launch/v1' as const;
const containedLaunchFilename = 'holder-launch.json';
const maximumContainedLaunchBytes = 256 * 1024;
const containedEnvironmentName = /^[A-Z_][A-Z0-9_]{0,127}$/u;
const containedSecretName = /(?:API_?KEY|AUTHORIZATION|COOKIE|CREDENTIAL|PASSWORD|SECRET|TOKEN)/u;
const containedEnvironment = new Set([
  'PATH', 'LANG', 'LC_ALL', 'HOME', 'CODEX_HOME', 'TMPDIR',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
  'OMX_ROOT', 'OMX_STATE_ROOT', 'OMX_AUTO_UPDATE', 'OMX_NOTIFY_FALLBACK', 'OMX_HOOK_DERIVED_SIGNALS',
  'RAC_RESPONSE_URL_INSTRUCTIONS', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
]);

export type StockOmxContainedHolderLaunchDescriptor = Readonly<{
  schema: typeof containedLaunchSchema;
  attemptDirectory: string;
  workingDirectory: string;
  spec: NativeStockOmxProcessSpec;
}>;

export type StockOmxHolderEndpoint = Readonly<{
  schema: typeof controlSchema;
  socket: string;
  stateRoot: string;
  generation: string;
}>;

export type StockOmxHolderRetireRequest = Readonly<{
  schema: typeof requestSchema;
  action: 'retire';
  generation: string;
  stateRoot: string;
  ownerId: string;
  wrapper: StockOmxOwnerReceipt['wrapper'];
  child: StockOmxOwnerReceipt['child'];
}>;

// resolve the holder entry beside this module in source and compiled layouts
function holderEntry(): string {
  const compiled = fileURLToPath(new URL('./holder.js', import.meta.url));
  return existsSync(compiled) ? compiled : compiled.replace(/\.js$/u, '.ts');
}

// accept only one fixed absolute path without lexical aliases
function exactPath(value: unknown, label: string): string {
  // a control reference never supplies relative or normalized-away path segments
  if (typeof value !== 'string' || !isAbsolute(value) || resolve(value) !== value || value.includes('\0')) {
    throw new Error(`stock OMX holder ${label} is invalid`);
  }
  return value;
}

// normalize one launch-owned control reference before it reaches argv or a socket
export function decodeStockOmxHolderEndpoint(value: unknown): StockOmxHolderEndpoint {
  const row = value as Partial<StockOmxHolderEndpoint> | null;
  // the generation fences stale sockets and remains a bounded non-path identifier
  if (row === null || typeof row !== 'object' || row.schema !== controlSchema
      || typeof row.generation !== 'string' || !boundedIdPattern.test(row.generation)
      || row.generation === '.' || row.generation === '..') {
    throw new Error('stock OMX holder control is invalid');
  }
  const socket = exactPath(row.socket, 'control socket');
  const stateRoot = exactPath(row.stateRoot, 'state root');
  // linux Unix socket paths reserve one byte for the terminator
  if (Buffer.byteLength(socket) > 107) throw new Error('stock OMX holder control socket is too long');
  return { schema: row.schema, socket, stateRoot, generation: row.generation };
}

// create one generation-unique endpoint below the server's already private holder directory
export function createStockOmxHolderEndpoint(directory: string, stateRoot: string): StockOmxHolderEndpoint {
  const parent = exactPath(directory, 'control directory');
  const generation = randomUUID();
  return decodeStockOmxHolderEndpoint({
    schema: controlSchema, socket: join(parent, `c-${generation}.sock`),
    stateRoot: exactPath(stateRoot, 'state root'), generation,
  });
}

// build only the opt-in holder arguments; normal holder argv remains byte-for-byte unchanged
export function stockOmxHolderArguments(
  socket: string,
  control: StockOmxHolderEndpoint,
  argv: readonly string[],
): string[] {
  const dataSocket = exactPath(socket, 'data socket');
  const owned = decodeStockOmxHolderEndpoint(control);
  // separate sockets prevent child protocol lines from becoming lifecycle commands
  if (dataSocket === owned.socket || argv.length === 0 || argv.some(value => typeof value !== 'string' || value.includes('\0'))) {
    throw new Error('stock OMX holder launch is invalid');
  }
  return [dataSocket, '--stock-omx-holder', owned.socket, owned.stateRoot, owned.generation, '--', ...argv];
}

// build the local source/compiled command; a host launcher can prepend its verified node and holder
export function stockOmxHolderArgv(
  socket: string,
  control: StockOmxHolderEndpoint,
  argv: readonly string[],
): string[] {
  return [process.execPath, holderEntry(), ...stockOmxHolderArguments(socket, control, argv)];
}

// accept one plain object with exactly the named fields
function exactObject(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  // arrays, prototypes, and surplus fields cannot widen the launch contract
  if (value === null || typeof value !== 'object' || Array.isArray(value)
      || Object.getPrototypeOf(value) !== Object.prototype
      || Object.keys(value).sort().join('\0') !== [...keys].sort().join('\0')) {
    throw new Error(`stock OMX contained holder ${label} is invalid`);
  }
  return value as Record<string, unknown>;
}

// retain one bounded string without permitting argv or environment terminators
function boundedString(value: unknown, label: string, maximum = 32_768): string {
  // every persisted scalar has a fixed byte ceiling
  if (typeof value !== 'string' || value.length > maximum || value.includes('\0')) {
    throw new Error(`stock OMX contained holder ${label} is invalid`);
  }
  return value;
}

// normalize only reviewed nonsecret environment and one complete loopback relay tuple
export function normalizeStockOmxContainedEnvironment(value: unknown): Record<string, string> {
  // the descriptor carries only explicitly authored finite environment entries
  if (value === null || typeof value !== 'object' || Array.isArray(value)
      || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).length > 256) {
    throw new Error('stock OMX contained holder environment is invalid');
  }
  const env = Object.fromEntries(Object.entries(value).map(([name, entry]) => {
    // unreviewed names and credential-shaped channels are rejected before any bytes are persisted
    if (!containedEnvironmentName.test(name) || !containedEnvironment.has(name) || containedSecretName.test(name)) {
      throw new Error('stock OMX contained holder environment is invalid');
    }
    return [name, boundedString(entry, 'environment value')];
  }));
  const proxyNames = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'] as const;
  const hasProxy = proxyNames.some(name => env[name] !== undefined);
  // relay variables are all-or-nothing and can name only one identical local HTTP endpoint
  if (hasProxy) {
    const relay = env.HTTP_PROXY;
    const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/u.exec(relay ?? '');
    const port = Number(match?.[1]);
    if (match === null || !Number.isSafeInteger(port) || port < 1 || port > 65_535
        || env.HTTPS_PROXY !== relay || env.ALL_PROXY !== relay || env.NO_PROXY !== '127.0.0.1,localhost') {
      throw new Error('stock OMX contained holder relay environment is invalid');
    }
  }
  return env;
}

/** resolve the same explicit host environment for metadata and contained launches */
export function materializeStockOmxEnvironment(env: Record<string, string>, home: string | undefined, hostPath: string | undefined): Record<string, string> {
  const path = [env.PATH, hostPath].find(value => typeof value === 'string' && value.trim() !== '');
  const codexHome = env.CODEX_HOME;
  // neither container defaults nor an implicit credential profile can identify the host runtime
  if (path === undefined || home === undefined || !isAbsolute(home) || codexHome === undefined || !isAbsolute(codexHome)
      || /[\u0000-\u001f\u007f]/u.test(home) || /[\u0000-\u001f\u007f]/u.test(codexHome)) throw new Error('Contained stock OMX requires explicit host PATH, HOME, and CODEX_HOME');
  return normalizeStockOmxContainedEnvironment({ ...env, PATH: path, HOME: home, CODEX_HOME: codexHome });
}

/** preserve the contained process's fixed nonsecret defaults */
export function stockOmxExecutionEnvironment(env: Record<string, string>): Record<string, string> {
  return { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', ...normalizeStockOmxContainedEnvironment(env) };
}

type ManagedStockFile = { uid: number; mode: number; nlink: number; isFile(): boolean; isDirectory(): boolean };
type ManagedStockReader = { uid: number; realpath(path: string): string; readlink(path: string): string; lstat(path: string): ManagedStockFile };
export type ManagedStockPin = Readonly<{ program: string; node: string; cache: string }>;

// resolve exact physical generation on the host without following any cache or node alias
export function pinManagedStockOmx(root: string, node: string, program: string, cache: string, fs: ManagedStockReader): ManagedStockPin {
  const entry = 'lib/node_modules/oh-my-codex/dist/cli/omx.js';
  const current = root + '/current';
  const selected = fs.readlink(current);
  // accept only the enrollable shape and one immutable release within the same canonical root
  if (root === '/' || !root.startsWith('/') || fs.realpath(root) !== root || !/^releases\/[a-f0-9]{24}$/u.test(selected)
      || program !== current + '/' + entry || cache !== current + '/cache' || fs.realpath(node) !== node) throw new Error('stock OMX managed selector is unavailable');
  const pinned = root + '/' + selected;
  const physicalProgram = pinned + '/' + entry;
  const physicalCache = pinned + '/cache';
  // reject foreign/writable aliases before consuming the released program and cache
  for (const path of [root, pinned, physicalCache]) {
    const info = fs.lstat(path);
    if (fs.realpath(path) !== path || !info.isDirectory() || info.uid !== fs.uid || (info.mode & 0o7022) !== 0) throw new Error('stock OMX managed directory is unavailable');
  }
  for (const path of [node, physicalProgram]) {
    const info = fs.lstat(path);
    if (!info.isFile() || info.nlink !== 1 || (info.uid !== fs.uid && info.uid !== 0) || (info.mode & 0o7022) !== 0
        || fs.realpath(path) !== path) throw new Error('stock OMX managed executable is unavailable');
  }
  // verify both logical paths still name the exact pinned release before returning
  if (fs.realpath(program) !== physicalProgram || fs.realpath(cache) !== physicalCache || fs.readlink(current) !== selected) throw new Error('stock OMX managed selector changed');
  return { program: physicalProgram, node, cache: physicalCache };
}

// replace precisely one verified wrapper argument with the enrolled node and immutable release
export function managedStockOmxCommand(spec: NativeStockOmxProcessSpec, pin: ManagedStockPin): string[] {
  const index = spec.args.indexOf(spec.stockOmx.wrapperProgram);
  // never reinterpret arbitrary authored flags as an executable
  if (index < 0 || spec.args[index + 1] !== '--direct' || spec.args.filter(value => value === spec.stockOmx.wrapperProgram).length !== 1) throw new Error('stock OMX managed command is unavailable');
  return [spec.program, ...spec.args.slice(0, index), pin.node, pin.program, ...spec.args.slice(index + 1)];
}

// decode the complete typed stock process spec without adding ambient defaults
function decodeContainedSpec(value: unknown): NativeStockOmxProcessSpec {
  const candidate = value as Record<string, unknown> | null;
  // setup is executable text and is never persisted or run by this reviewed contained contract
  if (candidate?.setup !== undefined) throw new Error('stock OMX contained holder setup is unsupported');
  const optional = ['responseOrigin', 'sandbox', 'approvalPolicy', 'model'].filter(key => candidate?.[key] !== undefined);
  const row = exactObject(value, ['program', 'args', 'env', 'stockOmx', ...optional], 'process spec');
  const program = boundedString(row.program, 'program');
  const rawArgs = row.args;
  // argv stays finite and string-only before it reaches the containment builder
  if (!Array.isArray(rawArgs) || rawArgs.length > 2_048) throw new Error('stock OMX contained holder arguments are invalid');
  const args = rawArgs.map(argument => boundedString(argument, 'argument'));
  const env = normalizeStockOmxContainedEnvironment(row.env);
  const managedIdentity = (row.stockOmx as { managed?: unknown } | null)?.managed;
  const stock = exactObject(row.stockOmx, ['omxRoot', 'stateRoot', 'wrapperProgram', 'codexProgram', 'bootstrapStopper', ...(managedIdentity === undefined ? [] : ['managed'])], 'stock identity');
  const managed = managedIdentity === undefined ? undefined : exactObject(managedIdentity, ['root', 'node'], 'managed stock identity');
  const stopper = exactObject(stock.bootstrapStopper, [
    'eventName', 'source', 'sessionFlagGroupOrder', 'matcher', 'command', 'async', 'onFailure', 'timeoutSec',
  ], 'bootstrap stopper');
  // literals preserve the reviewed blocking hook contract
  if (stopper.eventName !== 'sessionStart' || stopper.source !== 'sessionFlags'
      || !Number.isSafeInteger(stopper.sessionFlagGroupOrder) || (stopper.sessionFlagGroupOrder as number) < 0
      || stopper.matcher !== 'startup|resume|clear' || stopper.async !== false
      || stopper.onFailure !== 'block' || stopper.timeoutSec !== 10) {
    throw new Error('stock OMX contained holder bootstrap stopper is invalid');
  }
  const omxRoot = exactPath(stock.omxRoot, 'OMX root');
  const stateRoot = exactPath(stock.stateRoot, 'state root');
  const wrapperProgram = exactPath(stock.wrapperProgram, 'wrapper program');
  const codexProgram = exactPath(stock.codexProgram, 'Codex program');
  const wrapperIndex = args.indexOf(wrapperProgram);
  // descriptor persistence accepts only the reviewed env-led direct stock wrapper shape
  if (program !== '/usr/bin/env' || stateRoot !== join(omxRoot, '.omx', 'state')
      || args.filter(argument => argument === wrapperProgram).length !== 1 || wrapperIndex < 0
      || args.slice(wrapperIndex, wrapperIndex + 5).join('\0') !== [wrapperProgram, '--direct', 'app-server', '--listen', 'stdio://'].join('\0')
      || env.PATH === undefined || env.HOME === undefined || env.CODEX_HOME === undefined
      || !isAbsolute(env.HOME) || !isAbsolute(env.CODEX_HOME)) {
    throw new Error('stock OMX contained holder process spec is invalid');
  }
  const model = row.model === undefined ? undefined : exactObject(row.model,
    (row.model as { effort?: unknown }).effort === undefined ? ['model'] : ['model', 'effort'], 'model');
  return {
    program, args, env,
    ...(row.responseOrigin === undefined ? {} : { responseOrigin: boundedString(row.responseOrigin, 'response origin', 4_096) }),
    ...(row.sandbox === undefined ? {} : { sandbox: boundedString(row.sandbox, 'sandbox', 128) }),
    ...(row.approvalPolicy === undefined ? {} : { approvalPolicy: boundedString(row.approvalPolicy, 'approval policy', 128) }),
    ...(model === undefined ? {} : { model: {
      model: boundedString(model.model, 'model name', 512),
      ...(model.effort === undefined ? {} : { effort: boundedString(model.effort, 'model effort', 128) }),
    } }),
    stockOmx: {
      omxRoot, stateRoot, wrapperProgram, codexProgram,
      ...(managed === undefined ? {} : { managed: { root: exactPath(managed.root, 'managed root'), node: exactPath(managed.node, 'managed node') } }),
      bootstrapStopper: {
        eventName: 'sessionStart', source: 'sessionFlags', sessionFlagGroupOrder: stopper.sessionFlagGroupOrder as number,
        matcher: 'startup|resume|clear', command: boundedString(stopper.command, 'bootstrap command', 131_072),
        async: false, onFailure: 'block', timeoutSec: 10,
      },
    },
  };
}

// decode one exact descriptor while preserving its explicit PATH, HOME, and CODEX_HOME values
function decodeContainedLaunch(value: unknown): StockOmxContainedHolderLaunchDescriptor {
  const row = exactObject(value, ['schema', 'attemptDirectory', 'workingDirectory', 'spec'], 'launch descriptor');
  // the schema prevents another private json file from becoming launch authority
  if (row.schema !== containedLaunchSchema) throw new Error('stock OMX contained holder launch descriptor is invalid');
  return {
    schema: containedLaunchSchema,
    attemptDirectory: exactPath(row.attemptDirectory, 'attempt directory'),
    workingDirectory: exactPath(row.workingDirectory, 'working directory'),
    spec: decodeContainedSpec(row.spec),
  };
}

// read one bounded private no-follow descriptor and retain its frozen inode
export async function readStockOmxContainedHolderLaunchDescriptor(path: string): Promise<StockOmxContainedHolderLaunchDescriptor> {
  const descriptorPath = exactPath(path, 'launch descriptor path');
  const handle = await open(descriptorPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const before = await handle.stat({ bigint: true });
    // descriptors are private single-link regular files owned by this uid
    if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(process.getuid!())
        || (before.mode & 0o777n) !== 0o600n || before.size < 2n || before.size > BigInt(maximumContainedLaunchBytes)) {
      throw new Error('stock OMX contained holder launch descriptor identity is invalid');
    }
    const bytes = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    const retained = await lstat(descriptorPath, { bigint: true });
    // in-place mutation or path replacement invalidates the read
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size
        || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs
        || retained.dev !== before.dev || retained.ino !== before.ino || retained.size !== before.size
        || !retained.isFile() || retained.isSymbolicLink()) {
      throw new Error('stock OMX contained holder launch descriptor changed');
    }
    let value: unknown;
    try { value = JSON.parse(bytes.toString('utf8')) as unknown; } catch { throw new Error('stock OMX contained holder launch descriptor is not json'); }
    const decoded = decodeContainedLaunch(value);
    // the descriptor pathname is fixed below its exact attempt directory
    if (descriptorPath !== join(decoded.attemptDirectory, containedLaunchFilename)) {
      throw new Error('stock OMX contained holder launch descriptor path changed');
    }
    return decoded;
  } finally {
    await handle.close();
  }
}

// persist one exact bounded descriptor before the holder pane can spawn
export async function writeStockOmxContainedHolderLaunchDescriptor(
  attemptDirectory: string,
  workingDirectory: string,
  spec: NativeStockOmxProcessSpec,
): Promise<string> {
  const directory = exactPath(attemptDirectory, 'attempt directory');
  const metadata = await lstat(directory);
  // the attempt directory remains one canonical owner-private directory
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || metadata.uid !== process.getuid?.()
      || (metadata.mode & 0o777) !== 0o700 || await realpath(directory) !== directory) {
    throw new Error('stock OMX contained holder attempt directory is invalid');
  }
  const descriptor = decodeContainedLaunch({ schema: containedLaunchSchema, attemptDirectory: directory, workingDirectory, spec });
  const bytes = Buffer.from(JSON.stringify(descriptor));
  // serialization has one hard aggregate ceiling independent of individual fields
  if (bytes.length < 2 || bytes.length > maximumContainedLaunchBytes) throw new Error('stock OMX contained holder launch descriptor is oversized');
  const path = join(directory, containedLaunchFilename);
  let created = false;
  try {
    const handle = await open(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
    try { await handle.writeFile(bytes); await handle.sync(); created = true; } finally { await handle.close(); }
  } catch (error) {
    // an identical durable retry may reuse, but never replace, the prior descriptor
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST'
        || !isDeepStrictEqual(await readStockOmxContainedHolderLaunchDescriptor(path), descriptor)) throw error;
  }
  // publish the new filename durably before a holder pane can observe it
  if (created) {
    const parent = await open(directory, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
    try { await parent.sync(); } finally { await parent.close(); }
  }
  // the retained private bytes must decode to the exact descriptor supplied by the caller
  if (!isDeepStrictEqual(await readStockOmxContainedHolderLaunchDescriptor(path), descriptor)) {
    throw new Error('stock OMX contained holder launch descriptor readback changed');
  }
  return path;
}

// build only the contained holder arguments; no command bytes accompany the descriptor
export function stockOmxContainedHolderArguments(socket: string, descriptorPath: string): string[] {
  const dataSocket = exactPath(socket, 'data socket');
  const descriptor = exactPath(descriptorPath, 'launch descriptor path');
  // the two fixed local coordinates cannot alias one socket
  if (dataSocket === descriptor) throw new Error('stock OMX contained holder launch is invalid');
  return [dataSocket, '--stock-omx-contained-holder', descriptor];
}

// retain exactly the public boot-qualified process identity used on the control wire
function processIdentity(value: unknown): StockOmxOwnerReceipt['wrapper'] | undefined {
  const row = value as Partial<StockOmxOwnerReceipt['wrapper']> | null;
  // partial, reused, or non-boot-qualified process selectors cannot prove retirement
  if (row === null || typeof row !== 'object' || !Number.isSafeInteger(row.pid) || (row.pid as number) <= 1
      || typeof row.startTime !== 'string' || !/^\d+$/u.test(row.startTime)
      || typeof row.bootId !== 'string' || !bootIdPattern.test(row.bootId)
      || !Number.isSafeInteger(row.uid) || (row.uid as number) < 0) return undefined;
  return { pid: row.pid as number, startTime: row.startTime, bootId: row.bootId, uid: row.uid as number };
}

// normalize the bounded owner fields used by holder retirement without loading owner-side host logic
function decodeRetirementOwnerReceipt(value: unknown): StockOmxOwnerReceipt {
  const row = value as Partial<StockOmxOwnerReceipt> | null;
  const history = row?.history;
  const wrapper = processIdentity(row?.wrapper);
  const child = processIdentity(row?.child);
  // retirement uses only one exact public owner receipt and distinct same-boot process births
  if (row === null || typeof row !== 'object' || row.schema !== 'rac-stock-omx-owner-evidence/v1'
      || typeof row.ownerId !== 'string' || !boundedIdPattern.test(row.ownerId) || row.ownerId === '.' || row.ownerId === '..'
      || typeof row.threadId !== 'string' || !boundedIdPattern.test(row.threadId) || row.threadId === '.' || row.threadId === '..'
      || typeof row.turnId !== 'string' || !boundedIdPattern.test(row.turnId) || row.turnId === '.' || row.turnId === '..'
      || typeof row.lineageToken !== 'string' || row.lineageToken.length < 1 || row.lineageToken.length > 1_024
      || !Number.isSafeInteger(history?.startIndex) || (history?.startIndex as number) < 0
      || !Number.isSafeInteger(history?.reconciledIndex) || (history?.reconciledIndex as number) <= (history?.startIndex as number)
      || wrapper === undefined || child === undefined || wrapper.pid === child.pid
      || wrapper.bootId !== child.bootId || wrapper.uid !== child.uid) {
    throw new Error('stock OMX owner receipt is invalid');
  }
  return {
    schema: row.schema, ownerId: row.ownerId, threadId: row.threadId, turnId: row.turnId,
    wrapper, child, lineageToken: row.lineageToken,
    history: { startIndex: history!.startIndex, reconciledIndex: history!.reconciledIndex },
  };
}

// compare one immutable Linux process birth without JSON ordering assumptions
function sameProcess(left: StockOmxOwnerReceipt['wrapper'], right: StockOmxOwnerReceipt['wrapper']): boolean {
  return left.pid === right.pid && left.startTime === right.startTime && left.bootId === right.bootId && left.uid === right.uid;
}

// decode only the exact evidence-bearing graceful retirement contract
export function decodeStockOmxHolderRetirement(
  value: unknown,
  control: StockOmxHolderEndpoint,
  identity: StockOmxForkCreatorIdentity,
): StockOmxForkCreatorRetirement | undefined {
  const owned = decodeStockOmxHolderEndpoint(control);
  const expectedWrapper = processIdentity(identity.wrapper);
  const expectedChild = processIdentity(identity.child);
  const row = value as Partial<StockOmxForkCreatorRetirement> | null;
  const wrapper = processIdentity(row?.wrapper);
  const child = processIdentity(row?.child);
  // every asserted outcome is accepted only with the exact owner births and fixed root
  if (row === null || typeof row !== 'object' || row.schema !== 'rac-stock-omx-fork-creator-retirement/v1'
      || identity.stateRoot !== owned.stateRoot || row.stateRoot !== identity.stateRoot
      || typeof identity.ownerId !== 'string' || !boundedIdPattern.test(identity.ownerId)
      || identity.ownerId === '.' || identity.ownerId === '..' || row.ownerId !== identity.ownerId
      || wrapper === undefined || child === undefined || expectedWrapper === undefined || expectedChild === undefined
      || !sameProcess(wrapper, expectedWrapper) || !sameProcess(child, expectedChild)
      || row.shutdown !== 'stdin-eof' || row.returnCode !== 0 || row.sessionEndObserved !== true
      || row.wrapperExited !== true || row.childExited !== true || row.remainingDescendants !== 0) return undefined;
  return {
    schema: row.schema, stateRoot: row.stateRoot, ownerId: row.ownerId,
    wrapper, child, shutdown: row.shutdown, returnCode: row.returnCode,
    sessionEndObserved: row.sessionEndObserved, wrapperExited: row.wrapperExited,
    childExited: row.childExited, remainingDescendants: row.remainingDescendants,
  };
}

// exchange one fixed retire request over the launch-owned local control socket
async function requestRetirement(
  control: StockOmxHolderEndpoint,
  request: StockOmxHolderRetireRequest,
  timeoutMs: number,
): Promise<unknown> {
  return await new Promise(resolveResponse => {
    let settled = false;
    let input = '';
    let socket: Socket | undefined;
    // resolve once and always close the local connection
    const finish = (value?: unknown): void => {
      // later socket events cannot replace the first bounded result
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.destroy();
      resolveResponse(value);
    };
    const timer = setTimeout(() => finish(), timeoutMs);
    socket = connect(control.socket);
    socket.setEncoding('utf8');
    socket.once('connect', () => socket?.write(`${JSON.stringify(request)}\n`));
    socket.on('data', (chunk: string) => {
      input += chunk;
      // a response beyond the fixed ceiling is never parsed
      if (Buffer.byteLength(input) > maximumControlBytes) { finish(); return; }
      const newline = input.indexOf('\n');
      // wait for one complete response line
      if (newline === -1) return;
      // trailing control frames are not part of this single-action protocol
      if (input.slice(newline + 1) !== '') { finish(); return; }
      try { finish(JSON.parse(input.slice(0, newline))); } catch { finish(); }
    });
    socket.once('error', () => finish());
    socket.once('close', () => finish());
  });
}

// close one exact preLaunch wrapper through stdin EOF and return only independently checked proof
export async function retireStockOmxForkCreator(
  controlValue: StockOmxHolderEndpoint,
  identity: StockOmxForkCreatorIdentity,
  timeoutMs = defaultCloseTimeoutMs,
): Promise<StockOmxForkCreatorRetirement | undefined> {
  const control = decodeStockOmxHolderEndpoint(controlValue);
  const wrapper = processIdentity(identity.wrapper);
  const child = processIdentity(identity.child);
  // callers cannot turn the bounded retirement request into an indefinite wait
  if (identity.stateRoot !== control.stateRoot || typeof identity.ownerId !== 'string'
      || !boundedIdPattern.test(identity.ownerId) || identity.ownerId === '.' || identity.ownerId === '..'
      || wrapper === undefined || child === undefined || sameProcess(wrapper, child)
      || !Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60_000) {
    throw new Error('stock OMX holder close identity is invalid');
  }
  const request: StockOmxHolderRetireRequest = {
    schema: requestSchema, action: 'retire', generation: control.generation,
    stateRoot: control.stateRoot, ownerId: identity.ownerId, wrapper, child,
  };
  const response = await requestRetirement(control, request, timeoutMs);
  const retirement = decodeStockOmxHolderRetirement(response, control, identity);
  const failure = retirementFailure(response);
  // emit only one fixed local holder failure class; receipt validation remains unchanged
  if (retirement === undefined) {
    const row = response as { schema?: unknown; code?: unknown; diagnostic?: unknown; wrapperDiagnostic?: unknown; phaseDiagnostic?: unknown } | null;
    const diagnostic = row !== null && typeof row === 'object'
      && row.schema === 'rac-stock-omx-holder-retirement-error/v1' && row.code === 'retirement-unproved'
      && typeof row.diagnostic === 'string'
      && /^(?:settle_timeout|terminal_mask_[0-9a-f]{1,2}_exit_(?:nonzero|signal)_pointer_[0-9a-f]{1,2}_any_end_[01])$/u.test(row.diagnostic)
      ? row.diagnostic : failure?.reason ?? (response === undefined ? 'no_response' : 'invalid_response');
    console.warn(`[native stock OMX retirement] ${diagnostic}`);
    // only a fixed wrapper-owned lifecycle class can supplement the terminal mask
    if (row !== null && typeof row === 'object' && typeof row.wrapperDiagnostic === 'string'
        && /^(?:codex_exit_code|codex_exit_signal|finalization_(?:denied|binding_lease|cwd_identity|directory_identity|pointer_changed)|pointer_abort|errno_(?:enoent|eacces(?:_(?:proc|pointer|lock|history|logs|state|open|scandir|mkdir|unlink|rmdir|rename|realpath))?|eperm|eexist|enotempty|ebusy|eio)|main_error|stderr_other)$/u.test(row.wrapperDiagnostic)) {
      console.warn(`[native stock OMX retirement] wrapper_${row.wrapperDiagnostic}`);
    }
    // phase comes only from fixed wrapper side effects and carries no path or native value
    if (row !== null && typeof row === 'object' && typeof row.phaseDiagnostic === 'string'
        && /^phase_(?:pretransaction|transaction_pre_history|transaction_post_history|postfinalization)_op_(?:open|fstat|lstat|stat|scandir|realpath|unlink|mkdir|rmdir|rename|access|cwd|spawn|other)_target_(?:private_state(?:_(?:root|pointer|lock|hud|sidecar|other))?|private_home|private_workspace|private_attempt|private_temp|stock_(?:wrapper|codex|node)|readonly_stock|proc|unknown)_access_(?:missing|link|foreign|noread|read|rx|na)_shape_[0-9a-f]{1,2}_(?:pre|post)_eof$/u.test(row.phaseDiagnostic)) {
      console.warn(`[native stock OMX retirement] ${row.phaseDiagnostic}`);
    }
  }
  // a diagnostic never substitutes for a successful retirement receipt
  if (retirement === undefined && failure !== undefined) throw failure;
  return retirement;
}

// retire one committed conversation owner through the same exact preLaunch identity contract
export async function retireStockOmxHolder(
  control: StockOmxHolderEndpoint,
  ownerValue: StockOmxOwnerReceipt,
  timeoutMs = defaultCloseTimeoutMs,
): Promise<StockOmxForkCreatorRetirement | undefined> {
  const owner = decodeRetirementOwnerReceipt(ownerValue);
  return await retireStockOmxForkCreator(control, {
    stateRoot: decodeStockOmxHolderEndpoint(control).stateRoot, ownerId: owner.ownerId,
    wrapper: owner.wrapper, child: owner.child,
  }, timeoutMs);
}

// convert one checked graceful receipt into the conversation store's exact retirement proof
export function createStockOmxRetirementProof(
  retirement: StockOmxForkCreatorRetirement,
  ownerValue: StockOmxOwnerReceipt,
  record: Readonly<{ rootId: string; generation: number }>,
  now = new Date(),
): StockOmxRetirementProof {
  const owner = decodeRetirementOwnerReceipt(ownerValue);
  const wrapper = processIdentity(retirement.wrapper);
  const child = processIdentity(retirement.child);
  // a store proof cannot outlive or substitute another owner's holder receipt
  if (retirement.schema !== 'rac-stock-omx-fork-creator-retirement/v1'
      || retirement.ownerId !== owner.ownerId || wrapper === undefined || child === undefined
      || !sameProcess(wrapper, owner.wrapper) || !sameProcess(child, owner.child)
      || retirement.shutdown !== 'stdin-eof' || retirement.returnCode !== 0
      || retirement.sessionEndObserved !== true || retirement.wrapperExited !== true
      || retirement.childExited !== true || retirement.remainingDescendants !== 0
      || !Number.isSafeInteger(record.generation) || record.generation < 1 || Number.isNaN(now.getTime())) {
    throw new Error('stock OMX holder retirement proof is invalid');
  }
  return {
    schema: 'rac-stock-omx-retirement-proof/v1', proofId: `retirement-${randomUUID()}`,
    threadId: owner.threadId, rootId: record.rootId, recordGeneration: record.generation,
    ownerId: owner.ownerId, wrapper, child, basis: 'graceful-stop-receipt', retiredAt: now.toISOString(),
  };
}
