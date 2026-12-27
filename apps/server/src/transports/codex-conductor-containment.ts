import { createHash, X509Certificate } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, realpathSync, readdirSync, rmdirSync, statfsSync, statSync, unlinkSync, type BigIntStats } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, realpath, rmdir, unlink, writeFile, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, normalize } from 'node:path';
import type { Readable, Writable } from 'node:stream';

const bwrap = '/usr/bin/bwrap';
const interpreter = '/usr/bin/python3';
const programPath = '/runtime/codex';
const roleHome = '/role/home';
const roleTemp = '/role/tmp';
const roleTempBytes = 128 * 1024 ** 2;
const privateArg0 = '/role/home/tmp/arg0-linux';
const privateArg0Bytes = 1024 * 1024;
const statusFd = 3;
const gateFd = 4;
const readyFd = 5;
const stagingMs = 15_000;
const retireMs = 5_000;
const maximumProgram = 1024 * 1024 * 1024;
const maximumControlFile = 1024 * 1024;
const maximumTransition = 128 * 1024;
const transitionName = 'rac-codex-sandbox-transition';
const namespaces = ['mnt', 'pid', 'user', 'ipc', 'uts', 'net'] as const;
const fixedRoots = ['/usr', '/etc', '/proc', '/dev', '/sys', '/run', '/mnt', '/role', '/runtime', '/bin', '/sbin', '/lib', '/lib64'];
const directSystemFilesystems = new Set(['ext4', 'xfs', 'tmpfs']);
const systemRuntimeSupport = ['/usr/sbin', '/usr/lib64', '/usr/libexec', '/usr/lib/locale', '/usr/lib/ssl',
  '/usr/lib/git-core', '/usr/share/git-core', '/usr/share/locale', '/usr/share/zoneinfo',
  '/usr/share/ca-certificates', '/usr/local/share/ca-certificates'];
// close ambient inherited descriptors before announcing readiness
const closeStagingDescriptors = [
  'keep={0,1,2,*map(int,sys.argv.pop(1).split(","))}',
  'fds=os.listdir("/proc/self/fd")',
  'len(fds)<=1024 or os._exit(75)',
  '[os.closerange(fd,fd+1) for fd in map(int,fds) if fd not in keep]',
].join(';');
// bwrap's block fd also releases on eof, so an isolated shim requires an explicit byte
const gateScript = [
  'import os,sys',
  closeStagingDescriptors,
  'fd,ready=map(int,sys.argv[1:3])',
  'os.write(ready,bytes((1,)))',
  'os.close(ready)',
  'os.read(fd,1)==bytes((1,)) or os._exit(75)',
  'os.close(fd)',
  'os.execv(sys.argv[3],sys.argv[3:])',
].join(';');
// replace the source slot with a sealed read-only capability before readiness
const transitionGateScript = [
  'import fcntl,hashlib,os,sys',
  closeStagingDescriptors,
  'fd,ready,source=map(int,sys.argv[1:4])',
  `payload=os.pread(source,${maximumTransition + 1},0)`,
  `(0<len(payload)<=${maximumTransition} and hashlib.sha256(payload).hexdigest()==sys.argv[4]) or os._exit(75)`,
  `sealed=os.memfd_create("${transitionName}",os.MFD_ALLOW_SEALING)`,
  'os.write(sealed,payload)==len(payload) or os._exit(75)',
  'seals=fcntl.F_SEAL_SEAL|fcntl.F_SEAL_WRITE|fcntl.F_SEAL_GROW|fcntl.F_SEAL_SHRINK',
  'fcntl.fcntl(sealed,fcntl.F_ADD_SEALS,seals)',
  'readonly=os.open("/proc/self/fd/"+str(sealed),os.O_RDONLY|os.O_CLOEXEC)',
  'os.close(sealed)',
  'os.dup2(readonly,source,inheritable=True)',
  'os.close(readonly)',
  'os.write(ready,bytes((1,)))',
  'os.close(ready)',
  'os.read(fd,1)==bytes((1,)) or os._exit(75)',
  'os.close(fd)',
  'os.environ["CODEX_RAC_SANDBOX_TRANSITION_FD"]=str(source)',
  'os.execv(sys.argv[5],sys.argv[5:])',
].join(';');
// independently verify the actual kernel seals and immutable bytes from the host
const verifyTransitionScript = [
  'import fcntl,hashlib,os,sys',
  'seals=fcntl.F_SEAL_SEAL|fcntl.F_SEAL_WRITE|fcntl.F_SEAL_GROW|fcntl.F_SEAL_SHRINK',
  'fcntl.fcntl(3,fcntl.F_GET_SEALS)==seals or os._exit(75)',
  `payload=os.pread(3,${maximumTransition + 1},0)`,
  `(0<len(payload)<=${maximumTransition} and hashlib.sha256(payload).hexdigest()==sys.argv[1]) or os._exit(75)`,
].join(';');

export type CodexConductorFile = Readonly<{ path: string; sha256: string }>;
type SandboxTransition = CodexConductorFile & Readonly<{ device: string; inode: string }>;
export type CodexConductorContainmentSpec = Readonly<{
  program: CodexConductorFile;
  helper?: CodexConductorFile;
  config: CodexConductorFile;
  requirements: CodexConductorFile;
  egress: CodexConductorFile;
  /** explicitly provisioned public certificate authorities, never private keys */
  certificateAuthority?: CodexConductorFile;
  /** frozen no-effect worker model catalog rather than mutable role home data */
  modelCatalog?: CodexConductorFile;
  /** private cold-resume input that is never mounted in the role view */
  sandboxTransition?: SandboxTransition;
  credentialDirectory?: string;
  /** exact independently pinned credential source when the owner supplies an identity */
  credentialDirectoryIdentity?: Readonly<{ device: string; inode: string; uid: number }>;
  cwd: string;
  homeSource: string;
  tempSource: string;
  /** overlays of already mapped workspace paths only */
  readOnlyPaths: readonly string[];
  hiddenPaths: readonly string[];
  network: 'host-managed-provider' | 'private-fixture';
  args: readonly string[];
}>;
export type CodexConductorBirth = Readonly<{ pid: number; startTime: string; bootId: string }>;
export type CodexConductorNamespaceObservation = Readonly<{
  birth: CodexConductorBirth;
  namespaces: Readonly<Record<typeof namespaces[number], string>>;
  root: Readonly<{ device: string; inode: string }>;
  namespacePid: number;
  parentPid: number;
  children: readonly number[];
  mountsSha256: string;
  descriptorsSha256: string;
}>;
export type CodexConductorPrepared = Readonly<{
  schema: 'rac-codex-conductor-prepared/v1';
  monitor: CodexConductorBirth;
  init: CodexConductorNamespaceObservation;
  invocationSha256: string;
  programSha256: string;
  helperSha256?: string;
  configSha256: string;
  requirementsSha256: string;
  egressSha256: string;
  certificateAuthoritySha256?: string;
  modelCatalogSha256?: string;
  sandboxTransitionSha256?: string;
  network: CodexConductorContainmentSpec['network'];
}>;
export type CodexConductorContainment = Readonly<{
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  prepared: CodexConductorPrepared;
  release(admit?: () => boolean, withEnqueue?: (enqueue: () => undefined) => boolean): Promise<CodexConductorNamespaceObservation>;
  observe(): CodexConductorNamespaceObservation;
  /** monitor-only outcome; use retire for namespace terminal proof */
  waitForExit(): Promise<Readonly<{ code: number | null; signal: NodeJS.Signals | null }>>;
  retire(): Promise<void>;
  neverReleased(): boolean;
}>;

type Identity = Readonly<{ dev: bigint; ino: bigint }>;
type Fingerprint = Readonly<{ sha256: string; maximum: number }>;
type Mount = Readonly<{
  target: string;
  source: FileHandle;
  identity: Identity;
  readOnly: boolean;
  copy?: Fingerprint;
  executable?: Fingerprint;
  system?: true;
}>;
type StagedExecutable = { name: string; identity: Identity; handle?: FileHandle; seal?: BigIntStats };
type ExecutableStage = { path: string; directory: FileHandle; identity: Identity; files: StagedExecutable[] };
type Mask = Readonly<{ target: string; oldIdentity: Identity; directory: boolean }>;
type MountRow = Readonly<{ target: string; type: string; readOnly: boolean; options: readonly string[] }>;
type ContainmentRetirement = Pick<CodexConductorContainment, 'retire' | 'waitForExit' | 'neverReleased'>;
type Arg0Backing = Readonly<{ home: Mount; parent: FileHandle; directory: FileHandle;
  parentIdentity: BigIntStats; identity: BigIntStats }>;

// hash private metadata without returning its raw contents
function digest(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

// compare exact component boundaries
function beneath(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

// classify absence without conflating permissions or invalid proc evidence
function absent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

// select the installed python abi and supporting system paths without loading site code
function systemRuntimeSources(): ReadonlyArray<{ path: string; directory: boolean; optional?: true }> {
  const result = spawnSync(interpreter, ['-I', '-S', '-B', '-c',
    'import sys;print(sys.implementation._multiarch);print(sys.platlibdir);print(sys.version_info.major,sys.version_info.minor,sep=".")'],
    { cwd: '/', env: { LANG: 'C.UTF-8' }, encoding: 'utf8', maxBuffer: 1024, timeout: 2000 });
  const [abi, libdir, version, ...extra] = result.stdout?.trimEnd().split('\n') ?? [];
  // an opaque host layout never falls back to mounting the entire system tree
  if (result.status !== 0 || extra.length > 0 || abi === undefined || !/^[a-z0-9_-]{1,60}-linux-gnu[a-z0-9]*$/u.test(abi)
      || (libdir !== 'lib' && libdir !== 'lib64') || version === undefined || !/^3\.\d{1,3}$/u.test(version)) throw new Error('Conductor system runtime layout unavailable');
  return [
    { path: '/usr/bin', directory: true },
    { path: `/usr/lib/${abi}`, directory: true },
    { path: `/usr/${libdir}/python${version}`, directory: true },
    { path: `/usr/${libdir}/python${version.replace('.', '')}.zip`, directory: false, optional: true },
    ...systemRuntimeSupport.map(path => ({ path, directory: true, optional: true as const }))
  ];
}

// reject malformed selectors before checking the host filesystem
function checkPath(path: string): void {
  // canonical selectors exclude traversal and control characters
  if (!isAbsolute(path) || path === '/' || normalize(path) !== path || path.endsWith('/') || /[\x00-\x1f\x7f\\]/u.test(path) || Buffer.byteLength(path) > 4096) throw new Error('Conductor containment path invalid');
}

// compare exact opened objects rather than path strings
function same(left: Identity, right: Identity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

// pin a canonical directory or single-link regular file, never a symlink
async function pin(path: string, directory: boolean): Promise<FileHandle> {
  checkPath(path);
  // final component and ancestors must match the selected canonical source
  if (await realpath(path) !== path) throw new Error('Conductor containment source aliased');
  const entry = await lstat(path, { bigint: true });
  // special files and aliases cannot become mount inputs
  if (directory ? !entry.isDirectory() : !entry.isFile() || entry.nlink !== 1n) throw new Error('Conductor containment source unavailable');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (directory ? constants.O_DIRECTORY : 0));
  try {
    const opened = await handle.stat({ bigint: true });
    // pinning must not accept an inode changed by a parent rename
    if (!same(entry, opened) || await realpath(path) !== path || !same(opened, await lstat(path, { bigint: true }))) throw new Error('Conductor containment source changed');
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

// bound a positional stream and retain the fd offset for bubblewrap
async function fileDigest(handle: FileHandle, maximum: number): Promise<string> {
  const before = await handle.stat({ bigint: true });
  // staging never hashes an unbounded source or a special file
  if (!before.isFile() || before.size > BigInt(maximum)) throw new Error('Conductor containment file exceeds bound');
  const hash = createHash('sha256');
  let count = 0;
  // include one byte past the original size to detect growth during streaming
  for await (const part of handle.createReadStream({ autoClose: false, start: 0, end: Number(before.size) })) {
    count += part.length;
    hash.update(part);
  }
  const after = await handle.stat({ bigint: true });
  // reject mutation during verification before an admitted digest is compared
  if (BigInt(count) !== before.size || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw new Error('Conductor containment file changed');
  return hash.digest('hex');
}

// keep executable dentries named so sandboxed native self-aliases resolve
async function openExecutableStage(): Promise<ExecutableStage> {
  const path = await mkdtemp('/tmp/rac-codex-exec-');
  const directory = await pin(path, true);
  try {
    const identity = await directory.stat({ bigint: true });
    // this private host scratch directory is never a guest mount source
    if (!identity.isDirectory() || Number(identity.uid) !== process.getuid?.() || (identity.mode & 0o7777n) !== 0o700n) throw new Error('Conductor executable staging unavailable');
    return { path, directory, identity, files: [] };
  } catch (error) {
    await directory.close();
    throw error;
  }
}

// constrain mutations and retirement to the pinned host scratch directory
function stageRoot(stage: ExecutableStage): string {
  const observed = lstatSync(stage.path, { bigint: true });
  // do not follow a replacement of the private directory
  if (!observed.isDirectory() || !same(observed, stage.identity) || (observed.mode & 0o7777n) !== 0o700n
      || Number(observed.uid) !== process.getuid?.() || !same(observed, fstatSync(stage.directory.fd, { bigint: true }))) {
    throw new Error('Conductor executable staging root changed');
  }
  return `/proc/self/fd/${stage.directory.fd}`;
}

// compare a named staged object without interpreting its path as authority
function namedExecutable(stage: ExecutableStage, file: StagedExecutable): BigIntStats {
  const actual = lstatSync(join(stageRoot(stage), file.name), { bigint: true });
  // unrelated or aliased entries cannot mount, release or be removed
  if (!actual.isFile() || !same(actual, file.identity) || actual.nlink !== 1n || Number(actual.uid) !== process.getuid?.()
      || file.handle !== undefined && !same(actual, fstatSync(file.handle.fd, { bigint: true }))) {
    throw new Error('Conductor executable staging entry changed');
  }
  return actual;
}

// copy expected bytes with a fixed ceiling and no writable alias to the source
async function copyExecutable(input: FileHandle, output: FileHandle, expected: Fingerprint): Promise<void> {
  const before = await input.stat({ bigint: true });
  // an empty or growing object cannot spend more than the admitted maximum
  if (!before.isFile() || before.size < 1n || before.size > BigInt(expected.maximum)) throw new Error('Conductor containment file exceeds bound');
  const hash = createHash('sha256');
  let size = 0;
  // read one extra byte to detect growth without copying it
  for await (const bytes of input.createReadStream({ autoClose: false, start: 0, end: Number(before.size) }) as AsyncIterable<Buffer>) {
    size += bytes.length;
    // never write bytes beyond the exact bounded snapshot
    if (BigInt(size) > before.size) throw new Error('Conductor containment fingerprint changed');
    hash.update(bytes);
    let offset = 0;
    // handle a partial filesystem write without changing the admitted source bytes
    while (offset < bytes.length) {
      const { bytesWritten } = await output.write(bytes, offset, bytes.length - offset, null);
      // a failed or zero-length write cannot establish an immutable copy
      if (bytesWritten <= 0) throw new Error('Conductor executable staging write failed');
      offset += bytesWritten;
    }
  }
  const after = await input.stat({ bigint: true });
  // both byte identity and source stability must precede executable permission
  if (BigInt(size) !== before.size || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs
      || hash.digest('hex') !== expected.sha256) throw new Error('Conductor containment fingerprint changed');
}

// separately pin a closed writer's named executable for the namespace lifetime
async function stageExecutable(stage: ExecutableStage, source: CodexConductorFile, name: 'codex' | 'codex-code-mode-host', maximum: number): Promise<Mount> {
  const expected = { sha256: source.sha256, maximum };
  const input = await pin(source.path, false);
  try {
    const writer = await open(join(stageRoot(stage), name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    let entry: StagedExecutable;
    try {
      entry = { name, identity: await writer.stat({ bigint: true }) };
      stage.files.push(entry);
      await copyExecutable(input, writer, expected);
      await writer.chmod(0o555);
    } finally {
      await writer.close();
    }
    const mounted = await pin(join(stage.path, name), false);
    entry.handle = mounted;
    // adoption requires the original approved read-only executable inode
    entry.seal = namedExecutable(stage, entry);
    if ((entry.seal.mode & 0o7777n) !== 0o555n) throw new Error('Conductor executable staging mode changed');
    return { target: `/runtime/${name}`, source: mounted, identity: entry.identity, readOnly: true, executable: expected };
  } finally {
    await input.close();
  }
}

// remove only this private stage's original entries after exact process retirement
function cleanExecutableStage(stage: ExecutableStage): void {
  const pinned = stageRoot(stage);
  const entries = readdirSync(pinned).sort();
  // preserve the entire stage when any entry was replaced, removed or added
  if (JSON.stringify(entries) !== JSON.stringify(stage.files.map(file => file.name).sort())) throw new Error('Conductor executable cleanup unproved');
  for (const file of stage.files) namedExecutable(stage, file);
  // cleanup has no await gaps and never traverses the directory tree
  for (const file of stage.files) {
    namedExecutable(stage, file);
    unlinkSync(join(pinned, file.name));
  }
  stageRoot(stage);
  rmdirSync(stage.path);
}

// validate and copy the same bounded snapshot to an unlinked read-only descriptor
async function frozenData(file: CodexConductorFile, maximum: number, validate?: (bytes: Buffer) => void,
  privateSource?: SandboxTransition): Promise<FileHandle> {
  const input = await pin(file.path, false);
  const value = Buffer.alloc(maximum + 1);
  let bytes: Buffer;
  try {
    const before = await input.stat({ bigint: true });
    // one regular-file read is bounded independently of the current stat size
    const count = (await input.read(value, 0, value.length, 0)).bytesRead;
    const after = await input.stat({ bigint: true });
    bytes = value.subarray(0, count);
    // parsing and projection must use exactly the bytes of the admitted digest
    if (count > maximum || before.size !== BigInt(count) || before.size !== after.size
        || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs
        || digest(bytes) !== file.sha256) throw new Error('Conductor containment data selection changed');
    // the transition belongs to the exact private single-link staging inode
    if (privateSource !== undefined) {
      const named = lstatSync(file.path, { bigint: true });
      // deny changes to the name or custody even when bytes still match
      if (count === 0 || String(before.dev) !== privateSource.device || String(before.ino) !== privateSource.inode
        || !named.isFile() || !same(named, before) || named.size !== before.size
        || named.ctimeNs !== before.ctimeNs || named.mtimeNs !== before.mtimeNs
        || before.nlink !== 1n || (before.mode & 0o7777n) !== 0o600n || Number(before.uid) !== process.getuid?.()
        || realpathSync(file.path) !== file.path) throw new Error('Conductor transition custody unavailable');
    }
    validate?.(bytes);
  } finally {
    await input.close();
  }
  const temporary = await mkdtemp('/tmp/rac-codex-data-');
  const path = join(temporary, 'snapshot');
  let frozen: FileHandle | undefined;
  try {
    await writeFile(path, bytes, { flag: 'wx', mode: 0o400 });
    frozen = await pin(path, false);
    await unlink(path);
    await rmdir(temporary);
    // no visible path remains while the reopened snapshot is verified
    if (await fileDigest(frozen, maximum) !== file.sha256) throw new Error('Conductor containment data copy changed');
    return frozen;
  } catch (error) {
    await frozen?.close().catch(() => undefined);
    await unlink(path).catch(() => undefined);
    await rmdir(temporary).catch(() => undefined);
    throw error;
  }
}

// accept only public ca certificates in the exact bounded snapshot
function publicCertificates(bytes: Buffer): void {
  const text = bytes.toString('latin1');
  const pem = /-----BEGIN CERTIFICATE-----\r?\n([A-Za-z0-9+/=\r\n]+)\r?\n-----END CERTIFICATE-----/gu;
  const blocks = [...text.matchAll(pem)];
  // no opaque directives or additional pem objects enter the native view
  if (blocks.length === 0 || blocks.length > 128 || /[^ \t\r\n]/u.test(text.replace(pem, ''))) throw new Error('Conductor certificate authorities unavailable');
  // validate each public certificate without accepting a leaf as a new authority
  for (const [, body] of blocks) {
    const base64 = body!.replace(/[\r\n]/gu, '');
    const der = Buffer.from(base64, 'base64');
    const certificate = new X509Certificate(der);
    // malformed objects and end-entity certificates do not grant trust
    if (!certificate.ca || der.toString('base64') !== base64 || !certificate.raw.equals(der)) throw new Error('Conductor certificate authorities unavailable');
  }
}

// snapshot a kernel birth together with its task state
function processStat(pid: number): { birth: CodexConductorBirth; state: string; parentPid: number } {
  // a pid selector is never interpolated without checking its range
  if (!Number.isSafeInteger(pid) || pid < 2) throw new Error('Conductor process selector invalid');
  const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const end = raw.lastIndexOf(')');
  const fields = raw.slice(end + 2).split(' ');
  // validate all fields used for process authority or terminal evidence
  if (end < 0 || !/^[RSDTZtXxKWPIN]$/u.test(fields[0] ?? '') || !/^\d+$/u.test(fields[1] ?? '') || !/^\d+$/u.test(fields[19] ?? '')) throw new Error('Conductor process birth unavailable');
  const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  // a reboot is not the same birth even if its pid and jiffy repeat
  if (!/^[a-f0-9-]{36}$/u.test(bootId)) throw new Error('Conductor boot identity unavailable');
  return { birth: Object.freeze({ pid, startTime: fields[19]!, bootId }), state: fields[0]!, parentPid: Number(fields[1]) };
}

// a vanished or reaped namespace init cannot acquire new descendants
function live(expected: CodexConductorBirth): boolean {
  try {
    const current = processStat(expected.pid);
    // a different birth does not keep this attempt alive
    if (current.birth.startTime !== expected.startTime || current.birth.bootId !== expected.bootId) return false;
    // a zombie group leader is not terminal until all of its other threads are gone
    return !/^[ZXx]$/u.test(current.state) || readdirSync(`/proc/${expected.pid}/task`).some(tid => tid !== String(expected.pid));
  } catch (error) {
    // an unreadable kernel record is uncertain rather than proof of exit
    if (absent(error)) return false;
    throw error;
  }
}

// read the selected proc records and independently recheck birth
function observe(expected: CodexConductorBirth): CodexConductorNamespaceObservation {
  // no stale pid or zombie can supply active evidence
  if (!live(expected)) throw new Error('Conductor process changed');
  const prefix = `/proc/${expected.pid}`;
  const status = readFileSync(`${prefix}/status`, 'utf8');
  const namespacePid = Number(/^NSpid:[\t ]+([\d\t ]+)$/mu.exec(status)?.[1]?.trim().split(/\s+/u).at(-1));
  const lineage = Object.fromEntries(namespaces.map(name => [name, readlinkSync(`${prefix}/ns/${name}`)])) as Record<typeof namespaces[number], string>;
  const root = statSync(`${prefix}/root`, { bigint: true });
  const children = [...new Set(readdirSync(`${prefix}/task`).flatMap(tid => {
    try {
      return readFileSync(`${prefix}/task/${tid}/children`, 'utf8').trim().split(/\s+/u).filter(Boolean).map(Number);
    } catch (error) {
      // runtime threads may retire between enumeration and inspection
      if (absent(error)) return [];
      throw error;
    }
  }))].sort((left, right) => left - right);
  const fds = descriptorSnapshot(prefix);
  const mounts = readFileSync(`${prefix}/mountinfo`, 'utf8');
  const { parentPid } = processStat(expected.pid);
  // neither task exit nor a malformed count can complete the observation
  if (!live(expected) || !Number.isSafeInteger(namespacePid) || namespacePid < 1 || children.some(pid => !Number.isSafeInteger(pid) || pid < 2)) throw new Error('Conductor process observation changed');
  return Object.freeze({
    birth: expected, namespaces: Object.freeze(lineage), root: Object.freeze({ device: String(root.dev), inode: String(root.ino) }),
    namespacePid, parentPid, children: Object.freeze(children), mountsSha256: digest(mounts), descriptorsSha256: digest(JSON.stringify(fds)),
  });
}

// describe only open numeric descriptors; runtime-owned descriptors can close during observation
function descriptorSnapshot(prefix: string): Array<readonly [string, string, string]> {
  return readdirSync(`${prefix}/fd`).filter(value => /^\d+$/u.test(value)).sort().flatMap(fd => {
    try {
      return [[fd, readlinkSync(`${prefix}/fd/${fd}`), readFileSync(`${prefix}/fdinfo/${fd}`, 'utf8')] as const];
    } catch (error) {
      // a disappearing fd is not an open capability
      if (absent(error)) return [];
      throw error;
    }
  });
}

// collect a bounded startup frame from the fixed monitor status stream
async function startup(input: Readable, child: ChildProcess): Promise<number> {
  return await new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    let settled = false;
    // staging is operationally bounded and does not include any operator answer
    const timer = setTimeout(() => finish(new Error('Conductor namespace startup timed out')), stagingMs);
    // release listeners once without disturbing the monitor's terminal frame
    const finish = (error?: Error, pid?: number): void => {
      // asynchronous exit and status may arrive in either order
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.off('data', data);
      input.off('end', ended);
      input.off('error', failed);
      child.off('error', failed);
      child.off('exit', ended);
      error === undefined ? resolve(pid!) : reject(error);
    };
    const failed = (): void => finish(new Error('Conductor namespace startup channel failed'));
    const ended = (): void => finish(new Error('Conductor namespace exited before staging'));
    // the document can span multiple reads or lines
    const data = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      // a malformed or oversized startup record cannot nominate a process
      if (buffer.length > 4096) { failed(); return; }
      const closing = buffer.indexOf(0x7d);
      // a complete flat startup document ends at the first closing brace
      if (closing < 0) return;
      try {
        const value: unknown = JSON.parse(buffer.subarray(0, closing + 1).toString());
        // status nominates a candidate only; kernel proof is still required
        if (typeof value !== 'object' || value === null || !('child-pid' in value) || !Number.isSafeInteger(value['child-pid']) || Number(value['child-pid']) < 2) { failed(); return; }
        finish(undefined, Number(value['child-pid']));
      } catch {
        failed();
      }
    };
    input.on('data', data);
    input.once('end', ended);
    input.once('error', failed);
    child.once('error', failed);
    child.once('exit', ended);
  });
}

// poll only the exact expected kernel transition while the effect gate remains closed
async function waitFor(check: () => boolean, timeoutMs: number, failure: string): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  // the timer bounds staging or terminal proof rather than model execution
  while (!check()) {
    // preserve uncertainty on timeout rather than supplying a false receipt
    if (performance.now() >= deadline) throw new Error(failure);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

// wait for the fixed shim to close its readiness fd without releasing the command
async function waitForShim(input: Readable): Promise<void> {
  let count = 0;
  // startup on this dedicated pipe cannot be substituted by native output
  const timer = setTimeout(() => input.destroy(new Error('Conductor staging shim unavailable')), stagingMs);
  try {
    // accept only one positive byte before eof
    for await (const value of input as AsyncIterable<Buffer>) {
      count += value.length;
      // no other content is a readiness event
      if (count !== 1 || value[0] !== 1) throw new Error('Conductor staging shim readiness invalid');
    }
    // eof without the explicit byte is a failure
    if (count !== 1) throw new Error('Conductor staging shim did not report readiness');
  } finally {
    clearTimeout(timer);
  }
}

// inspect an exact exec transition, tolerating only its transient missing exe
function matchesExecutable(task: CodexConductorBirth, expected: Identity): boolean {
  // a reused pid cannot satisfy the executable comparison
  if (!live(task)) throw new Error('Conductor process exited before exec proof');
  try {
    return same(expected, statSync(`/proc/${task.pid}/exe`, { bigint: true }));
  } catch (error) {
    // an exec transformation can temporarily hide the symlink
    if (absent(error)) return false;
    throw error;
  }
}

// observe the owner-held staging gate before any role program is run
function verifyGate(init: CodexConductorBirth, applicationFds: ReadonlyMap<number, FileHandle>, command: readonly string[],
  transition?: Readonly<{ fd: number; sha256: string }>): void {
  const prefix = `/proc/${init.pid}`;
  const status = readFileSync(`${prefix}/status`, 'utf8');
  // require no capabilities and no privilege gain before trusting the staged process
  if (!/^NoNewPrivs:[\t ]+1$/mu.test(status) || !/^CapEff:[\t ]+0+$/mu.test(status) || !/^CapPrm:[\t ]+0+$/mu.test(status)
      || !/^Threads:[\t ]+1$/mu.test(status)) throw new Error('Conductor staged process privilege ceiling unavailable');
  const cmdline = readFileSync(`${prefix}/cmdline`).toString();
  // the expected interpreter must be running the fixed isolated shim, not another command
  if (cmdline !== `${command.join('\0')}\0`) throw new Error('Conductor startup program changed');
  const expected = new Set(['0', '1', '2', String(gateFd), ...[...applicationFds.keys()].map(String)]);
  // admit the extra slot only for a selected cold transition
  if (transition !== undefined) expected.add(String(transition.fd));
  const actual = descriptorSnapshot(prefix);
  // after readiness, no interpreter startup descriptor may outlive the shim
  if (actual.length !== expected.size || actual.some(([fd]) => !expected.has(fd))) throw new Error('Conductor staged descriptor set changed');
  // permitted capabilities must be the picked read-only objects
  for (const [fd, handle] of applicationFds) {
    const flags = actual.find(([number]) => number === String(fd))?.[2].match(/^flags:[\t ]+([0-7]+)$/mu)?.[1];
    // the staged fd cannot be substituted by a mutable unrelated object
    if (flags === undefined || (parseInt(flags, 8) & 3) !== constants.O_RDONLY || !same(statSync(`/proc/${process.pid}/fd/${handle.fd}`, { bigint: true }), statSync(`${prefix}/fd/${fd}`, { bigint: true }))) throw new Error('Conductor staged capability changed');
  }
  // authenticate the actual one-use fd rather than the staging source
  if (transition !== undefined) {
    const entry = actual.find(([fd]) => fd === String(transition.fd));
    const flags = entry?.[2].match(/^flags:[\t ]+([0-7]+)$/mu)?.[1];
    // native receives a read-only descriptor at offset zero
    if (entry?.[1] !== `/memfd:${transitionName} (deleted)` || flags === undefined
      || (parseInt(flags, 8) & 3) !== constants.O_RDONLY || !/^pos:[\t ]+0$/mu.test(entry[2])) throw new Error('Conductor staged transition descriptor changed');
    const selected = `${prefix}/fd/${transition.fd}`;
    const reopened = openSync(selected, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(reopened, { bigint: true });
      // proc must point to the exact anonymous regular file
      if (!stat.isFile() || stat.nlink !== 0n || stat.size < 1n || stat.size > BigInt(maximumTransition)
        || !same(stat, statSync(selected, { bigint: true }))) throw new Error('Conductor staged transition identity unavailable');
      const verified = spawnSync(interpreter, ['-I', '-S', '-B', '-c', verifyTransitionScript, transition.sha256],
        { cwd: '/', env: { LANG: 'C.UTF-8' }, stdio: ['ignore', 'ignore', 'ignore', reopened], timeout: 2000 });
      // positive readback is bound to the unchanged staging process and fd
      if (verified.status !== 0 || !live(init) || !same(stat, statSync(selected, { bigint: true }))) throw new Error('Conductor staged transition seals unavailable');
    } finally { closeSync(reopened); }
  }
}

// parse the kernel mount table without relying on the command's argument claims
function mountRows(pid: number): MountRow[] {
  return readFileSync(`/proc/${pid}/mountinfo`, 'utf8').trim().split('\n').map(line => {
    const [left, right] = line.split(' - ');
    const fields = left?.split(' ') ?? [];
    const type = right?.split(' ')[0];
    // mountinfo escapes whitespace and backslashes as octal
    if (fields[4] === undefined || fields[5] === undefined || type === undefined) throw new Error('Conductor mount table unavailable');
    const options = fields[5].split(',');
    return { target: fields[4].replace(/\\([0-7]{3})/gu, (_, octal: string) => String.fromCharCode(parseInt(octal, 8))), type, readOnly: options.includes('ro'), options };
  });
}

// retain only empty owner-private backing directories, never native-created helper links
async function prepareArg0Backing(home: Mount, owned: FileHandle[]): Promise<Arg0Backing> {
  let parent = home.source;
  const chain: FileHandle[] = [];
  const uid = fstatSync(home.source.fd, { bigint: true }).uid;
  // every fixed component is opened without following a preexisting alias
  for (const name of ['tmp', 'arg0-linux']) {
    const target = `/proc/self/fd/${parent.fd}/${name}`;
    try { await mkdir(target, { mode: 0o700 }); }
    catch (error) {
      // only an existing exact private directory can be reused
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const handle = await open(target, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    owned.push(handle);
    chain.push(handle);
    const current = await handle.stat({ bigint: true });
    // a foreign inode, link or writable directory cannot select an app scratch mount
    if (!current.isDirectory() || current.dev !== home.identity.dev || current.uid !== uid
        || (current.mode & 0o7777n) !== 0o700n || !same(current, lstatSync(target, { bigint: true }))) throw new Error('Conductor private helper backing unavailable');
    const names = readdirSync(`/proc/self/fd/${handle.fd}`);
    // neither a leftover alias nor unrelated data can be hidden behind the new mount
    if (name === 'tmp' ? names.some(entry => entry !== 'arg0-linux') : names.length !== 0) throw new Error('Conductor private helper backing occupied');
    await handle.sync();
    await parent.sync();
    parent = handle;
  }
  return { home, parent: chain[0]!, directory: chain[1]!, parentIdentity: fstatSync(chain[0]!.fd, { bigint: true }),
    identity: fstatSync(chain[1]!.fd, { bigint: true }) };
}

// verify the actual bounded mount rather than trusting bubblewrap arguments or a stored label
function verifyPrivateArg0(pid: number, backing: Arg0Backing, rows: readonly MountRow[]): void {
  const { home } = backing;
  const uid = fstatSync(home.source.fd, { bigint: true }).uid;
  const selected = rows.filter(row => row.target === privateArg0);
  // only one planned private mount may obscure the fixed backing stub
  if (selected.length !== 1 || selected[0]!.type !== 'tmpfs' || selected[0]!.readOnly
      || !['rw', 'nosuid', 'nodev'].every(flag => selected[0]!.options.includes(flag))) throw new Error('Conductor private helper mount unavailable');
  const guest = `/proc/${pid}/root${privateArg0}`;
  const actual = lstatSync(guest, { bigint: true });
  const stub = lstatSync(`/proc/self/fd/${home.source.fd}/tmp/arg0-linux`, { bigint: true });
  const parent = lstatSync(`/proc/self/fd/${home.source.fd}/tmp`, { bigint: true });
  const capacity = statfsSync(guest, { bigint: true });
  // the app scratch is distinct, initially empty and inaccessible to other host users
  if (!actual.isDirectory() || !stub.isDirectory() || !parent.isDirectory() || actual.uid !== uid || stub.uid !== uid || parent.uid !== uid
      || !same(parent, backing.parentIdentity) || !same(parent, fstatSync(backing.parent.fd, { bigint: true }))
      || !same(stub, backing.identity) || !same(stub, fstatSync(backing.directory.fd, { bigint: true }))
      || (actual.mode & 0o7777n) !== 0o700n || (stub.mode & 0o7777n) !== 0o700n || (parent.mode & 0o7777n) !== 0o700n
      || actual.dev === stub.dev || capacity.type !== 0x01021994n || capacity.blocks * capacity.bsize !== BigInt(privateArg0Bytes)
      || readdirSync(guest).length !== 0 || readdirSync(`/proc/self/fd/${home.source.fd}/tmp/arg0-linux`).length !== 0) throw new Error('Conductor private helper mount changed');
}

// verify the bounded scratch mount without assuming an idle model leaves it empty
function verifyScratchMount(pid: number, source: Pick<BigIntStats, 'dev' | 'uid'>, rows: readonly MountRow[]): string {
  const selected = rows.filter(row => row.target === roleTemp);
  const guest = `/proc/${pid}/root${roleTemp}`;
  const actual = lstatSync(guest, { bigint: true });
  const capacity = statfsSync(guest, { bigint: true });
  // the private runtime mount must not alias the signed profile's durable stub
  if (selected.length !== 1 || selected[0]!.type !== 'tmpfs' || selected[0]!.readOnly
      || !['rw', 'nosuid', 'nodev'].every(flag => selected[0]!.options.includes(flag))
      || !actual.isDirectory() || actual.uid !== source.uid || (actual.mode & 0o7777n) !== 0o700n
      || actual.dev === source.dev || capacity.type !== 0x01021994n || capacity.blocks * capacity.bsize !== BigInt(roleTempBytes)
      || rows.some(row => row.target.startsWith(roleTemp + '/'))) throw new Error('Conductor private scratch mount changed');
  return guest;
}

// recheck the live scratch under the already selected native birth
export function codexConductorPrivateTempCurrent(pid: number, backing: Readonly<{ device: string; uid: number }>): boolean {
  try {
    verifyScratchMount(pid, { dev: BigInt(backing.device), uid: BigInt(backing.uid) }, mountRows(pid));
    return true;
  } catch { return false; }
}

// before release require both the exact durable stub and the scratch to be empty
function verifyPrivateTemp(pid: number, backing: Mount & { backingPath: string }, rows: readonly MountRow[]): void {
  const source = fstatSync(backing.source.fd, { bigint: true });
  const named = lstatSync(backing.backingPath, { bigint: true });
  const guest = verifyScratchMount(pid, source, rows);
  if (!source.isDirectory() || !same(source, backing.identity) || source.uid !== BigInt(process.getuid?.() ?? -1)
      || (source.mode & 0o7777n) !== 0o700n || !same(source, named) || named.uid !== source.uid || named.mode !== source.mode
      || readdirSync(`/proc/self/fd/${backing.source.fd}`).length !== 0 || readdirSync(guest).length !== 0) throw new Error('Conductor private scratch mount changed');
}

// verify exact bytes and readonly executable mode in the actual guest view
async function verifyMountedFile(pid: number, mount: Mount): Promise<void> {
  const expected = mount.executable ?? mount.copy;
  const actual = `/proc/${pid}/root${mount.target}`;
  // an ordinary bind needs only the pinned source identity
  if (expected === undefined) {
    if (!same(mount.identity, statSync(actual, { bigint: true }))) throw new Error('Conductor namespace mount source changed');
    return;
  }
  const handle = await open(actual, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const metadata = await handle.stat({ bigint: true });
    // named executables must still be the exact approved inode and remain linked
    if ((metadata.mode & 0o7777n) !== (mount.executable === undefined ? 0o444n : 0o555n)
        || mount.executable !== undefined && (!same(mount.identity, metadata) || metadata.nlink !== 1n)
        || await fileDigest(handle, expected.maximum) !== expected.sha256) throw new Error('Conductor namespace copy changed');
  } finally {
    await handle.close();
  }
}

// require an isolated root and reject unplanned recursive mounts under private storage
async function verifyMounts(pid: number, mounts: readonly Mount[], masks: readonly Mask[], arg0: Arg0Backing, temp: Mount & { backingPath: string }): Promise<Identity> {
  const rows = mountRows(pid);
  const root = `/proc/${pid}/root`;
  const expected = new Set(['/', '/proc', '/dev', '/usr', privateArg0, roleTemp, ...mounts.map(mount => mount.target), ...masks.map(mask => mask.target)]);
  // system dependencies contribute only their exact declared mounts without recursive children
  const systemRoot = rows.filter(row => row.target === '/usr');
  if (rows.find(row => row.target === '/')?.type !== 'tmpfs' || rows.find(row => row.target === '/proc')?.type !== 'proc'
      || rows.find(row => row.target === '/dev')?.type !== 'tmpfs'
      || systemRoot.length !== 1 || systemRoot[0]!.type !== 'tmpfs' || !systemRoot[0]!.readOnly
      || rows.some(row => !expected.has(row.target) && !beneath(row.target, '/dev'))) throw new Error('Conductor namespace mount layout changed');
  verifyPrivateArg0(pid, arg0, rows);
  verifyPrivateTemp(pid, temp, rows);
  // every admitted source must resolve to the exact staged object and mode
  for (const mount of mounts) {
    // the actual enforcement is the kernel mount flag not the filename or mode bits
    const observed = rows.filter(row => row.target === mount.target);
    // multiple mounts at a system destination cannot prove which backing was admitted
    if (mount.system ? observed.length !== 1 || !observed[0]!.readOnly || !directSystemFilesystems.has(observed[0]!.type)
      : !observed.some(row => row.readOnly === mount.readOnly)) throw new Error('Conductor namespace mount mode changed');
    await verifyMountedFile(pid, mount);
  }
  // masking replaces an existing sensitive inode with an empty readonly mount
  for (const mask of masks) {
    const actual = `${root}${mask.target}`;
    const current = lstatSync(actual, { bigint: true });
    // an unmatched mask cannot hide its original path or reveal a new alias
    if (!rows.some(row => row.target === mask.target && row.readOnly && row.type === 'tmpfs') || same(mask.oldIdentity, current)
      || (mask.directory ? !current.isDirectory() || readdirSync(actual).length !== 0 : !current.isFile() || current.size !== 0n)) throw new Error('Conductor workspace mask changed');
  }
  return statSync(`${root}${programPath}`, { bigint: true });
}

// keep the original staged host path absent even though its files have canonical guest aliases
function verifyStageBoundary(pid: number, stage: ExecutableStage): void {
  try {
    lstatSync(`/proc/${pid}/root${stage.path}`);
    throw new Error('Conductor executable staging is visible');
  } catch (error) {
    // only negative lookup proves absence of the host staging path
    if (!absent(error)) throw error;
  }
  // retained names and their original inode are required before native self-resolution
  for (const file of stage.files) {
    const actual = namedExecutable(stage, file);
    // detect changes even if another executable was being rehashed concurrently
    if (file.seal === undefined || (actual.mode & 0o7777n) !== 0o555n || actual.size !== file.seal.size
        || actual.mtimeNs !== file.seal.mtimeNs || actual.ctimeNs !== file.seal.ctimeNs) throw new Error('Conductor executable staging seal changed');
  }
}

// resolve only a target within the explicitly mounted project
async function workspaceEntry(path: string, cwd: string): Promise<BigIntStats | undefined> {
  checkPath(path);
  // a rule enclosing the entire selected project cannot be applied as an overlay
  if (beneath(cwd, path)) throw new Error('Conductor workspace is covered by a source rule');
  // out-of-view paths are never mounted to make a denial apply
  if (!beneath(path, cwd)) return undefined;
  let current = cwd;
  // detect symlinked ancestors even when the final component is absent
  for (const component of path.slice(cwd.length + 1).split('/')) {
    current = join(current, component);
    try {
      const entry = await lstat(current, { bigint: true });
      // refuse aliases and unsupported types rather than mounting through them
      if (!(entry.isDirectory() || entry.isFile() && entry.nlink === 1n) || await realpath(current) !== current) throw new Error('Conductor workspace overlay aliased');
      // each intermediate component of an admitted target must remain a directory
      if (current !== path && !entry.isDirectory()) throw new Error('Conductor workspace overlay parent unavailable');
      if (current === path) return entry;
    } catch (error) {
      // an absent source requires no mountpoint creation
      if (absent(error)) return undefined;
      throw error;
    }
  }
  return undefined;
}

// validate disjoint fixed namespaces and require private host-owned storage
async function validateScope(spec: CodexConductorContainmentSpec): Promise<void> {
  checkPath(spec.cwd);
  // no host system subtree or ancestor may be mounted as writable workspace
  if (fixedRoots.some(root => beneath(spec.cwd, root) || beneath(root, spec.cwd)) || spec.cwd === '/tmp') throw new Error('Conductor workspace path overlaps system mounts');
  // only the approved network shapes are recognized
  if (spec.network !== 'private-fixture' && spec.network !== 'host-managed-provider') throw new Error('Conductor namespace network shape unavailable');
  // both role storage sources are exact, user-owned directories
  for (const root of [spec.homeSource, spec.tempSource]) {
    checkPath(root);
    const entry = await lstat(root);
    // this view cannot carry an ordinary operator home or shared storage
    if (!entry.isDirectory() || entry.uid !== process.getuid?.() || (entry.mode & 0o7777) !== 0o700 || fixedRoots.some(base => beneath(root, base) || beneath(base, root))) throw new Error('Conductor private storage unavailable');
  }
  // private sources may live inside the workspace only behind an existing explicit mask
  for (const source of [spec.homeSource, spec.tempSource, spec.credentialDirectory].filter((path): path is string => path !== undefined)) {
    checkPath(source);
    // storage projected as a separate capability must not otherwise be visible
    if (beneath(spec.cwd, source) || (beneath(source, spec.cwd) && !spec.hiddenPaths.some(mask => beneath(source, mask) && mask !== spec.cwd && beneath(mask, spec.cwd)))) throw new Error('Conductor private source overlaps workspace');
  }
  const sources = [spec.homeSource, spec.tempSource, ...(spec.credentialDirectory === undefined ? [] : [spec.credentialDirectory])];
  // no role temp or home mount can give path access to the selected credential directory
  if (sources.some((source, i) => sources.some((other, j) => i !== j && beneath(source, other)))) throw new Error('Conductor private sources overlap');
  // do not project credentials that would already be visible through a system directory mount
  if (spec.credentialDirectory !== undefined && ['/usr', '/etc/ssl/certs'].some(root => beneath(spec.credentialDirectory!, root) || beneath(root, spec.credentialDirectory!))) throw new Error('Conductor credential source overlaps system mounts');
  // no path to the transition may enter the role's mounted view
  if (spec.sandboxTransition !== undefined) {
    const { path } = spec.sandboxTransition;
    checkPath(path);
    // the exact staged file must be disjoint from all other source locations
    if ([...fixedRoots, spec.cwd, ...sources, spec.program.path, spec.helper?.path, spec.config.path, spec.requirements.path,
      spec.egress.path, spec.certificateAuthority?.path, spec.modelCatalog?.path]
      .some(root => root !== undefined && (beneath(path, root) || beneath(root, path)))) throw new Error('Conductor transition overlaps role sources');
  }
  // pin the role config destination against symlink or hardlink redirection
  try {
    const target = join(spec.homeSource, 'config.toml');
    const entry = await lstat(target);
    // an existing mutable placeholder may only be the exact regular file
    if (!entry.isFile() || entry.nlink !== 1) throw new Error('Conductor role config target unavailable');
  } catch (error) {
    // creating a mountpoint is allowed only in our private role home
    if (!absent(error)) throw error;
  }
}

/** trusted role-only host primitive; containment evidence grants no console authority */
export async function prepareCodexConductorContainment(input: CodexConductorContainmentSpec,
  persist: (value: CodexConductorPrepared, ownedRetirement: ContainmentRetirement) => Promise<void>): Promise<CodexConductorContainment> {
  const spec = structuredClone(input);
  const owned: FileHandle[] = [];
  let child: ChildProcess | undefined;
  let monitor: CodexConductorBirth | undefined;
  let initBirth: CodexConductorBirth | undefined;
  let gate: Writable | undefined;
  let executables: ExecutableStage | undefined;
  let childTerminal = false;
  let issued = false;
  let gateEnqueued = false;
  let retirement: Promise<void> | undefined;
  // consume descriptor ownership once even under overlapping shutdown paths
  const closeOwned = async (): Promise<void> => { await Promise.all(owned.splice(0).map(handle => handle.close().catch(() => undefined))); };
  // stop only this direct child and wait for its own namespace init to die
  const retire = (): Promise<void> => retirement ??= (async () => {
    try {
      // eof is not a release command and cannot exec the native program
      gate?.destroy();
      // the direct child handle cannot authorize signals to an unrelated holder
      if (child?.pid !== undefined && !childTerminal && (monitor === undefined || live(monitor))) child.kill('SIGKILL');
      await waitFor(() => (child === undefined || childTerminal) && (initBirth === undefined || !live(initBirth)), retireMs, 'Conductor namespace retirement unproved');
      // don't remove executable dentries until the native namespace is proved terminal
      if (executables !== undefined) cleanExecutableStage(executables);
    } finally {
      await closeOwned();
      // uncertain physical retirement retains the names rather than widening cleanup
      if (executables !== undefined) {
        await Promise.all(executables.files.map(file => file.handle?.close().catch(() => undefined)));
        await executables.directory.close();
      }
    }
  })();
  try {
    // the role factory supplies only finite fixed argument vectors
    if (spec.args.length > 128 || spec.args.some(arg => Buffer.byteLength(arg) > 8192 || arg.includes('\0')) || spec.hiddenPaths.length + spec.readOnlyPaths.length > 256) throw new Error('Conductor containment inputs exceed bound');
    await validateScope(spec);
    const mounts: Mount[] = [];
    const masks: Mask[] = [];
    // retain only descriptors opened during this preparation
    const acquire = async (path: string, directory: boolean): Promise<FileHandle> => {
      const source = await pin(path, directory);
      owned.push(source);
      return source;
    };
    // bind an exact opened source or freeze a fingerprinted data copy
    const mount = async (path: string, target: string, directory: boolean, readOnly: boolean, copy?: Mount['copy'], system?: true): Promise<void> => {
      const source = await acquire(path, directory);
      // only the exact expected source bytes can enter an immutable projection
      if (copy !== undefined && await fileDigest(source, copy.maximum) !== copy.sha256) throw new Error('Conductor containment fingerprint changed');
      mounts.push({ target, source, identity: await source.stat({ bigint: true }), readOnly, copy, system });
    };
    // project only the runtime paths instead of inheriting opaque children of the host usr tree
    for (const { path, directory, optional } of systemRuntimeSources()) {
      const exists = await lstat(path).catch(error => {
        // an absent optional support path is allowed but unreadable paths are not
        if (optional === true && absent(error)) return undefined;
        throw error;
      });
      // pin rejects aliases including a substituted parent at a known system destination
      if (exists !== undefined) await mount(path, path, directory, true, undefined, true);
    }
    // certificate trust is public data; never mount the neighboring private-key directory
    await mount(await realpath('/etc/ssl/certs'), '/etc/ssl/certs', true, true, undefined, true);
    await mount(spec.cwd, spec.cwd, true, false);
    await mount(spec.homeSource, roleHome, true, false);
    // pin an empty backing stub without exposing it to model-created scratch entries
    const tempSource = await acquire(spec.tempSource, true);
    const temp = { source: tempSource, backingPath: spec.tempSource, target: roleTemp, identity: await tempSource.stat({ bigint: true }), readOnly: false };
    const arg0 = await prepareArg0Backing(mounts.find(item => item.target === roleHome)!, owned);
    const stage = await openExecutableStage();
    executables = stage;
    const namedMounts = [await stageExecutable(stage, spec.program, 'codex', maximumProgram)];
    // there is no helper fallback when the trusted role factory selects none
    if (spec.helper !== undefined) namedMounts.push(await stageExecutable(stage, spec.helper, 'codex-code-mode-host', maximumProgram / 2));
    mounts.push(...namedMounts);
    // only config data needs an anonymous readonly copy
    await mount(spec.config.path, `${roleHome}/config.toml`, false, true, { sha256: spec.config.sha256, maximum: maximumControlFile });
    await mount(spec.requirements.path, '/etc/codex/requirements.toml', false, true, { sha256: spec.requirements.sha256, maximum: maximumControlFile });
    // custom ca material is explicit, public and frozen like every other startup input
    if (spec.certificateAuthority !== undefined) {
      const copy = { sha256: spec.certificateAuthority.sha256, maximum: 256 * 1024 };
      const source = await frozenData(spec.certificateAuthority, copy.maximum, publicCertificates);
      owned.push(source);
      mounts.push({ target: '/runtime/ca.pem', source, identity: await source.stat({ bigint: true }), readOnly: true, copy });
    }
    // never let the no-effect worker select a mutable catalog inside role home
    if (spec.modelCatalog !== undefined) await mount(spec.modelCatalog.path, '/runtime/model-catalog.json', false, true,
      { sha256: spec.modelCatalog.sha256, maximum: maximumControlFile });
    // only these resolver inputs are shared with the host
    for (const path of ['/etc/resolv.conf', '/etc/hosts']) await mount(await realpath(path), path, false, true, undefined, true);

    // record the shallowest existing masks so children need no separate mountpoints
    for (const path of [...new Set(spec.hiddenPaths)].sort()) {
      // a masked ancestor already hides its entire subtree
      if (masks.some(mask => beneath(path, mask.target))) continue;
      const entry = await workspaceEntry(path, spec.cwd);
      // absent paths stay absent and out-of-view host paths remain unmounted
      if (entry !== undefined) masks.push({ target: path, oldIdentity: entry, directory: entry.isDirectory() });
    }
    // cover private source aliases independently of the role factory's string check
    for (const source of [spec.homeSource, spec.tempSource, spec.credentialDirectory]) {
      // a private directory inside the worktree requires an observed existing mask
      if (source !== undefined && beneath(source, spec.cwd) && !masks.some(mask => beneath(source, mask.target))) throw new Error('Conductor private workspace source mask unavailable');
    }
    // readonly project paths cannot reopen hidden descendants
    for (const path of [...new Set(spec.readOnlyPaths)].sort()) {
      // a private mask takes precedence over a readonly view
      if (masks.some(mask => beneath(path, mask.target))) continue;
      const entry = await workspaceEntry(path, spec.cwd);
      // existing workspace paths only are bound from pinned descriptors
      if (entry !== undefined) {
        // do not mount children through a readonly subtree when they are already covered
        if (!mounts.some(value => value.readOnly && beneath(path, value.target))) await mount(path, path, entry.isDirectory(), true);
      }
    }

    const egress = await frozenData(spec.egress, 8192); owned.push(egress);
    const transition = spec.sandboxTransition === undefined ? undefined
      : await frozenData(spec.sandboxTransition, maximumTransition, undefined, spec.sandboxTransition);
    // only the staging process may inherit the unsealed snapshot
    if (transition !== undefined) owned.push(transition);
    const credential = spec.credentialDirectory === undefined ? undefined : await acquire(spec.credentialDirectory, true);
    // sibling or replacement credential stores may never become the inherited bearer capability
    const credentialCurrent = (): boolean => {
      // retain compatibility only for callers that do not claim an external identity
      if (spec.credentialDirectoryIdentity === undefined) return true;
      // a claimed identity cannot select a missing fd
      if (credential === undefined || spec.credentialDirectory === undefined) return false;
      const opened = fstatSync(credential.fd, { bigint: true });
      const named = lstatSync(spec.credentialDirectory, { bigint: true });
      const expected = spec.credentialDirectoryIdentity;
      return opened.isDirectory() && named.isDirectory() && opened.dev === named.dev && opened.ino === named.ino
        && String(opened.dev) === expected.device && String(opened.ino) === expected.inode
        && Number(opened.uid) === expected.uid && opened.uid === named.uid && Number(opened.uid) === process.getuid?.()
        && (opened.mode & 0o7777n) === 0o700n && opened.mode === named.mode
        && realpathSync(spec.credentialDirectory) === spec.credentialDirectory;
    };
    // check before constructing or inheriting the native fd mapping
    if (!credentialCurrent()) throw new Error('Conductor credential source changed');
    const stdio: Array<'pipe' | number> = ['pipe', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe'];
    const args = ['--unshare-all', '--as-pid-1', ...(spec.network === 'host-managed-provider' ? ['--share-net'] : []), '--die-with-parent', '--new-session', '--clearenv', '--proc', '/proc', '--dev', '/dev', '--dir', '/tmp', '--dir', '/runtime/app-bin', '--tmpfs', '/usr'];
    // all mount sources are inherited from the exact pinned descriptors
    for (const item of mounts) {
      const fd = stdio.push(item.source.fd) - 1;
      // copied config is anonymous while executables bind their exact named read-only inodes
      if (item.copy !== undefined) args.push('--perms', '0444', '--ro-bind-data', String(fd), item.target);
      else args.push(item.readOnly ? '--ro-bind-fd' : '--bind-fd', String(fd), item.target);
    }
    // prevent writing new loader paths into the synthetic system parent directories
    args.push('--remount-ro', '/usr');
    // temporary user tools may create aliases without corrupting retained ownership metadata
    args.push('--size', String(roleTempBytes), '--perms', '0700', '--tmpfs', roleTemp);
    // helper aliases stay under denied home but never enter pooled persistent storage
    args.push('--size', String(privateArg0Bytes), '--perms', '0700', '--tmpfs', privateArg0);
    args.push('--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64');
    // app-server metadata has no git executable and starts no login shell
    for (const name of ['bwrap', 'setsid', 'python3', 'bash', 'sh']) args.push('--symlink', `/usr/bin/${name}`, `/runtime/app-bin/${name}`);
    // mask already existing mountpoints without mounting their previous contents
    for (const mask of masks) {
      // empty directory and regular-file masks retain the original entry class
      if (mask.directory) args.push('--tmpfs', mask.target, '--remount-ro', mask.target);
      else {
        const empty = await open('/dev/null', constants.O_RDONLY); owned.push(empty);
        args.push('--perms', '0444', '--ro-bind-data', String(stdio.push(empty.fd) - 1), mask.target);
      }
    }
    const egressFd = stdio.push(egress.fd) - 1;
    const inherited = new Map([[egressFd, egress]]);
    const environment: Record<string, string> = {
      HOME: roleHome, CODEX_HOME: roleHome, TMPDIR: roleTemp, PATH: '/runtime/app-bin', LANG: 'C.UTF-8',
      XDG_CONFIG_HOME: `${roleHome}/xdg-config`, XDG_CACHE_HOME: `${roleHome}/xdg-cache`,
      XDG_DATA_HOME: `${roleHome}/xdg-data`, XDG_STATE_HOME: `${roleHome}/xdg-state`, CODEX_APPLICATION_EGRESS_FD: String(egressFd),
    };
    // these fixed selectors carry a public trust path, never credential bytes or caller environment
    if (spec.certificateAuthority !== undefined) {
      environment.CODEX_CA_CERTIFICATE = '/runtime/ca.pem';
      environment.SSL_CERT_FILE = '/runtime/ca.pem';
    }
    // credentials are a descriptor capability, never a mounted tree
    if (credential !== undefined) {
      const fd = stdio.push(credential.fd) - 1;
      inherited.set(fd, credential);
      environment.CODEX_CREDENTIALS_DIRECTORY_FD = String(fd);
    }
    // fixed env excludes all caller secrets and alternate runtime selectors
    for (const [key, value] of Object.entries(environment)) args.push('--setenv', key, value);
    const transitionProof = transition === undefined ? undefined
      : { fd: stdio.push(transition.fd) - 1, sha256: spec.sandboxTransition!.sha256 };
    // native accepts only a dedicated bounded capability slot
    if (transitionProof !== undefined && transitionProof.fd > 1024) throw new Error('Conductor transition descriptor unavailable');
    // preserve only the actual gate channels and selected capability slots
    const stagingFds = [gateFd, readyFd, ...inherited.keys(), ...(transitionProof === undefined ? [] : [transitionProof.fd])];
    const command = [interpreter, '-I', '-S', '-B', '-c',
      ...(transitionProof === undefined ? [gateScript, stagingFds.join(','), String(gateFd), String(readyFd)]
        : [transitionGateScript, stagingFds.join(','), String(gateFd), String(readyFd), String(transitionProof.fd), transitionProof.sha256]),
      programPath, ...spec.args];
    args.push('--chdir', spec.cwd, '--json-status-fd', String(statusFd), '--', ...command);
    const interpreterIdentity = statSync(interpreter, { bigint: true });
    const parentRoot = statSync('/', { bigint: true });
    child = spawn(bwrap, args, { cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, stdio });
    const launched = child;
    // retain the exact monitor outcome without exposing its raw staging sockets
    const terminal = new Promise<Readonly<{ code: number | null; signal: NodeJS.Signals | null }>>(resolve => {
      // spawn failure may not emit an exit event
      launched.on('error', () => { if (launched.pid === undefined) { childTerminal = true; resolve({ code: null, signal: null }); } });
      // monitor exit closes the gate even if preparation never completed
      launched.once('exit', (code, signal) => { childTerminal = true; gate?.destroy(); resolve({ code, signal }); });
    });
    const streams: ReadonlyArray<Readable | Writable | null | undefined> = child.stdio;
    gate = streams[gateFd] as Writable | null ?? undefined;
    const status = streams[statusFd] as Readable | undefined | null;
    const ready = streams[readyFd] as Readable | undefined | null;
    // keep stream errors observed across staging, retirement and adoption
    gate?.on('error', () => undefined);
    status?.on('error', () => undefined);
    ready?.on('error', () => undefined);
    // status and release are independent from native stdin/stdout
    if (child.pid === undefined || child.stdin === null || child.stdout === null || child.stderr === null || gate === undefined || status == null || ready == null) throw new Error('Conductor containment channels unavailable');
    monitor = processStat(child.pid).birth;
    const candidate = processStat(await startup(status, child));
    // a nominated pid has no authority until its monitor parent is observed
    if (candidate.parentPid !== monitor.pid) throw new Error('Conductor startup pid is not owned');
    const init = candidate.birth;
    initBirth = init;
    await waitForShim(ready);
    // readiness does not replace the independent executable and descriptor checks
    if (!matchesExecutable(init, interpreterIdentity)) throw new Error('Conductor staging executable changed');
    verifyGate(init, inherited, command, transitionProof);
    const observation = observe(init);
    // compare namespace identity from proc rather than launcher status
    if (observation.parentPid !== monitor.pid || observation.namespacePid !== 1 || observation.children.length !== 0
      || namespaces.some(name => {
        const sameNamespace = observation.namespaces[name] === readlinkSync(`/proc/self/ns/${name}`);
        return sameNamespace !== (name === 'net' && spec.network === 'host-managed-provider');
      }) || same(parentRoot, statSync(`/proc/${init.pid}/root`, { bigint: true }))) throw new Error('Conductor namespace topology unavailable');
    const programIdentity = await verifyMounts(init.pid, mounts, masks, arg0, temp);
    // never sign a mount snapshot different from the one checked during staging
    if (observe(init).mountsSha256 !== observation.mountsSha256) throw new Error('Conductor system projection changed');
    verifyStageBoundary(init.pid, stage);
    const prepared: CodexConductorPrepared = Object.freeze({
      schema: 'rac-codex-conductor-prepared/v1', monitor, init: observation, network: spec.network, invocationSha256: digest(JSON.stringify(args)),
      programSha256: spec.program.sha256, ...(spec.helper === undefined ? {} : { helperSha256: spec.helper.sha256 }),
      configSha256: spec.config.sha256, requirementsSha256: spec.requirements.sha256, egressSha256: spec.egress.sha256,
      ...(spec.certificateAuthority === undefined ? {} : { certificateAuthoritySha256: spec.certificateAuthority.sha256 }),
      ...(spec.modelCatalog === undefined ? {} : { modelCatalogSha256: spec.modelCatalog.sha256 }),
      ...(transitionProof === undefined ? {} : { sandboxTransitionSha256: transitionProof.sha256 }),
    });
    // preserve ownership for exact retirement even when the durable caller rejects admission
    // retirement prevents any later gate enqueue; callers must also await its actual completion
    const ownedRetirement = Object.freeze({ waitForExit: () => terminal, retire,
      neverReleased: () => retirement !== undefined && !gateEnqueued });
    await persist(prepared, ownedRetirement);
    // recheck the exact staged boundary after the durable caller's await
    verifyGate(init, inherited, command, transitionProof);
    const monitorBirth = monitor;
    const releaseGate = gate;
    return {
      stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, prepared, observe: () => observe(init), ...ownedRetirement,
      // only an independently validated and persisted attempt can exec the role program
      release: async (admit, withEnqueue) => {
        // disallow duplicate release, release during retirement and lost monitor identity
        if (issued || retirement !== undefined || !live(monitorBirth)) throw new Error('Conductor namespace cannot release');
        issued = true;
        try {
          // rehash both exact executable mounts after the durable caller's last await
          for (const item of namedMounts) await verifyMountedFile(init.pid, item);
          verifyStageBoundary(init.pid, stage);
          verifyGate(init, inherited, command, transitionProof);
          const currentMounts = mountRows(init.pid);
          verifyPrivateArg0(init.pid, arg0, currentMounts);
          verifyPrivateTemp(init.pid, temp, currentMounts);
          // detect changes to the mounted view or origin before the one-shot byte
          const current = observe(init);
          if (current.mountsSha256 !== prepared.init.mountsSha256 || current.children.length !== 0 || current.parentPid !== monitorBirth.pid
            || !matchesExecutable(init, interpreterIdentity)) throw new Error('Conductor staged attempt changed');
          await new Promise<void>((resolve, reject) => {
            // a failed pipe write may be uncertain and must retire the exact attempt
            const failed = (error: Error): void => { cleanup(); reject(error); };
            const closed = (): void => failed(new Error('Conductor release channel closed'));
            // keep only the one-shot listeners until the write settles
            const cleanup = (): void => { releaseGate.off('error', failed); releaseGate.off('close', closed); };
            releaseGate.once('error', failed);
            releaseGate.once('close', closed);
            let within = true;
            let used = false;
            // an optional host transaction retains its lock through this exact physical gate byte
            const enqueue = (): undefined => {
              // the stateful one-use admission runs once at the final byte, never as a speculative precheck
              if (!within || used || retirement !== undefined || !live(monitorBirth) || !credentialCurrent()
                  || admit !== undefined && admit() !== true || !credentialCurrent()) throw new Error('Conductor release enqueue refused');
              // even the durable callback cannot authorize release after a mount replacement
              if (observe(init).mountsSha256 !== prepared.init.mountsSha256) throw new Error('Conductor system projection changed');
              used = true;
              // a possibly submitted gate byte cannot yield a positive no-effect receipt
              gateEnqueued = true;
              // completion confirms only the local write, not the native exec transition
              releaseGate.end(Buffer.from([1]), (error?: Error | null) => {
                // failed or aborted writes never return an active process receipt
                if (error != null) failed(error);
                else { cleanup(); resolve(); }
              });
              return undefined;
            };
            try {
              const granted: unknown = withEnqueue === undefined ? (enqueue(), true) : withEnqueue(enqueue);
              // an asynchronous grant cannot retain an enqueue capability after its synchronous scope
              if (granted instanceof Promise) void granted.catch(() => undefined);
              if (granted !== true || !used) throw new Error('Conductor release transaction refused');
            } catch { failed(new Error('Conductor release transaction unavailable')); }
            finally { within = false; }
          });
          await waitFor(() => matchesExecutable(init, programIdentity), stagingMs, 'Conductor native executable transition unproved');
          const active = observe(init);
          // the executing program must be the same isolated init under the exact live monitor
          if (!live(monitorBirth) || active.parentPid !== monitorBirth.pid
              || active.mountsSha256 !== prepared.init.mountsSha256 || active.namespacePid !== 1
              || active.root.device !== prepared.init.root.device || active.root.inode !== prepared.init.root.inode
              || readlinkSync(`/proc/${init.pid}/exe`) !== programPath
              || namespaces.some(name => active.namespaces[name] !== prepared.init.namespaces[name])) throw new Error('Conductor namespace changed after release');
          await closeOwned();
          return active;
        } catch (cause) {
          await retire();
          throw new Error('Conductor native release failed', { cause });
        }
      },
    };
  } catch (cause) {
    // failure never sends positive gate authorization
    await retire();
    throw new Error('Conductor containment preparation failed', { cause });
  }
}
