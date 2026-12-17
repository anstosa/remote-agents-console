import { spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, opendirSync, readSync, realpathSync, renameSync,
  unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { codexConductorFeatureInventory } from '../adapters/codex-conductor-launch.js';
import { assertContainedCodexConductorEgress, isCompiledCodexConductorPolicy, type CodexConductorPolicy } from '../adapters/codex-conductor-policy.js';
import { codexCommandWatchAttempt, codexCommandWatchOpened, codexCommandWatchRetirement, runCodexCommandWatch, type CodexCommandWatchAttempt, type CodexCommandWatchBinding,
  type CodexCommandWatchLaunch, type CodexCommandWatchOpened, type CodexCommandWatchOrigin, type CodexCommandWatchRetirement,
  type CodexCommandWatchStatus } from '../watches/codex-command.js';
import { prepareCodexConductorContainment, type CodexConductorContainment, type CodexConductorFile,
  type CodexConductorPrepared } from './codex-conductor-containment.js';
import type { CodexConductorPermitDirectory } from './codex-conductor-operator-permits.js';
import { isObject, type LineChannel } from './structured.js';

const unavailable = 'Conductor Watch owner unavailable';
const digest = /^[a-f0-9]{64}$/u;
const args = ['app-server', '--strict-config', '--ignore-project-config', '--listen', 'stdio://'] as const;
const privateDirectory = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const maxNativeFrame = 128 * 1024;
const maxAttempts = 16;
const maxOutputBytes = 256 * 1024;
const maxOutputLines = 2048;
const maxPageBytes = 64 * 1024;
const maxPageLines = 128;
const maximumDiskRow = maxOutputBytes * 2 + maxOutputLines * 8 + 32 * 1024;
const none = Object.freeze({ kind: 'unknown' as const });
declare const stageBrand: unique symbol;

type Owner = Readonly<Pick<CodexCommandWatchBinding, 'ownerAgentId' | 'ownerBirth' | 'placeId' | 'cwd' | 'policyGeneration'>>;
type Pin = Readonly<{ path: string; fd: number; identity: BigIntStats }>;
type Phase = 'preparing' | 'staged' | 'start-pending' | 'dispatch-unknown' | 'enqueued' | 'exited' | 'held' | 'retired';
type Output = Readonly<{ index: number; line: string }>;
export type CodexConductorHostWatchStage = Readonly<{ opened: CodexCommandWatchOpened; prepared: CodexConductorPrepared; capability: Readonly<{ [stageBrand]: never }> }>;
export type CodexConductorHostWatchDispatch = Readonly<{ opened: CodexCommandWatchOpened; prepared: CodexConductorPrepared;
  commandSha256: string; lineSha256: string }>;
export type CodexConductorHostWatchAdmission = (request: CodexConductorHostWatchDispatch, enqueue: () => undefined) => boolean;
export type CodexConductorHostWatchPage = Readonly<{ origin: CodexCommandWatchOrigin; from: number; first: number; next: number;
  end: number; terminal: boolean; gap: boolean; lines: readonly Output[] }>;
export type CodexConductorHostWatchStatus = Exclude<CodexCommandWatchStatus, Readonly<{ kind: 'active' }>>
  | Readonly<{ kind: 'staged' | 'start-pending' | 'enqueued'; opened: CodexCommandWatchOpened }>;
export type CodexConductorHostWatchesOptions = Readonly<{
  directory: CodexConductorPermitDirectory;
  key: Buffer;
  owner: Owner;
  policy: CodexConductorPolicy;
  program: CodexConductorFile;
  /** inventory independently qualified against the selected native image */
  featureInventory: string;
  /** immutable host owner and source liveness, not a transient controller connection */
  current(): boolean;
  retention?: Readonly<{ lines: number; bytes: number }>;
}>;
export type CodexConductorHostWatches = Readonly<{
  stage(launch: CodexCommandWatchLaunch, imported?: CodexCommandWatchRetirement): Promise<CodexConductorHostWatchStage | undefined>;
  start(capability: CodexConductorHostWatchStage['capability'], admit: CodexConductorHostWatchAdmission): Promise<'enqueued' | 'unknown'>;
  status(attempt: CodexCommandWatchAttempt): CodexConductorHostWatchStatus;
  read(opened: CodexCommandWatchOpened, from: number, limit?: number): CodexConductorHostWatchPage | undefined;
  retire(attempt: CodexCommandWatchAttempt): Promise<CodexCommandWatchRetirement | undefined>;
  /** retire only this exact host owner's sidecars and close their retained private filesystem pins */
  stop(): Promise<boolean>;
}>;

type Entry = {
  dir: Pin; opened: CodexCommandWatchOpened; launch: CodexCommandWatchLaunch; commandSha256: string; phase: Phase;
  lifetime: AbortController; pins: Pin[]; attempt?: CodexConductorContainment; stage?: CodexConductorHostWatchStage;
  operation?: Promise<void>; retirement?: Promise<CodexCommandWatchRetirement | undefined>;
  receipt?: CodexCommandWatchRetirement; exit?: number; lineCommitment?: string;
  restartable?: boolean; uncertain?: boolean;
  lines: Output[]; bytes: number; end: number; scheduled: boolean; dirty: boolean; poisoned: boolean;
};

// hash the complete reviewed byte sequence without retaining command source in the journal
function sha(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex'); }

// bind each journal domain to the exact physical generation and compiled policy
function watchMac(key: Buffer, owner: Owner, type: string, value: unknown): string {
  return createHmac('sha256', key).update(`rac-conductor/host-watch/${type}/v1\0`).update(JSON.stringify([owner, value])).digest('hex');
}

// never accept a caller-selected filename
function attemptId(binding: CodexCommandWatchBinding): string { return sha(JSON.stringify([binding.watchId, binding.watchBirth])); }

// compare only exact canonical path components
function inside(path: string, root: string): boolean { return path === root || path.startsWith(`${root}/`); }

// prevent borrowed storage from overlapping the native or controlling process view
function overlaps(left: string, right: string): boolean { return inside(left, right) || inside(right, left); }

// pin an exact private directory by current mode and kernel identity
function pin(path: string): Pin {
  // refuse unowned names and any symlink spelling before allocating host state
  if (!isAbsolute(path) || normalize(path) !== path || path === '/' || realpathSync(path) !== path) throw new Error(unavailable);
  const fd = openSync(path, privateDirectory);
  try {
    const retained = { path, fd, identity: fstatSync(fd, { bigint: true }) };
    checked(retained);
    return retained;
  } catch (error) { closeSync(fd); throw error; }
}

// preserve the actual uid, mode and exact retained directory inode across asynchronous boundaries
function checked(retained: Pin): void {
  const named = lstatSync(retained.path, { bigint: true });
  const opened = fstatSync(retained.fd, { bigint: true });
  // replacement is uncertainty rather than a new eligible Watch directory
  if (realpathSync(retained.path) !== retained.path || !named.isDirectory() || !opened.isDirectory()
      || named.dev !== retained.identity.dev || named.ino !== retained.identity.ino || opened.dev !== named.dev || opened.ino !== named.ino
      || Number(named.uid) !== process.getuid?.() || opened.uid !== named.uid
      || (named.mode & 0o7777n) !== 0o700n || (opened.mode & 0o7777n) !== 0o700n) throw new Error(unavailable);
}

// retain a fixed inode name only within the exact captured private directory
function anchored(parent: Pin, name: string): string { return `/proc/self/fd/${parent.fd}/${name}`; }

// include immutable directory identity in the signed terminal row
function watchDirectory(fixed: Pin): CodexConductorPermitDirectory {
  return { path: fixed.path, device: String(fixed.identity.dev), inode: String(fixed.identity.ino), uid: Number(fixed.identity.uid) };
}

// compare regular evidence without treating an equal name as the same bytes
function stamp(value: BigIntStats): string {
  return [value.dev, value.ino, value.uid, value.mode, value.nlink, value.size, value.mtimeNs, value.ctimeNs].join(':');
}

// read only regular no-follow fixed private artifacts and bound all bytes and pathname races
function readRow(parent: Pin, name: string): string {
  checked(parent);
  const path = anchored(parent, name);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    // preserve corrupt foreign records instead of normalizing them to missing evidence
    if (!before.isFile() || before.nlink !== 1n || before.uid !== parent.identity.uid || (before.mode & 0o7777n) !== 0o600n
        || before.size < 1n || before.size > BigInt(maximumDiskRow)) throw new Error(unavailable);
    const bytes = Buffer.alloc(Number(before.size) + 1);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    // do not use an incomplete or replaced artifact
    if (count !== Number(before.size) || stamp(before) !== stamp(fstatSync(fd, { bigint: true }))
        || stamp(before) !== stamp(lstatSync(path, { bigint: true }))) throw new Error(unavailable);
    checked(parent);
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count));
  } finally { closeSync(fd); }
}

// make an explicit retention gap visible without mixing it with later lines
function watchPage(origin: CodexCommandWatchOrigin, lines: readonly Output[], end: number, terminal: boolean,
  from: number, limit: number): CodexConductorHostWatchPage | undefined {
  // an out-of-range selector cannot be repaired by rewinding
  if (!Number.isSafeInteger(from) || from < 0 || from > end || !Number.isSafeInteger(limit) || limit < 1 || limit > maxPageLines) return undefined;
  const first = lines[0]?.index ?? end;
  const gap = from < first;
  const rows: Output[] = [];
  let bytes = 0;
  // bound every page including JSON escaping
  for (const line of gap ? [] : lines) {
    // skip only already-consumed positions
    if (line.index < from) continue;
    const cost = Buffer.byteLength(JSON.stringify(line));
    // leave later lines at their original positions for the next page
    if (rows.length === limit || bytes + cost > maxPageBytes) break;
    bytes += cost;
    rows.push(line);
  }
  return Object.freeze({ origin, from, first, next: gap ? first : from + rows.length, end, terminal, gap, lines: Object.freeze(rows) });
}

export type CodexConductorRetiredWatch = Readonly<{
  status: CodexCommandWatchStatus;
  retirement?: CodexCommandWatchRetirement;
  page(from: number, limit: number): CodexConductorHostWatchPage | undefined;
}>;

// decode one bounded row signed by the original owning Host
function signedWatchRow(bytes: string, key: Buffer, owner: Owner, type: 'state' | 'output'): Record<string, unknown> {
  const envelope: unknown = JSON.parse(bytes);
  // reject noncanonical bytes or another generation's otherwise valid artifacts
  if (!isObject(envelope) || Object.keys(envelope).length !== 2 || JSON.stringify(envelope) !== bytes
      || !isObject(envelope.row) || typeof envelope.mac !== 'string' || !digest.test(envelope.mac)
      || !timingSafeEqual(Buffer.from(envelope.mac, 'hex'), Buffer.from(watchMac(key, owner, type, envelope.row), 'hex'))) throw new Error(unavailable);
  return envelope.row;
}

/** read fixed Watch artifacts only after the caller independently proves retired physical custody */
export function readCodexConductorRetiredWatch(options: Readonly<{ sidecars: CodexConductorPermitDirectory; key: Buffer;
  owner: Owner; attempt: CodexCommandWatchAttempt; command?: string; current(): boolean }>): CodexConductorRetiredWatch | undefined {
  const { owner, key, attempt, sidecars } = options;
  const opened = codexCommandWatchOpened(attempt, attempt);
  // a lost stage origin never authorizes a restart or stdout import
  if (opened === undefined || key.length !== 32 || !options.current()
      || !Object.entries(owner).every(([name, value]) => opened.binding[name as keyof Owner] === value)) return undefined;
  const retained: Pin[] = [];
  try {
    const root = pin(sidecars.path);
    retained.push(root);
    // require the same private root that the verified old allocation supplied
    if (String(root.identity.dev) !== sidecars.device || String(root.identity.ino) !== sidecars.inode || Number(root.identity.uid) !== sidecars.uid) return undefined;
    const windows = pin(join(sidecars.path, 'watch', 'windows'));
    retained.push(windows);
    const directory = pin(join(windows.path, attemptId(opened.binding)));
    retained.push(directory);
    const state = signedWatchRow(readRow(directory, 'state.json'), key, owner, 'state');
    // an exact signed terminal row must bind final output and the original native birth
    if (state.schema !== 'rac-codex-conductor-host-watch/v1' || state.phase !== 'exited' && state.phase !== 'retired'
        || codexCommandWatchOpened(state.opened, opened) === undefined || !isObject(state.native)
        || !isDeepStrictEqual(state.windows, watchDirectory(windows)) || !isDeepStrictEqual(state.directory, watchDirectory(directory))
        || typeof state.preparedSha256 !== 'string' || !digest.test(state.preparedSha256)
        || state.outputSha256 !== null && (typeof state.outputSha256 !== 'string' || !digest.test(state.outputSha256))
        || options.command !== undefined && state.commandCommitment !== watchMac(key, owner, 'command', sha(options.command))) return undefined;
    const retirement = codexCommandWatchRetirement(state.receipt, opened);
    // a retirement must name the actual stdout origin, rather than merely the attempted launch
    if (state.phase === 'retired' && (retirement?.origin === undefined || typeof state.restartable !== 'boolean')) return undefined;
    let end = 0;
    const lines: Output[] = [];
    // a digest over the whole final row prevents replay of an earlier valid prefix
    if (state.outputSha256 !== null) {
      const output = readRow(directory, 'stdout.json');
      // do not accept a truncated or rolled-back journal
      if (sha(output) !== state.outputSha256) return undefined;
      const row = signedWatchRow(output, key, owner, 'output');
      // output must still belong to the exact terminal stream
      if (row.schema !== 'rac-codex-conductor-host-watch-stdout/v1' || !isDeepStrictEqual(row.origin, opened.origin)
          || typeof row.end !== 'number' || !Number.isSafeInteger(row.end) || row.end < 0 || !Array.isArray(row.lines)
          || row.lines.length > maxOutputLines || row.lines.length > row.end) return undefined;
      end = row.end;
      // require consecutive retained indexes ending at the authenticated terminal position
      for (const line of row.lines as unknown[]) {
        // check each index and its encoded line bound before retaining the snapshot
        if (!isObject(line) || line.index !== end - row.lines.length + lines.length || typeof line.line !== 'string'
            || Buffer.byteLength(JSON.stringify(line.line)) + 40 > maxPageBytes) return undefined;
        lines.push(Object.freeze({ index: line.index as number, line: line.line }));
      }
    }
    const exit = state.exit;
    // a natural completion remains an exit even if the old Host subsequently cleaned it up
    if (exit !== undefined && (typeof exit !== 'number' || !Number.isInteger(exit) || exit < -2147483648 || exit > 2147483647)
        || state.phase === 'exited' && exit === undefined) return undefined;
    // verify the exact private path and retired custody again before publishing the snapshot
    for (const pinned of retained) checked(pinned);
    if (!options.current()) return undefined;
    // exact cleanup clears ended records but never licenses an active unknown or naturally exited Watch to rerun
    const cleanup = retirement === undefined ? {} : { cleanup: retirement };
    const status: CodexCommandWatchStatus = typeof exit === 'number' ? { kind: 'exited', opened, status: exit, outputEnd: end, ...cleanup }
      : retirement !== undefined && state.restartable === true ? { ...retirement, outputEnd: end } : { ...none, ...cleanup };
    return Object.freeze({ status: Object.freeze(status), ...(retirement === undefined ? {} : { retirement }),
      // immutable bounded data only, no original key or native authority survives in the pager
      page: (from, limit) => watchPage(opened.origin, lines, end, true, from, limit) });
  } catch { return undefined; }
  finally {
    // release only our read-only pins
    for (const pinned of retained.reverse()) closeSync(pinned.fd);
  }
}

// persist an exact bounded mutation before any native command can observe it
function publish(parent: Pin, name: string, value: string, previous?: string): void {
  checked(parent);
  const path = anchored(parent, name);
  // compare and retain the existing expected predecessor instead of overwriting foreign evidence
  if (previous !== undefined) {
    // a changed or unavailable predecessor cannot be repaired by overwriting it
    if (readRow(parent, name) !== previous) throw new Error(unavailable);
  } else {
    try { lstatSync(path); throw new Error(unavailable); }
    catch (error) {
      // only deliberate first creation may follow proven absence
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  // independent serialization and retention limits protect every artifact
  if (Buffer.byteLength(value) > maximumDiskRow) throw new Error(unavailable);
  const temporary = anchored(parent, `.${name}.${randomBytes(16).toString('hex')}`);
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  let renamed = false;
  const reserved = fstatSync(fd, { bigint: true });
  try {
    writeFileSync(fd, value);
    fsyncSync(fd);
    checked(parent);
    // never publish a substituted or aliased stage
    if (stamp(fstatSync(fd, { bigint: true })) !== stamp(lstatSync(temporary, { bigint: true }))) throw new Error(unavailable);
    renameSync(temporary, path);
    renamed = true;
    fsyncSync(parent.fd);
    // require exact committed bytes under the retained path before positive acknowledgement
    if (readRow(parent, name) !== value || lstatSync(path, { bigint: true }).ino !== reserved.ino) throw new Error(unavailable);
  } finally {
    closeSync(fd);
    // discard only this own still-named incomplete inode
    if (!renamed) {
      try {
        const live = lstatSync(temporary, { bigint: true });
        // a replacement is evidence and never a cleanup target
        if (live.ino === reserved.ino && live.dev === reserved.dev && live.nlink === 1n) unlinkSync(temporary);
      } catch { /* preserve uncertain staging */ }
    }
  }
}

// independently render only the named command sandbox and no provider credentials or model tools
function watchInputs(policy: CodexConductorPolicy, featureInventory: string): Readonly<Record<'config' | 'requirements' | 'egress', string>> {
  const features = codexConductorFeatureInventory(featureInventory);
  // require the qualified dedicated proxy switch rather than substituting a broader network route
  if (policy.networkProxy && !features.includes('network_proxy')) throw new Error(unavailable);
  // command egress never includes private endpoints through the shared host network
  if (policy.networkProxy) assertContainedCodexConductorEgress({ allowedDomains: [...policy.allowedDomains] });
  const config = ['cli_auth_credentials_store = "file"', 'check_for_update_on_startup = false', 'web_search = "disabled"', policy.rootToml.trimEnd(),
    '[analytics]', 'enabled = false', '[feedback]', 'enabled = false', '[agents]', 'enabled = false', '[cloud.skills]', 'enabled = false', '[features]',
    // only the compiled named command proxy may remain enabled
    ...features.map(name => `${JSON.stringify(name)} = ${name === 'network_proxy' && policy.networkProxy}`), policy.profileToml].join('\n');
  return Object.freeze({ config, requirements: '[application.network]\nenabled = true\n[application.network.domains]\n',
    egress: '{"schema":"codex-application-egress/v1","origins":[]}' });
}

// reserve this exact generation's os-owned writer descriptor until terminal shutdown
function lockOwner(pin: Pin): boolean {
  const result = spawnSync('/usr/bin/flock', ['--exclusive', '--nonblock', '3'], {
    stdio: ['ignore', 'ignore', 'ignore', pin.fd], timeout: 500,
  });
  return result.error === undefined && result.signal === null && result.status === 0;
}

// frame only bounded native stdout and never forward app-server stderr or consumer detach to a different origin
function watchChannel(native: CodexConductorContainment, beforeWrite: (line: string, write: () => undefined) => void): LineChannel {
  let closed = false;
  let parts: Buffer[] = [];
  let count = 0;
  const readers: Array<(line: string) => void> = [];
  const ends: Array<() => void> = [];
  // close only this isolated app-server input and notify its local RPC owner once
  const close = (): void => {
    // this close is one-shot even when native output and input both end
    if (closed) return;
    closed = true;
    parts = [];
    native.stdin.destroy();
    for (const end of ends.splice(0)) end();
  };
  native.stdin.on('error', close);
  native.stdout.on('error', close);
  native.stdout.once('end', close);
  native.stderr.on('error', close);
  // drain native diagnostics without ever storing their bytes
  native.stderr.resume();
  native.stdout.on('data', (bytes: Buffer) => {
    // an already released reader cannot expose additional output
    if (closed) return;
    try {
      // process complete bounded frames rather than accumulating arbitrary raw stdout
      for (let offset = 0; offset < bytes.length;) {
        const newline = bytes.indexOf(10, offset);
        const end = newline < 0 ? bytes.length : newline;
        count += end - offset;
        // fail only this origin on a frame exceeding the native protocol maximum
        if (count > maxNativeFrame) throw new Error(unavailable);
        parts.push(bytes.subarray(offset, end));
        offset = end + 1;
        // retain only the trailing partial frame and continue at its exact physical offset
        if (newline < 0) continue;
        const line = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts, count));
        parts = [];
        count = 0;
        for (const read of readers) read(line);
        // a refused or completed RPC can close this origin synchronously
        if (closed) return;
      }
    } catch { close(); }
  });
  return {
    // only the isolated Watch control can decide which native command frame enters this stdin
    send(line) {
      if (closed || Buffer.byteLength(line) > maxNativeFrame || line.includes('\n')) throw new Error(unavailable);
      beforeWrite(line, () => {
        // a closed writer cannot acknowledge an actual enqueue
        if (closed || native.stdin.destroyed || native.stdin.writableLength > maxNativeFrame) throw new Error(unavailable);
        native.stdin.write(`${line}\n`);
        return undefined;
      });
    },
    // attach only the single owning RPC consumer
    onLine(reader) { readers.push(reader); },
    // give the owner actual local closure without remapping it to an exit code
    onClose(end) { if (closed) end(); else ends.push(end); },
    close,
  };
}

// open one actual immutable Watch owner; existing directory state is not a new generation
export function openCodexConductorHostWatches(options: CodexConductorHostWatchesOptions): CodexConductorHostWatches | undefined {
  const directory = Object.freeze({ ...options.directory });
  const owner = Object.freeze({ ...options.owner });
  const program = Object.freeze({ ...options.program });
  const policy = options.policy;
  const commands = new Map<string, Entry>();
  const capabilities = new WeakMap<CodexConductorHostWatchStage['capability'], Entry>();
  const persisted = new WeakMap<Entry, { state?: string; output?: string }>();
  const key = Buffer.isBuffer(options.key) ? Buffer.from(options.key) : Buffer.alloc(0);
  const retention = Object.freeze({ ...(options.retention ?? { lines: maxOutputLines, bytes: maxOutputBytes }) });
  let root: Pin | undefined;
  let executableFd: number | undefined;
  let closing = false;
  let closed = false;
  let stopping: Promise<boolean> | undefined;
  try {
    // a structurally similar policy cannot substitute for a compiled named command sandbox
    if (!isCompiledCodexConductorPolicy(policy) || key.length !== 32 || !digest.test(program.sha256)
        || !Number.isSafeInteger(retention.lines) || retention.lines < 1 || retention.lines > maxOutputLines
        || !Number.isSafeInteger(retention.bytes) || retention.bytes < 64 || retention.bytes > maxOutputBytes
        || !policy.writeRoots.includes(owner.cwd) || !policy.writeRoots.includes('/role/tmp')
        || policy.writeRoots.some(path => path !== '/role/tmp' && !inside(path, owner.cwd))
        || policy.commandEnvironment.HOME !== '/role/home' || policy.commandEnvironment.TMPDIR !== '/role/tmp'
        || !policy.denyReadPaths.some(path => inside(directory.path, path))
        || overlaps(directory.path, owner.cwd) || inside(program.path, directory.path) || inside(program.path, owner.cwd)
        || !isAbsolute(program.path) || realpathSync(program.path) !== program.path || !options.current()) throw new Error(unavailable);
    // retain the actual pinned executable inode without reading bytes outside containment's bounded digest verification
    const executable = openSync(program.path, (1 << 21) | constants.O_NOFOLLOW);
    executableFd = executable;
    const image = fstatSync(executable, { bigint: true });
    // an alias or unexecutable object cannot become a role-native program
    if (!image.isFile() || image.nlink !== 1n || (image.mode & 0o111n) === 0n || (image.mode & 0o6000n) !== 0n
        || stamp(image) !== stamp(lstatSync(program.path, { bigint: true }))) throw new Error(unavailable);
    const fixed = pin(directory.path);
    root = fixed;
    // only this installed host generation may own the command namespace storage
    if (String(fixed.identity.dev) !== directory.device || String(fixed.identity.ino) !== directory.inode
        || Number(fixed.identity.uid) !== directory.uid || !lockOwner(fixed)) throw new Error(unavailable);
    const initial = opendirSync(anchored(fixed, '.'), { bufferSize: 1 });
    try {
      // consume at most the first entry; any occupied owner root remains unknown
      if (initial.readSync() !== null) throw new Error(unavailable);
    } finally { initial.closeSync(); }
    const inputs = watchInputs(policy, options.featureInventory);

    // role source liveness is independent of whether any controller socket is attached
    const current = (entry?: Entry): boolean => {
      try {
        // executable or live owner drift cannot authorize another native write
        if (closed || !options.current() || realpathSync(program.path) !== program.path
            || stamp(image) !== stamp(fstatSync(executable, { bigint: true })) || stamp(image) !== stamp(lstatSync(program.path, { bigint: true }))) return false;
        checked(fixed);
        // an incomplete or replaced per-attempt directory cannot hold effects
        if (entry !== undefined) {
          if (entry.poisoned) return false;
          checked(entry.dir);
          for (const source of entry.pins) checked(source);
        }
        return true;
      } catch { return false; }
    };

    // keep command source and authorization out of persisted diagnostics
    const commit = (type: string, value: unknown): string => watchMac(key, owner, type, value);

    // produce only content-free state along with the exact paused or active native birth
    const record = (entry: Entry, phase: Phase): void => {
      const store = persisted.get(entry)!;
      const row = { schema: 'rac-codex-conductor-host-watch/v1', phase, opened: entry.opened,
        commandCommitment: commit('command', entry.commandSha256),
        ...(entry.attempt === undefined ? {} : { native: entry.attempt.prepared.init.birth, preparedSha256: sha(JSON.stringify(entry.attempt.prepared)) }),
        ...(entry.lineCommitment === undefined ? {} : { lineCommitment: entry.lineCommitment }),
        ...(entry.exit === undefined ? {} : { exit: entry.exit }), ...(entry.receipt === undefined ? {} : { receipt: entry.receipt }),
        ...(['exited', 'retired'].includes(phase) ? { windows: watchDirectory(fixed), directory: watchDirectory(entry.dir),
          outputSha256: store.output === undefined ? null : sha(store.output) } : {}),
        ...(phase === 'retired' ? { restartable: entry.restartable === true } : {}) };
      const serialized = JSON.stringify({ row, mac: commit('state', row) });
      publish(entry.dir, 'state.json', serialized, store.state);
      store.state = serialized;
      entry.phase = phase;
    };

    // fail the owning runner without erasing any possible dispatch evidence
    const poison = (entry: Entry): void => {
      entry.poisoned = true;
      entry.lifetime.abort();
    };

    // persist bounded indexed stdout without retaining the removed prefix or native stderr
    const output = (entry: Entry): void => {
      // a burst shares one fsync while admissions and terminal reads still require the committed row
      if (!entry.dirty) return;
      const store = persisted.get(entry)!;
      const row = { schema: 'rac-codex-conductor-host-watch-stdout/v1', origin: entry.opened.origin, end: entry.end, lines: entry.lines };
      const serialized = JSON.stringify({ row, mac: commit('output', row) });
      publish(entry.dir, 'stdout.json', serialized, store.output);
      store.output = serialized;
      entry.dirty = false;
    };

    // the lifetime-wide ring retains only complete bounded Watch stdout lines
    const emit = (entry: Entry, line: string): void => {
      // unavailable ownership never produces reader positions
      if (entry.poisoned || entry.lifetime.signal.aborted || !Number.isSafeInteger(entry.end + 1)) {
        poison(entry);
        return;
      }
      // a single logical line must always fit the bounded wire page after json escaping
      if (Buffer.byteLength(JSON.stringify(line)) + 40 > maxPageBytes) line = '[watch stdout line exceeded wire page]';
      const cost = Buffer.byteLength(JSON.stringify(line)) + 40;
      entry.lines.push(Object.freeze({ index: entry.end++, line }));
      entry.bytes += cost;
      // an observed eviction advances the explicit replay floor instead of returning replacement output
      while (entry.lines.length > retention.lines || entry.bytes > retention.bytes) {
        const first = entry.lines.shift()!;
        entry.bytes -= Buffer.byteLength(JSON.stringify(first.line)) + 40;
      }
      entry.dirty = true;
      // one flush per input event bounds disk writes and queue memory separately
      if (!entry.scheduled) {
        entry.scheduled = true;
        queueMicrotask(() => {
          entry.scheduled = false;
          try { output(entry); } catch { poison(entry); }
        });
      }
    };

    // retain uncertainty when a journal cannot reproduce the exact owning process-local state
    const trustworthy = (entry: Entry): boolean => {
      try {
        const store = persisted.get(entry);
        return current(entry) && store?.state !== undefined && readRow(entry.dir, 'state.json') === store.state;
      } catch { return false; }
    };

    // exact read/retire selectors may supply a retained origin but may not replace it
    const selected = (candidate: CodexCommandWatchAttempt): Entry | undefined => {
      const parsed = codexCommandWatchAttempt(candidate);
      // opaque attempt data alone never adopts a foreign or different holder
      if (parsed === undefined) return undefined;
      const entry = commands.get(attemptId(parsed.binding));
      return entry !== undefined && isDeepStrictEqual(entry.opened.binding, parsed.binding)
        && (parsed.origin === undefined || isDeepStrictEqual(entry.opened.origin, parsed.origin)) ? entry : undefined;
    };

    // observe the same prepared native task across release without trusting a running label
    const nativeCurrent = (entry: Entry): boolean => {
      try {
        const prepared = entry.attempt?.prepared;
        const observed = entry.attempt?.observe();
        return prepared !== undefined && observed !== undefined && isDeepStrictEqual(observed.birth, prepared.init.birth)
          && observed.mountsSha256 === prepared.init.mountsSha256 && isDeepStrictEqual(observed.namespaces, prepared.init.namespaces);
      } catch { return false; }
    };

    // terminal proof always retires the actual retained containment, not its serialized pid
    const retireEntry = async (entry: Entry): Promise<CodexCommandWatchRetirement | undefined> => {
      // an already verified exact terminal receipt is idempotent
      if (entry.receipt !== undefined && entry.phase === 'retired') return trustworthy(entry) ? entry.receipt : undefined;
      // one retired location cannot initiate multiple physical shutdowns
      if (entry.retirement !== undefined) return await entry.retirement;
      // install the lifetime fence before waiting for exact namespace exit
      entry.lifetime.abort();
      entry.retirement = (async () => {
        try {
          // a lost reference is never positive retirement evidence
          if (entry.attempt === undefined) return undefined;
          await entry.attempt.retire();
          await entry.attempt.waitForExit();
          // wait for this exact rpc writer to release its stream before closing retained journal descriptors
          await entry.operation;
          // retire the exact process even on source drift but do not grant a receipt through lost evidence
          if (!trustworthy(entry)) return undefined;
          output(entry);
          // physical cleanup alone cannot turn an uncertain start or natural exit into a new launch
          entry.restartable = entry.exit === undefined && entry.uncertain !== true && (entry.phase === 'staged' || entry.phase === 'enqueued');
          entry.receipt = Object.freeze({ kind: 'retired', ...entry.opened, receiptId: randomUUID() });
          record(entry, 'retired');
          return entry.receipt;
        } catch { poison(entry); return undefined; }
      })();
      return await entry.retirement;
    };

    // one concrete host-owned Watch registry has no dependence on controller connection lifetime
    const api: CodexConductorHostWatches = {
      // stage real kernel containment and its stdout origin before any credential-free app-server exec
      async stage(supplied, imported) {
        const parsed = codexCommandWatchAttempt({ binding: supplied.binding });
        const binding = parsed?.binding;
        // known owner, Place and stable policy are mandatory before opening a private stage
        if (closing || !current() || binding === undefined || supplied.policy !== policy
            || typeof supplied.command !== 'string' || supplied.command.trim() === '' || Buffer.byteLength(supplied.command) > 32 * 1024
            || /[\0\p{Cs}]/u.test(supplied.command) || binding.ownerAgentId !== owner.ownerAgentId || binding.ownerBirth !== owner.ownerBirth
            || binding.placeId !== owner.placeId || binding.cwd !== owner.cwd || binding.policyGeneration !== owner.policyGeneration) return undefined;
        const key = attemptId(binding);
        const commandSha256 = sha(supplied.command);
        const existing = commands.get(key);
        // a lost stage acknowledgement can reread the actual same still-blocked owner and origin only
        if (existing !== undefined) return existing.phase === 'staged' && existing.commandSha256 === commandSha256 && trustworthy(existing)
          && nativeCurrent(existing) ? existing.stage : undefined;
        const prior = [...commands.values()].filter(entry => entry.opened.binding.watchId === binding.watchId).at(-1);
        // only the sealed sidecar caller supplies a cold import, never an old native capability
        const old = imported?.binding;
        if (imported !== undefined && (prior !== undefined || !isDeepStrictEqual(supplied.predecessor, imported)
            || imported.origin === undefined || old?.ownerBirth === binding.ownerBirth || old?.watchBirth === binding.watchBirth
            || old?.ownerAgentId !== binding.ownerAgentId || old?.watchId !== binding.watchId || old?.cwd !== binding.cwd
            || old?.placeId !== binding.placeId)) return undefined;
        // a new birth cannot replace a live, held, lost or differently retired Watch
        if (commands.size >= maxAttempts || prior !== undefined && (prior.phase !== 'retired' || !trustworthy(prior)
            || !isDeepStrictEqual(supplied.predecessor, prior.receipt))
            || prior === undefined && supplied.predecessor !== undefined && imported === undefined) return undefined;
        let entry: Entry | undefined;
        try {
          mkdirSync(anchored(fixed, key), { mode: 0o700 });
          fsyncSync(fixed.fd);
          const dir = pin(join(fixed.path, key));
          const opened = Object.freeze({ binding, origin: Object.freeze({ holderGeneration: randomUUID(), stdoutOrigin: randomUUID() }) });
          const launch = Object.freeze({ binding, policy, command: supplied.command });
          entry = { dir, opened, launch, commandSha256, phase: 'preparing', lifetime: new AbortController(), pins: [],
            lines: [], bytes: 0, end: 0, scheduled: false, dirty: false, poisoned: false };
          commands.set(key, entry);
          persisted.set(entry, {});
          record(entry, 'preparing');
          const target = entry;
          // private mutable profile and temp sources are new and disjoint from the Main role
          for (const name of ['home', 'temp']) {
            mkdirSync(anchored(dir, name), { mode: 0o700 });
            target.pins.push(pin(join(dir.path, name)));
          }
          // materialize only separately rendered immutable uncredentialed Watch data
          for (const name of ['config', 'requirements', 'egress'] as const) publish(dir, name, inputs[name]);
          const source = (name: keyof typeof inputs): CodexConductorFile => ({ path: join(dir.path, name), sha256: sha(inputs[name]) });
          const hiddenPaths = [...new Set([...policy.sourceMasks, ...policy.denyReadPaths.filter(path => inside(path, binding.cwd))])].sort();
          const readOnlyPaths = policy.readOnlyPaths.filter(path => inside(path, binding.cwd));
          target.attempt = await prepareCodexConductorContainment({ program, config: source('config'), requirements: source('requirements'),
            egress: source('egress'), cwd: binding.cwd, homeSource: target.pins[0]!.path, tempSource: target.pins[1]!.path,
            // direct command networking does not need the managed proxy feature
            readOnlyPaths, hiddenPaths, network: policy.nativeProfile?.network.enabled ? 'host-managed-provider' : 'private-fixture', args }, async prepared => {
            // actual contained native setup independently proves all mounted sources before the paused protocol waits
            if (closing || target.lifetime.signal.aborted || !trustworthy(target) || prepared.helperSha256 !== undefined
                || prepared.modelCatalogSha256 !== undefined || prepared.programSha256 !== program.sha256) throw new Error(unavailable);
          });
          // persist the real prepared birth and origin before exposing the separate start capability
          if (closing || !trustworthy(target) || target.lifetime.signal.aborted || !nativeCurrent(target)) throw new Error(unavailable);
          record(target, 'staged');
          const capability = Object.freeze(Object.create(null) as CodexConductorHostWatchStage['capability']);
          target.stage = Object.freeze({ opened, prepared: target.attempt.prepared, capability });
          capabilities.set(capability, target);
          return target.stage;
        } catch {
          // preserve the unknown allocation and never replay a later request over it
          if (entry !== undefined) {
            entry.lifetime.abort();
            await entry.attempt?.retire().catch(() => undefined);
            try { record(entry, 'held'); } catch { poison(entry); }
          } else closing = true;
          return undefined;
        }
      },
      // own the exact one-use start and acknowledge only the admitted native request enqueue
      async start(capability, admit) {
        const entry = capabilities.get(capability);
        // local process labels and lost or repeated start receipts carry no authority
        if (closing || entry === undefined || entry.phase !== 'staged' || entry.attempt === undefined
            || entry.lifetime.signal.aborted || typeof admit !== 'function' || !trustworthy(entry) || !nativeCurrent(entry)) return 'unknown';
        capabilities.delete(capability);
        try { record(entry, 'start-pending'); }
        catch { poison(entry); return 'unknown'; }
        const attempt = entry.attempt;
        let finish!: (result: 'enqueued' | 'unknown') => void;
        const acknowledged = new Promise<'enqueued' | 'unknown'>(resolve => { finish = resolve; });
        entry.operation = (async () => {
          let withinCommand = false;
          let metadata = 0;
          try {
            // process startup is inaccessible to the Watch caller and still below the command effect gate
            await attempt.release(() => !closing && !entry.lifetime.signal.aborted && trustworthy(entry) && nativeCurrent(entry));
            const channel = watchChannel(attempt, (line, write) => {
              const request: unknown = JSON.parse(line);
              // known only inside isolated app-server stdio, never allowed through another command transport
              if (!isObject(request) || !trustworthy(entry) || entry.lifetime.signal.aborted
                  || entry.phase !== 'start-pending' || !nativeCurrent(entry)) throw new Error(unavailable);
              // initialization metadata is bounded and ordered; no model, helper or arbitrary RPC gets a writer
              if (metadata === 0 && request.method === 'initialize' && typeof request.id === 'string'
                  || metadata === 1 && request.method === 'initialized' && !Object.hasOwn(request, 'id')) {
                metadata++;
                write();
                return;
              }
              const { binding } = entry.opened;
              const expected = { command: ['/bin/bash', '--noprofile', '--norc', '-c', entry.launch.command], cwd: binding.cwd,
                permissionProfile: policy.name, processId: `rac-watch-${binding.watchBirth}`, streamStdoutStderr: true,
                disableOutputCap: true, disableTimeout: true };
              // keep the sidecar effect inside the actual typed runner's synchronous reviewed call stack
              if (!withinCommand || metadata !== 2 || request.method !== 'command/exec' || typeof request.id !== 'string'
                  || !isDeepStrictEqual(request.params, expected)) throw new Error(unavailable);
              const lineSha256 = sha(line);
              let admitted = false;
              let attempted = false;
              let accepting = true;
              try {
                const outcome: unknown = admit(Object.freeze({ opened: entry.opened, prepared: attempt.prepared,
                  commandSha256: entry.commandSha256, lineSha256 }), () => {
                  // a reentrant, asynchronous or stale admission callback cannot enqueue native bytes
                  if (!accepting || attempted || entry.lifetime.signal.aborted || !trustworthy(entry) || !nativeCurrent(entry)) throw new Error(unavailable);
                  attempted = true;
                  entry.lineCommitment = commit('line', lineSha256);
                  record(entry, 'dispatch-unknown');
                  write();
                  admitted = true;
                  return undefined;
                });
                // a later promise resolution is never an effect grant
                if (outcome instanceof Promise) void outcome.catch(() => undefined);
                // a possibly executed command remains unknown after any absent, false or late acknowledgement
                if (outcome !== true || !admitted || entry.lifetime.signal.aborted || !trustworthy(entry)) throw new Error(unavailable);
              } finally { accepting = false; }
              record(entry, 'enqueued');
              finish('enqueued');
            });
            const result = await runCodexCommandWatch(entry.launch, { binding: entry.opened.binding, codexHome: '/role/home',
              channel, revoked: entry.lifetime.signal,
              // the exact command writer proves and commits the actual line independently inside this dispatch
              admit(binding, dispatch) {
                if (!isDeepStrictEqual(binding, entry.opened.binding) || !trustworthy(entry) || withinCommand || entry.lifetime.signal.aborted) return;
                withinCommand = true;
                try { dispatch(); } finally { withinCommand = false; }
              },
            }, line => emit(entry, line));
            // record the observed outcome before racing physical shutdown, but publish it only after reaping
            if (result.kind === 'exited' && entry.phase === 'enqueued' && trustworthy(entry)) entry.exit = result.status;
            // a lost native result during shutdown is not positive interruption
            if (result.kind === 'unavailable') entry.uncertain = true;
            await attempt.retire();
            await attempt.waitForExit();
            // explicit physical retirement owns the terminal receipt rather than racing an RPC completion
            if (entry.retirement !== undefined) return;
            output(entry);
            // a verified native exit is distinct from a locally enqueued request
            if (entry.exit !== undefined && trustworthy(entry)) record(entry, 'exited');
            else record(entry, 'held');
          } catch {
            entry.uncertain = true;
            await attempt.retire().catch(() => undefined);
            // preserve the unknown grant and all observed evidence without reusing the command
            if (entry.retirement === undefined) {
              try { record(entry, 'held'); } catch { poison(entry); }
            }
          } finally { finish('unknown'); }
        })();
        return await acknowledged;
      },
      // derive public status from exact live containment or independently verified terminal state
      status(candidate) {
        const entry = selected(candidate);
        // missing, changed or held evidence is never healthy inactivity
        if (entry === undefined || !trustworthy(entry)) return none;
        if (entry.phase === 'retired' && entry.receipt !== undefined) return entry.receipt;
        if (entry.phase === 'exited' && entry.exit !== undefined) return Object.freeze({ kind: 'exited', opened: entry.opened, status: entry.exit });
        if ((entry.phase === 'staged' || entry.phase === 'start-pending' || entry.phase === 'enqueued') && nativeCurrent(entry)) {
          return Object.freeze({ kind: entry.phase, opened: entry.opened });
        }
        return none;
      },
      // offer one bounded position-addressed read of the actual retained stdout origin
      read(opened, from, limit = maxPageLines) {
        const entry = selected(opened);
        // never read through a missing origin, unbounded cursor or unrelated native owner
        if (entry === undefined || opened.origin === undefined || !trustworthy(entry) || !Number.isSafeInteger(from) || from < 0
            || from > entry.end || !Number.isSafeInteger(limit) || limit < 1 || limit > maxPageLines
            || entry.dirty || !['enqueued', 'exited', 'retired'].includes(entry.phase)) return undefined;
        try {
          // a read-only subscriber never flushes or otherwise mutates owned ring evidence
          const durable = persisted.get(entry)?.output;
          // the retained memory view must still agree with the exact disk evidence
          if (durable !== undefined && readRow(entry.dir, 'stdout.json') !== durable) throw new Error(unavailable);
          return watchPage(entry.opened.origin, entry.lines, entry.end, entry.phase === 'exited' || entry.phase === 'retired', from, limit);
        } catch { poison(entry); return undefined; }
      },
      // request retirement of only an exactly retained Watch generation
      async retire(candidate) {
        const entry = selected(candidate);
        return entry === undefined ? undefined : await retireEntry(entry);
      },
      // explicit owner shutdown retires all known contained sidecars, never on controller disconnect
      async stop() {
        // multiple shutdown callers share one exact ownership release
        if (closed) return true;
        if (stopping !== undefined) return await stopping;
        closing = true;
        stopping = (async () => {
          const terminal = await Promise.all([...commands.values()].map(retireEntry));
          // unavailable exact terminal evidence is not automatic clearance for a new owner
          if (terminal.some(value => value === undefined)) return false;
          closed = true;
          // release only the retained stage and owner descriptor set
          for (const entry of commands.values()) {
            for (const owned of entry.pins) closeSync(owned.fd);
            closeSync(entry.dir.fd);
          }
          closeSync(fixed.fd);
          closeSync(executable);
          key.fill(0);
          return true;
        })();
        try { return await stopping; }
        finally { stopping = undefined; }
      },
    };
    return Object.freeze(api);
  } catch {
    // do not delete unknown artifacts or close descriptors belonging to a previous factory
    if (root !== undefined) closeSync(root.fd);
    // erase only this incomplete factory's executable descriptor and copied key
    if (executableFd !== undefined) closeSync(executableFd);
    key.fill(0);
    return undefined;
  }
}
