import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readlinkSync, realpathSync, statSync, statfsSync, type BigIntStats } from 'node:fs';
import { open } from 'node:fs/promises';
import { Socket } from 'node:net';
import { isAbsolute, join, normalize } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { CodexConductorBirth } from './codex-conductor-containment.js';

const netNamespace = /^net:\[[1-9]\d{0,19}\]$/u;
const bootId = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/u;
const socketInode = /^socket:\[([1-9]\d{0,9})\]$/u;
const maximumU32 = 0xffff_ffff;
const maximumFd = 0x7fff_ffff;
const run = promisify(execFile);
const digestPattern = /^[a-f0-9]{64}$/u;
const procMagic = 0x9fa0n;
const maxCmdline = 128 * 1024;
const maxExecutable = 512 * 1024 * 1024;
const maxModule = 64 * 1024;
// linux fcntl.h defines these values even when python was built against older headers
const linuxAddSeals = 1033;
const linuxGetSeals = 1034;
const linuxExactSeals = 0x000f;

// linux uapi: unix_diag.h, sock_diag.h, netlink.h and netinet/tcp.h
const inspectPeer = String.raw`
import fcntl, hashlib, json, os, re, socket, stat, struct, sys

client, pid = map(int, sys.argv[1:3])
start, boot, netns = sys.argv[3:6]
hosted = json.loads(sys.argv[6]) if len(sys.argv) == 7 else None
# restrict the helper to literal bounded selectors even when used outside the node caller
if not (0 < client <= 0xffffffff and 1 < pid <= 0x7fffffff and re.fullmatch(r"[0-9]{1,20}", start)
        and re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", boot)
        and re.fullmatch(r"net:\[[1-9][0-9]{0,19}\]", netns)):
    raise SystemExit(1)

# query exact unix sockets only; never request a dump or socket destruction
HDR = struct.Struct("=IHHII")
REQ = struct.Struct("=BBHIIIII")
MSG = struct.Struct("=BBBBIII")
ATTR = struct.Struct("=HH")
NETLINK_SOCK_DIAG = 4
SOCK_DIAG_BY_FAMILY = 20
NLM_F_REQUEST = 1
UDIAG_SHOW_PEER = 4
UNIX_DIAG_PEER = 2
UNIX_DIAG_SHUTDOWN = 6
TCP_ESTABLISHED = 1
MAX_OWNER_FDS = 512

def require(ok):
    # metadata mismatches have no fallback lookup
    if not ok:
        raise ValueError("peer evidence unavailable")

def bounded(path, maximum, directory=None):
    # read only bounded proc bytes under the pinned process directory
    fd = os.open(path, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW, dir_fd=directory)
    try:
        raw = os.read(fd, maximum + 1)
        require(0 < len(raw) <= maximum)
        return raw
    finally:
        os.close(fd)

def line(path, maximum, directory=None):
    return bounded(path, maximum, directory).decode("ascii")

def owner(held):
    # the same live holder must have the expected boot, process birth and net namespace
    raw = line("stat", 4096, held)
    left = raw.find("(")
    close = raw.rfind(")")
    fields = raw[close+2:].split()
    require(0 < left < close and raw[:left].strip() == str(pid) and len(fields) >= 20
            and fields[0] not in ("Z", "X", "x") and fields[19] == start)
    require(line("/proc/sys/kernel/random/boot_id", 80).strip() == boot)
    require(os.readlink("/proc/self/ns/net") == netns and os.readlink("ns/net", dir_fd=held) == netns)

def exact(diag, inode, seq, wanted_cookie=(0xffffffff, 0xffffffff)):
    # netlink identifies the current one inode and the explicitly selected cookie
    q = REQ.pack(socket.AF_UNIX, 0, 0, 0xffffffff, inode, UDIAG_SHOW_PEER, *wanted_cookie)
    request = HDR.pack(HDR.size + len(q), SOCK_DIAG_BY_FAMILY, NLM_F_REQUEST, seq, 0) + q
    require(diag.sendto(request, (0, 0)) == len(request))
    packet, ancillary, flags, sender = diag.recvmsg(4096)
    require(sender == (0, 0) and not ancillary and flags == 0 and len(packet) >= HDR.size + MSG.size)
    size, kind, flags, response_seq, port = HDR.unpack_from(packet)
    require(size == len(packet) and kind == SOCK_DIAG_BY_FAMILY and flags == 0
            and response_seq == seq and port == diag.getsockname()[0])
    family, kind, state, _, observed, low, high = MSG.unpack_from(packet, HDR.size)
    require(family == socket.AF_UNIX and kind == socket.SOCK_STREAM and state == TCP_ESTABLISHED and observed == inode)
    cookie = (low, high)
    require(wanted_cookie == (0xffffffff, 0xffffffff) or wanted_cookie == cookie)
    peer = None
    shutdown = None
    offset = HDR.size + MSG.size
    # allow future unrelated attributes but require exact bounded peer fields
    while offset < size:
        require(offset + ATTR.size <= size)
        length, tag = ATTR.unpack_from(packet, offset)
        aligned = (length + 3) & ~3
        require(ATTR.size <= length and offset + aligned <= size)
        value = packet[offset + ATTR.size:offset + length]
        # a duplicate or flagged peer attribute is not a kernel binding
        if tag & 0x3fff == UNIX_DIAG_PEER:
            require(tag == UNIX_DIAG_PEER and peer is None and len(value) == 4)
            peer = struct.unpack("=I", value)[0]
        elif tag & 0x3fff == UNIX_DIAG_SHUTDOWN:
            require(tag == UNIX_DIAG_SHUTDOWN and shutdown is None and len(value) == 1)
            shutdown = value[0]
        offset += aligned
    require(peer is not None and peer != 0 and peer != inode and shutdown == 0)
    return peer, cookie

def fd_matches(directory, number, inode):
    # compare both the kernel symlink and its socketfs referent
    require(os.readlink(number, dir_fd=directory) == "socket:[%d]" % inode)
    value = os.stat(number, dir_fd=directory)
    require(stat.S_ISSOCK(value.st_mode) and value.st_ino == inode)

def select_fd(directory, inode):
    # enumerate only this already pinned holder's bounded descriptor directory
    match = None
    with os.scandir(directory) as entries:
        for index, entry in enumerate(entries):
            require(index < MAX_OWNER_FDS and entry.name.isascii() and entry.name.isdecimal()
                    and int(entry.name) <= 0x7fffffff)
            try:
                link = os.readlink(entry.name, dir_fd=directory)
            except FileNotFoundError:
                # unrelated descriptors may close during the snapshot
                continue
            if link == "socket:[%d]" % inode:
                require(match is None)
                fd_matches(directory, entry.name, inode)
                match = entry.name
    require(match is not None)
    return match

def sealed_image(held, descriptors, number, inode):
    # the target is the actual peer, not the sealed node running this probe
    if hosted is None:
        return {}
    require(os.readlink("exe", dir_fd=held).startswith("/memfd:")
            and os.readlink("exe", dir_fd=held).endswith(" (deleted)"))
    source = os.open("exe", os.O_RDONLY | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=held)
    try:
        before = os.fstat(source)
        # a memfd name is diagnostic only; actual seals and an approved byte hash are required
        seals = ${linuxExactSeals}
        require(stat.S_ISREG(before.st_mode) and before.st_uid == hosted["uid"] and before.st_nlink == 0
                and before.st_mode & 0o7777 == 0o500 and 4 <= before.st_size <= ${maxExecutable}
                and fcntl.fcntl(source, ${linuxGetSeals}) & seals == seals)
        image = hashlib.sha256()
        offset = 0
        while offset < before.st_size:
            block = os.pread(source, min(1048576, before.st_size - offset), offset)
            require(block)
            image.update(block)
            offset += len(block)
        require(not os.pread(source, 1, offset) and image.hexdigest() == hosted["nodeSha256"])
        require(hashlib.sha256(bounded("cmdline", ${maxCmdline}, held)).hexdigest() == hosted["cmdlineSha256"])
        def stamp(entry):
            return [str(x) for x in (entry.st_dev, entry.st_ino, entry.st_mode, entry.st_uid,
                    entry.st_nlink, entry.st_size, entry.st_mtime_ns, entry.st_ctime_ns)]
        require(stamp(before) == stamp(os.fstat(source)) == stamp(os.stat("exe", dir_fd=held))
                and hashlib.sha256(bounded("cmdline", ${maxCmdline}, held)).hexdigest() == hosted["cmdlineSha256"])
        fd_matches(descriptors, number, inode)
        return {"image": stamp(before), "socketDevice": str(os.stat(number, dir_fd=descriptors).st_dev)}
    finally:
        os.close(source)

def capture():
    # pin the exact proc directory and do not rediscover another process if it exits
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    held = os.open("/proc/%d" % pid, flags)
    try:
        owner(held)
        descriptors = os.open("fd", flags, dir_fd=held)
        try:
            with socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, NETLINK_SOCK_DIAG) as diag:
                diag.bind((0, 0))
                diag.settimeout(0.5)
                peer, client_cookie = exact(diag, client, 1)
                inverse, peer_cookie = exact(diag, peer, 2)
                require(inverse == client)
                number = select_fd(descriptors, peer)
                target = sealed_image(held, descriptors, number, peer)
                # recheck the exact live relation after inspecting the candidate owner
                require(exact(diag, client, 3, client_cookie)[0] == peer
                        and exact(diag, peer, 4, peer_cookie)[0] == client)
                fd_matches(descriptors, number, peer)
                owner(held)
        finally:
            os.close(descriptors)
    finally:
        os.close(held)
    # return only content-free identities for the existing holder expectation
    return dict(schema="rac-codex-conductor-peer/v1", clientSocketInode=client, peerSocketInode=peer,
                holderFd=int(number), holderBirth=dict(pid=pid,startTime=start,bootId=boot), netNamespace=netns, **target)

try:
    print(json.dumps(capture(), separators=(",", ":")))
except (OSError, ValueError, UnicodeError, struct.error, KeyError, TypeError):
    # no raw paths, process data or kernel errors enter the caller's report
    raise SystemExit(1) from None
`;

// authenticate the exact sealed executable before running even its version probe
const hostNodeLauncher = String.raw`
import fcntl, hashlib, json, os, stat, subprocess, sys

# record the opened file, not the mutable pathname alone
def identity(entry):
    return (entry.st_dev, entry.st_ino, entry.st_mode, entry.st_nlink,
            entry.st_size, entry.st_mtime_ns, entry.st_ctime_ns)

# refuse without printing filenames, proof data or subprocess errors
try:
    configured, raw, peer_script, url, module_digest, selectors = sys.argv[1:]
    canonical, binary_digest, version, fingerprint = json.loads(raw)
    manifest = json.dumps([canonical, binary_digest, version], ensure_ascii=False, separators=(',', ':'))
    if hashlib.sha256(manifest.encode()).hexdigest() != fingerprint:
        raise ValueError()
    if os.path.realpath(configured, strict=True) != canonical or os.path.realpath(canonical, strict=True) != canonical:
        raise ValueError()
    flags = os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW | os.O_NONBLOCK
    source = os.open(canonical, flags)
    before = os.fstat(source)
    # place a fixed resource ceiling on the approved candidate image
    if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1
            or not 4 <= before.st_size <= 512 * 1024 * 1024
            or before.st_mode & (stat.S_ISUID | stat.S_ISGID)
            or not before.st_mode & 0o111 or os.pread(source, 4, 0) != b'\x7fELF'):
        raise ValueError()
    staged = os.memfd_create('rac-codex-peer-node', os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
    offset = 0
    # copy only the bytes within the observed image length
    while offset < before.st_size:
        block = os.pread(source, min(1024 * 1024, before.st_size - offset), offset)
        if not block:
            raise ValueError()
        offset += len(block)
        pending = memoryview(block)
        while pending:
            written = os.write(staged, pending)
            if not written:
                raise ValueError()
            pending = pending[written:]
    # reject an inode replacement or mutation during the copy
    if (os.pread(source, 1, before.st_size) or identity(os.fstat(source)) != identity(before)
            or identity(os.stat(canonical, follow_symlinks=False)) != identity(before)
            or os.path.realpath(configured, strict=True) != canonical
            or os.path.realpath(canonical, strict=True) != canonical):
        raise ValueError()
    os.close(source)
    os.fchmod(staged, 0o500)
    seals = ${linuxExactSeals}
    fcntl.fcntl(staged, ${linuxAddSeals}, seals)
    if fcntl.fcntl(staged, ${linuxGetSeals}) & seals != seals:
        raise ValueError()
    digest = hashlib.sha256()
    offset = 0
    # hash sealed contents, not bytes from a separate open of the executable
    while offset < before.st_size:
        block = os.pread(staged, min(1024 * 1024, before.st_size - offset), offset)
        if not block:
            raise ValueError()
        digest.update(block)
        offset += len(block)
    if digest.hexdigest() != binary_digest:
        raise ValueError()
    os.chdir('/')
    clean = {'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8'}
    # the parent holds the sealed descriptor while the fixed version probe runs
    observed = subprocess.run([canonical, '-p', 'process.versions.node'],
        executable=f'/proc/{os.getpid()}/fd/{staged}', stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=clean, timeout=2, check=True)
    if observed.stdout != (version + '\n').encode('ascii'):
        raise ValueError()
    # close-on-exec keeps the staging descriptor out of the proven node process
    os.execve(staged, [canonical, '--input-type=module', '-e', peer_script, '--',
                       url, module_digest, selectors], clean)
except Exception:
    sys.exit(1)
`;

// import only the exact matched builtin-only peer module bytes in the host
const hostPeerScript = `
import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { createHash } from 'node:crypto';
try {
  const [url, digest, raw] = process.argv.slice(1);
  const fd = openSync(new URL(url), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let source;
  try {
    const entry = fstatSync(fd);
    // bound and pin the module independently inside the actual host view
    if (!entry.isFile() || entry.size < 1 || entry.size > 65536) throw new Error();
    source = Buffer.alloc(entry.size + 1);
    // read one extra byte to detect concurrent growth
    if (readSync(fd, source, 0, source.length, 0) !== entry.size) throw new Error();
    source = source.subarray(0, entry.size);
  } finally {
    closeSync(fd);
  }
  // do not import a filename that can point at different bytes after the hash check
  if (createHash('sha256').update(source).digest('hex') !== digest) throw new Error();
  const api = await import('data:text/javascript;base64,' + source.toString('base64'));
  const selectors = JSON.parse(raw);
  // only the bootstrap path requires the reciprocal peer to run the sealed selected image
  const evidence = selectors.hosted === undefined ? await api.captureCodexConductorPeer(selectors)
    : await api.captureCodexConductorSealedPeer(selectors, selectors.hosted);
  process.stdout.write(JSON.stringify(evidence) + '\\n');
} catch {
  // the host helper never prints process details or raw errors
  process.exitCode = 1;
}
`;

// build only the fixed verified host peer command with shell-literal selectors
export function codexConductorHostPeerCommand(node: string, manifest: string, url: string, moduleDigest: string, selectors: string): string {
  // quote each bounded selector for the host's non-login shell
  const quote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";
  return ['/usr/bin/env -i PATH=/usr/bin:/bin LANG=C.UTF-8 /usr/bin/python3 -I -S -B -c',
    quote(hostNodeLauncher), quote(node), quote(manifest), quote(hostPeerScript), quote(url), quote(moduleDigest), quote(selectors)].join(' ');
}

// bind the host job to this actual local compiled module, not a caller-selected verifier
export function compiledCodexConductorPeerDigest(): string {
  const fd = openSync(new URL(import.meta.url), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const entry = fstatSync(fd);
    // a bounded regular compiled module is the only trusted executable source
    if (!entry.isFile() || entry.size <= 0 || entry.size > maxModule) throw new CodexConductorPeerError();
    const bytes = Buffer.allocUnsafe(entry.size + 1);
    const size = readSync(fd, bytes, 0, bytes.length, 0);
    if (size !== entry.size) throw new CodexConductorPeerError();
    return createHash('sha256').update(bytes.subarray(0, size)).digest('hex');
  } finally { closeSync(fd); }
}

export type CodexConductorSocketSnapshot = Readonly<{
  clientSocketInode: number;
  netNamespace: string;
  /** compare the exact local socket again after host capture and before any use */
  stillCurrent(): boolean;
}>;
export type CodexConductorPeerExpectation = Readonly<{
  clientSocketInode: number;
  expectedHolderBirth: CodexConductorBirth;
  expectedNetNamespace: string;
}>;
export type CodexConductorPeerEvidence = Readonly<{
  schema: 'rac-codex-conductor-peer/v1';
  clientSocketInode: number;
  peerSocketInode: number;
  holderFd: number;
  holderBirth: CodexConductorBirth;
  netNamespace: string;
}>;
export type CodexConductorBootstrapTarget = Readonly<{ birth: CodexConductorBirth; uid: number; cmdlineSha256: string }>;
type SealedTarget = Readonly<Omit<CodexConductorBootstrapTarget, 'birth'> & { nodeSha256: string }>;
type SealedEvidence = CodexConductorPeerEvidence & Readonly<{ image: readonly string[]; socketDevice: string }>;
declare const hostedPeerBrand: unique symbol;
export type CodexConductorHostedPeerWitness = Readonly<{ [hostedPeerBrand]: never }>;
type HostedBinding = Readonly<{ birth: CodexConductorBirth; signal: AbortSignal; current(): boolean }>;
const hostedPeers = new WeakMap<CodexConductorHostedPeerWitness, Readonly<{ socket: Socket; binding: HostedBinding }>>();

/** bounded unsupported or mismatched peer observation; no authority is returned */
export class CodexConductorPeerError extends Error {
  readonly code = 'codex_conductor_peer_unavailable';

  // do not expose host descriptors or proc diagnostics through this boundary
  constructor() { super('Conductor connected holder proof unavailable'); }
}

// linux unix_diag only selects a nonzero unsigned 32-bit inode
function inode(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= maximumU32;
}

// validate the observed private node handle as an optional runtime capability
function socketHandle(socket: Socket): Readonly<{ fd: number }> {
  const value: unknown = (socket as Socket & { _handle?: unknown })._handle;
  // unconnected, half-closed or not-supported socket objects cannot enable proof
  if (socket.connecting || socket.destroyed || socket.readyState !== 'open' || !socket.readable || !socket.writable
      || typeof value !== 'object' || value === null || !('fd' in value) || typeof value.fd !== 'number'
      || !Number.isInteger(value.fd) || value.fd < 3 || value.fd > maximumFd) throw new CodexConductorPeerError();
  return value as Readonly<{ fd: number }>;
}

// verify both proc and fstat before borrowing a kernel inode selector
function liveInode(fd: number): number {
  const link = socketInode.exec(readlinkSync(`/proc/self/fd/${fd}`));
  const file = fstatSync(fd, { bigint: true });
  const observed = Number(link?.[1]);
  // neither a replaced fd nor a regular pathname can nominate a unix socket
  if (!file.isSocket() || !inode(observed) || file.ino !== BigInt(observed)) throw new CodexConductorPeerError();
  return observed;
}

/** freeze the exact local connected socket; the closure is never serialized */
export function snapshotCodexConductorSocket(socket: Socket): CodexConductorSocketSnapshot {
  try {
    // this concrete socket path is linux-only and does not infer a fallback from node versions
    if (process.platform !== 'linux' || !(socket instanceof Socket)) throw new CodexConductorPeerError();
    const handle = socketHandle(socket);
    const fd = handle.fd;
    const observed = liveInode(fd);
    const namespace = readlinkSync('/proc/self/ns/net');
    // bind the object, descriptor, kernel inode and namespace across capture
    const stillCurrent = (): boolean => {
      try {
        return socketHandle(socket) === handle && handle.fd === fd && liveInode(fd) === observed
          && readlinkSync('/proc/self/ns/net') === namespace;
      } catch {
        return false;
      }
    };
    // a missing namespace identity or an already reused handle is not proof
    if (!netNamespace.test(namespace) || !stillCurrent()) throw new CodexConductorPeerError();
    return Object.freeze({ clientSocketInode: observed, netNamespace: namespace, stillCurrent });
  } catch {
    throw new CodexConductorPeerError();
  }
}

// capture only syntactically bound process lifetime selectors
function validBirth(value: CodexConductorBirth): boolean {
  return Number.isInteger(value.pid) && value.pid > 1 && value.pid <= maximumFd
    && typeof value.startTime === 'string' && /^\d{1,20}$/u.test(value.startTime)
    && typeof value.bootId === 'string' && bootId.test(value.bootId);
}

// accept only the exact Linux image stamp shape before it can become a comparison target
function imageStamp(value: unknown): value is string[] {
  return Array.isArray(value) && value.length === 8 && value.every(part => typeof part === 'string' && /^\d{1,24}$/u.test(part));
}

// parse transport evidence without granting authority to the projection
function decodePeer(stdout: string, expectation: CodexConductorPeerExpectation, hosted: boolean): CodexConductorPeerEvidence | SealedEvidence {
  const value = JSON.parse(stdout) as Partial<SealedEvidence>;
  const { clientSocketInode, expectedHolderBirth: holderBirth, expectedNetNamespace } = expectation;
  // reject incomplete host evidence without accepting any replacement selector
  if (value.schema !== 'rac-codex-conductor-peer/v1' || value.clientSocketInode !== clientSocketInode
      || value.netNamespace !== expectedNetNamespace || !inode(value.peerSocketInode)
      || value.peerSocketInode === clientSocketInode || typeof value.holderFd !== 'number'
      || !Number.isInteger(value.holderFd) || value.holderFd < 0 || value.holderFd > maximumFd
      || value.holderBirth?.pid !== holderBirth.pid || value.holderBirth.startTime !== holderBirth.startTime
      || value.holderBirth.bootId !== holderBirth.bootId || Object.keys(value).length !== (hosted ? 8 : 6)) throw new CodexConductorPeerError();
  const evidence = { schema: value.schema, clientSocketInode, peerSocketInode: value.peerSocketInode,
    holderFd: value.holderFd, holderBirth, netNamespace: expectedNetNamespace };
  // hosted metadata augments rather than replaces the reciprocal observation
  if (hosted) {
    if (!imageStamp(value.image) || typeof value.socketDevice !== 'string' || !/^\d{1,20}$/u.test(value.socketDevice)) throw new CodexConductorPeerError();
    return Object.freeze({ ...evidence, image: Object.freeze([...value.image]), socketDevice: value.socketDevice });
  }
  return Object.freeze(evidence);
}

// normalize the one bounded selector set used by both real host probes
function peerInputs(expectation: CodexConductorPeerExpectation): CodexConductorPeerExpectation {
  const { clientSocketInode, expectedNetNamespace } = expectation;
  const { pid, startTime, bootId: boot } = expectation.expectedHolderBirth;
  const holderBirth = Object.freeze({ pid, startTime, bootId: boot });
  // arbitrary selectors cannot widen the kernel lookup
  if (process.platform !== 'linux' || !inode(clientSocketInode) || !validBirth(holderBirth)
      || typeof expectedNetNamespace !== 'string' || !netNamespace.test(expectedNetNamespace)) throw new CodexConductorPeerError();
  return Object.freeze({ clientSocketInode, expectedNetNamespace, expectedHolderBirth: holderBirth });
}

// both variants run the same strict reciprocal kernel probe
async function capturePeer(expectation: CodexConductorPeerExpectation, hosted?: SealedTarget) {
  try {
    const inputs = peerInputs(expectation);
    const { clientSocketInode, expectedNetNamespace, expectedHolderBirth: holderBirth } = inputs;
    // extra selectors are parsed only for the fixed sealed target verification path
    if (hosted !== undefined && !validTarget(hosted)) throw new CodexConductorPeerError();
    const { stdout } = await run('/usr/bin/python3', [
      '-I', '-S', '-B', '-c', inspectPeer, String(clientSocketInode), String(holderBirth.pid),
      holderBirth.startTime, holderBirth.bootId, expectedNetNamespace, ...(hosted === undefined ? [] : [JSON.stringify(hosted)]),
    ], { cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, timeout: 3_000, maxBuffer: 2048, killSignal: 'SIGKILL' });
    return decodePeer(stdout, inputs, hosted !== undefined);
  } catch {
    throw new CodexConductorPeerError();
  }
}

/** host-side observation only; the holder expectation comes from trusted lifecycle proof */
export async function captureCodexConductorPeer(expectation: CodexConductorPeerExpectation): Promise<CodexConductorPeerEvidence> {
  return await capturePeer(expectation);
}

/** fixed host code observes the contacted sealed peer, never a local projected label */
export async function captureCodexConductorSealedPeer(expectation: CodexConductorPeerExpectation, hosted: SealedTarget): Promise<CodexConductorPeerEvidence> {
  return await capturePeer(expectation, hosted);
}

// approved launcher selectors are independent of any bytes offered by the target socket
function validTarget(target: SealedTarget): boolean {
  return Number.isSafeInteger(target.uid) && target.uid >= 0 && target.uid < 0xffff_ffff
    && digestPattern.test(target.cmdlineSha256) && digestPattern.test(target.nodeSha256);
}

// bound proc metadata without following any unexpected final file link
function procBytes(path: string, maximum: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const bytes = Buffer.allocUnsafe(maximum + 1);
    const size = readSync(fd, bytes, 0, bytes.length, 0);
    // an empty or oversized record cannot prove a task
    if (size < 1 || size > maximum) throw new CodexConductorPeerError();
    return bytes.subarray(0, size);
  } finally { closeSync(fd); }
}

// parse an exact live task from the kernel process view
function task(path: string): Pick<CodexConductorBirth, 'pid' | 'startTime'> {
  const value = procBytes(join(path, 'stat'), 4096).toString('utf8');
  const end = value.lastIndexOf(')');
  const pid = Number(value.slice(0, value.indexOf(' ')));
  const fields = value.slice(end + 2).split(' ');
  // pid reuse, terminal states and malformed records fail closed
  if (end < 1 || !Number.isSafeInteger(pid) || pid < 1 || !/^[RSDTWtKPI]$/u.test(fields[0] ?? '')
      || !/^\d{1,20}$/u.test(fields[19] ?? '')) throw new CodexConductorPeerError();
  return { pid, startTime: fields[19]! };
}

// distinguish exact kernel objects independently of pathname spelling
function identity(entry: BigIntStats): string { return `${entry.dev}:${entry.ino}`; }

// retain the sealed executable's exact immutable publication stamp
function executableStamp(entry: BigIntStats): string[] {
  return [entry.dev, entry.ino, entry.mode, entry.uid, entry.nlink, entry.size, entry.mtimeNs, entry.ctimeNs].map(String);
}

// accept only canonical filesystem selectors for the fixed host probe
function path(value: string): boolean {
  return value !== '/' && isAbsolute(value) && normalize(value) === value && Buffer.byteLength(value) <= 4096
    && !/[\x00-\x1f\x7f\p{Cs}]/u.test(value);
}

// verify this actual caller is visible from the independent procfs mount
function callerView(proc: string, expectedBoot: string, expectedNet: string): string {
  const root = lstatSync(proc, { bigint: true });
  // a writable lookalike tree or different pid view is not an authority
  if (!root.isDirectory() || realpathSync(proc) !== proc || statfsSync(proc, { bigint: true }).type !== procMagic
      || procBytes(join(proc, 'sys/kernel/random/boot_id'), 80).toString().trim() !== expectedBoot
      || procBytes('/proc/sys/kernel/random/boot_id', 80).toString().trim() !== expectedBoot) throw new CodexConductorPeerError();
  const observed = readlinkSync(join(proc, 'self'));
  if (!/^[1-9]\d{0,9}$/u.test(observed)) throw new CodexConductorPeerError();
  const host = join(proc, observed);
  const local = task('/proc/self');
  const foreign = task(host);
  const ids = /^NSpid:[\t ]+([\d\t ]+)$/mu.exec(procBytes(join(host, 'status'), 16384).toString())?.[1]?.trim().split(/\s+/u);
  // compare caller namespaces and executable from each actual mount
  if (local.pid !== process.pid || foreign.pid !== Number(observed) || local.startTime !== foreign.startTime
      || ids?.[0] !== observed || ids.at(-1) !== String(process.pid)
      || readlinkSync(join(host, 'ns/pid')) !== readlinkSync('/proc/self/ns/pid')
      || readlinkSync(join(host, 'ns/net')) !== expectedNet
      || identity(statSync(join(host, 'exe'), { bigint: true })) !== identity(statSync('/proc/self/exe', { bigint: true }))) throw new CodexConductorPeerError();
  return identity(root);
}

// hash the kernel executable independently after the host has verified its seals
async function verifiedExecutable(file: string, stamp: readonly string[], expected: string, signal: AbortSignal, deadline: number): Promise<boolean> {
  const fd = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const entry = await fd.stat({ bigint: true });
    // hash only the exact, bounded memfd named by the actual host observation
    if (!entry.isFile() || entry.size < 4n || entry.size > BigInt(maxExecutable) || executableStamp(entry).join(':') !== stamp.join(':')) return false;
    const bytes = Buffer.allocUnsafe(1024 * 1024);
    const hash = createHash('sha256');
    const size = Number(entry.size);
    // keep the metadata deadline across every past and future read
    for (let offset = 0; offset < size;) {
      if (signal.aborted || performance.now() >= deadline) return false;
      const { bytesRead } = await fd.read(bytes, 0, Math.min(bytes.length, size - offset), offset);
      if (bytesRead <= 0) return false;
      hash.update(bytes.subarray(0, bytesRead));
      offset += bytesRead;
    }
    return hash.digest('hex') === expected && executableStamp(await fd.stat({ bigint: true })).join(':') === stamp.join(':');
  } finally { await fd.close(); }
}

export type CodexConductorHostedPeerOptions = Readonly<{
  socket: Socket; expected: CodexConductorBootstrapTarget; hostProc: string; signal: AbortSignal;
  tmux: string; tmuxSocket: string; node: string; nodeManifest: string; nodeSha256: string; hostModule: string; moduleDigest: string;
}>;

/** only the fixed host job and real local kernel checks can produce this opaque capability */
export async function proveCodexConductorHostedPeer(options: CodexConductorHostedPeerOptions): Promise<CodexConductorHostedPeerWitness> {
  try {
    const { socket, hostProc, signal, tmux, tmuxSocket, node, nodeManifest, nodeSha256, hostModule, moduleDigest } = options;
    const { birth, uid, cmdlineSha256 } = options.expected;
    const target = { uid, cmdlineSha256, nodeSha256 };
    const snapshot = snapshotCodexConductorSocket(socket);
    const inputs = peerInputs({ clientSocketInode: snapshot.clientSocketInode, expectedNetNamespace: snapshot.netNamespace, expectedHolderBirth: birth });
    const exact = inputs.expectedHolderBirth;
    const deadline = performance.now() + 8_000;
    // reject malformed selectors, unrelated socket owners and stale local attachments before host work
    if (!path(node) || !path(hostModule) || !path(tmux) || !path(tmuxSocket) || !path(hostProc) || !validTarget(target)
        || uid !== process.getuid?.() || moduleDigest !== compiledCodexConductorPeerDigest() || signal.aborted
        || typeof nodeManifest !== 'string' || Buffer.byteLength(nodeManifest) > 8192) throw new CodexConductorPeerError();
    const manifest: unknown = JSON.parse(nodeManifest);
    // the same independently admitted bytes identify both the verifier and the target node
    if (!Array.isArray(manifest) || manifest.length !== 4 || manifest[1] !== nodeSha256) throw new CodexConductorPeerError();
    const anchor = callerView(hostProc, exact.bootId, snapshot.netNamespace);
    const tmuxEntry = lstatSync(tmuxSocket, { bigint: true });
    if (!tmuxEntry.isSocket() || tmuxEntry.uid !== BigInt(uid) || realpathSync(tmuxSocket) !== tmuxSocket) throw new CodexConductorPeerError();
    const binary = realpathSync(tmux);
    const loaded = lstatSync(binary, { bigint: true });
    // use only the independently configured host client or wrapper at its exact regular executable
    if (!loaded.isFile() || (loaded.mode & 0o111n) === 0n || (loaded.mode & 0o6022n) !== 0n) throw new CodexConductorPeerError();
    const shell = codexConductorHostPeerCommand(node, nodeManifest, pathToFileURL(hostModule).href, moduleDigest,
      JSON.stringify({ ...inputs, hosted: target }));
    // retain the fixed tmux command ceiling and escape its format expansion
    if (Buffer.byteLength(shell) > 12_000) throw new CodexConductorPeerError();
    const { stdout, stderr } = await run(tmux, ['-S', tmuxSocket, 'run-shell', shell.replaceAll('#', '##')], {
      cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, timeout: 5_000, maxBuffer: 2048, signal, killSignal: 'SIGKILL',
    });
    if (stderr !== '' || identity(lstatSync(tmuxSocket, { bigint: true })) !== identity(tmuxEntry)
        || realpathSync(tmux) !== binary || executableStamp(lstatSync(binary, { bigint: true })).join(':') !== executableStamp(loaded).join(':')) {
      throw new CodexConductorPeerError();
    }
    const evidence = decodePeer(stdout, inputs, true) as SealedEvidence;
    const remote = join(hostProc, String(exact.pid));
    const executable = join(remote, 'exe');
    const remoteFd = join(remote, 'fd', String(evidence.holderFd));
    // every later sender transition must still own the exact connected kernel objects
    const current = (): boolean => {
      try {
        if (signal.aborted || !snapshot.stillCurrent() || callerView(hostProc, exact.bootId, evidence.netNamespace) !== anchor) return false;
        const before = task(remote);
        const fd = statSync(remoteFd, { bigint: true });
        const exe = statSync(executable, { bigint: true });
        // the sealed anonymous image remains immutable throughout every bootstrap transition
        if (!exe.isFile() || exe.uid !== BigInt(uid) || exe.nlink !== 0n || (exe.mode & 0o7777n) !== 0o500n
            || !readlinkSync(executable).startsWith('/memfd:') || executableStamp(exe).join(':') !== evidence.image.join(':')) return false;
        const currentCmdline = createHash('sha256').update(procBytes(join(remote, 'cmdline'), maxCmdline)).digest('hex');
        const after = task(remote);
        return before.pid === exact.pid && before.startTime === exact.startTime && after.pid === exact.pid && after.startTime === exact.startTime
          && readlinkSync(join(remote, 'ns/net')) === evidence.netNamespace && fd.isSocket()
          && String(fd.dev) === evidence.socketDevice && fd.ino === BigInt(evidence.peerSocketInode)
          && currentCmdline === cmdlineSha256
          && readlinkSync(remoteFd) === `socket:[${evidence.peerSocketInode}]` && snapshot.stillCurrent() && !signal.aborted;
      } catch { return false; }
    };
    // a serialized host receipt never wins against the live local socket or wrong bytes
    if (!current() || !await verifiedExecutable(executable, evidence.image, nodeSha256, signal, deadline)
        || performance.now() >= deadline || !current()) throw new CodexConductorPeerError();
    const witness = Object.freeze(Object.create(null)) as CodexConductorHostedPeerWitness;
    hostedPeers.set(witness, { socket, binding: Object.freeze({ birth: exact, signal, current }) });
    return witness;
  } catch { throw new CodexConductorPeerError(); }
}

/** consume only the private capability on its original accepted socket */
export function takeCodexConductorHostedPeer(socket: Socket, witness: CodexConductorHostedPeerWitness): HostedBinding | undefined {
  const record = hostedPeers.get(witness);
  // a genuine capability for a different descriptor cannot release bootstrap bytes
  if (record === undefined || record.socket !== socket || !record.binding.current()) return undefined;
  hostedPeers.delete(witness);
  return record.binding;
}
