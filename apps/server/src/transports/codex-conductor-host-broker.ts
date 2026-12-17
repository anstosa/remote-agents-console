import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { isAbsolute, join, normalize } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { deflateSync } from 'node:zlib';
import { run, tmuxFormatLiteral } from '../tmux/command.js';
import type { CodexConductorBirth } from './codex-conductor-containment.js';
import type { CodexConductorVerifiedHostNode } from './codex-conductor-host-capture.js';
import { snapshotCodexConductorHostSelf } from './codex-conductor-host-self.js';
import { captureCodexConductorModuleClosure, codexConductorModuleClosureLoader } from './codex-conductor-module-closure.js';
import { snapshotCodexConductorSocket, type CodexConductorPeerEvidence, type CodexConductorSocketSnapshot } from './codex-conductor-peer.js';

type Directory = Readonly<{ path: string; device: string; inode: string; uid: number }>;
type Image = CodexConductorVerifiedHostNode & Readonly<{ device: string; inode: string }>;
export type CodexConductorHostBrokerOptions = Readonly<{
  /** existing unique empty allocation and independently admitted executable */
  directory: Directory;
  image: Image;
  hostProc: string;
  current(): boolean;
  /** trusted concrete reciprocal unix_diag observation inside the configured host view */
  peer(snapshot: CodexConductorSocketSnapshot, expected: CodexConductorBirth): Promise<CodexConductorPeerEvidence>;
  environment?: NodeJS.ProcessEnv;
  command?: typeof run;
  signal?: AbortSignal;
}>;
export type CodexConductorHostBrokerDiagnostic = Readonly<{
  schema: 'rac-codex-conductor-host-preflight/v1';
  parentHostPid: number;
  childPid: number;
  nodeSha256: string;
  manifestSha256: string;
  retired: true;
}>;

const unavailable = 'Conductor host broker preflight unavailable';
const digest = /^[a-f0-9]{64}$/u;
const uint = /^(?:0|[1-9]\d{0,19})$/u;
const start = /^\d{1,24}$/u;
const bound = 8192;
const timeoutMs = 22_000;
const maxCommand = 12_000;
// match the existing sealed host node verifier and snapshot limit
const maximumNodeImage = 512 * 1024 * 1024;

// the sealed node begins with a fixed byte receiver, never a bootstrap or generic executor
const starter = String.raw`
import {createHash} from 'node:crypto';
import {Socket} from 'node:net';
const [fd, token, loaderSha, manifestSha, version] = process.argv.slice(1);
// original module files must not be readable during the proof
if (process.versions.node!==version || process.permission?.has('fs.read')!==false) process.exit(1);
const s = new Socket({fd:Number(fd),readable:true,writable:true});
// authenticate both bounded preload payloads independently
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
let pending = Buffer.alloc(0), loading = false, dead = false, loaded = false, received = false;
// close only the attested channel on malformed input or timeout
const stop = () => { dead=true; s.destroy(); };
const cap = setTimeout(stop, 16000);
s.on('error', stop);
// distinguish withholding all payload from rejecting an actual payload
s.on('close', () => { dead=true; clearTimeout(cap); if (!loaded) process.exitCode=received?2:1; });
s.on('data', async chunk => {
  received=true;
  try {
    // one bounded frame may arrive in multiple packets
    if (dead || loading || pending.length+chunk.length>2113544) throw 1;
    pending=Buffer.concat([pending,chunk]);
    if (pending.length<8) return;
    const l=pending.readUInt32BE(0), m=pending.readUInt32BE(4);
    if (!l || l>16384 || !m || m>2097152 || pending.length>8+l+m) throw 1;
    if (pending.length<8+l+m) return;
    loading=true;
    const loader=pending.subarray(8,8+l), manifest=pending.subarray(8+l);
    // never load executable bytes not named by the fixed launch digest
    if (sha(loader)!==loaderSha || sha(manifest)!==manifestSha) throw 1;
    const api=await import('data:text/javascript;base64,'+loader.toString('base64'));
    const entry=await api.loadCodexConductorModuleClosure(manifest,manifestSha);
    // the export is only observed; no role bootstrap is permitted here
    if (dead || typeof entry.startCodexConductorHostBootstrap!=='function') throw 1;
    loaded=true;
    s.end(JSON.stringify({loaded:true,token,manifestSha256:manifestSha})+'\n');
  } catch { stop(); }
});
`;

// host proc identities are read independently of the node application and never from a socket frame
export const codexConductorOwnedHostProc = String.raw`
def require(ok):
    if not ok:
        raise ValueError()
def birth(pid):
    text=open('/proc/%d/stat'%pid).read(4096)
    fields=text[text.rfind(')')+2:].split()
    require(text.split(' ',1)[0]==str(pid) and fields[0] not in ('X','Z','x'))
    return dict(pid=pid,startTime=fields[19],bootId=open('/proc/sys/kernel/random/boot_id').read(80).strip()),int(fields[1])
def identity(entry):
    return (str(entry.st_dev),str(entry.st_ino))
def image_sha(fd,length):
    value=hashlib.sha256()
    offset=0
    while offset<length:
        block=os.pread(fd,min(1048576,length-offset),offset)
        require(block)
        value.update(block)
        offset+=len(block)
    require(not os.pread(fd,1,offset))
    return value.hexdigest()
def seals(fd):
    # Linux UAPI stays stable when Python lacks header-derived constants
    return fcntl.fcntl(fd,1034)&0x000f==0x000f
`;

// copy and authenticate an independently approved image before any elf execution
export const codexConductorSealHostImage = `
def seal_node(image,name):
    sealed=None
    require(os.path.realpath(image['canonicalPath'],strict=True)==image['canonicalPath'])
    fd=os.open(image['canonicalPath'],os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK|os.O_CLOEXEC)
    try:
        before=os.fstat(fd)
        require(stat.S_ISREG(before.st_mode) and before.st_nlink==1 and 6<=before.st_size<=${maximumNodeImage}
            and before.st_mode&0o6022==0 and before.st_mode&0o111
            and identity(before)==(image['device'],image['inode']) and os.pread(fd,6,0)==bytes((127,69,76,70,2,1)))
        sealed=os.memfd_create(name,os.MFD_ALLOW_SEALING|os.MFD_CLOEXEC)
        received=0
        while received<before.st_size:
            block=os.pread(fd,min(1048576,before.st_size-received),received)
            require(block)
            received+=len(block)
            view=memoryview(block)
            while view:
                count=os.write(sealed,view)
                require(count>0)
                view=view[count:]
        after=os.fstat(fd)
        named=os.stat(image['canonicalPath'],follow_symlinks=False)
        require(identity(before)==identity(after)==identity(named) and before.st_size==after.st_size==named.st_size
            and before.st_ctime_ns==after.st_ctime_ns==named.st_ctime_ns and not os.pread(fd,1,received))
        os.fchmod(sealed,0o500)
        fcntl.fcntl(sealed,1033,0x000f)
        require(seals(sealed) and image_sha(sealed,received)==image['nodeSha256'])
        return sealed
    except Exception:
        if sealed is not None:
            os.close(sealed)
        raise
    finally:
        os.close(fd)

`;

// accept one exact caller, pass only its socket to one owned child, and physically reap it
const launcher = `
import fcntl,hashlib,json,os,socket,stat,struct,subprocess,sys
${codexConductorOwnedHostProc}
${codexConductorSealHostImage}
data=json.loads(sys.argv[1])
driver=sys.argv[2]
root=data['directory']
image=data['image']
caller=data['caller']
root_fd=None
listener=None
peer=None
child=None
sealed=None
token=data['token']
child_birth=None
owned=False

# publish bounded non-secret receipts without replacing an existing allocation entry
def publish(name,value):
    value['token']=token
    fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=root_fd)
    try:
        content=json.dumps(value,separators=(',',':')).encode()
        require(os.write(fd,content)==len(content))
    finally:
        os.close(fd)

try:
    os.chdir('/')
    require(os.path.realpath(root['path'],strict=True)==root['path'])
    root_fd=os.open(root['path'],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
    directory=os.fstat(root_fd)
    require(identity(directory)==(root['device'],root['inode']) and stat.S_IMODE(directory.st_mode)==0o700
        and directory.st_uid==root['uid']==os.getuid())
    # one entry suffices to refuse a nonempty pinned directory
    with os.scandir(root_fd) as entries:
        require(next(entries,None) is None)
    owned=True
    sealed=seal_node(image,'rac-conductor-broker')

    os.umask(0o177)
    listener=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
    name='preflight.sock'
    listener.bind('/proc/self/fd/%d/'%root_fd+name)
    endpoint=identity(os.stat(name,dir_fd=root_fd,follow_symlinks=False))
    listener.listen(1)
    publish('ready.json',dict(device=endpoint[0],inode=endpoint[1]))
    listener.settimeout(6)
    peer,_=listener.accept()
    listener.close()
    listener=None
    peer_pid,uid,_=struct.unpack('=3i',peer.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))
    # map the connected kernel peer back to the caller's frozen actual host view
    require(peer_pid==caller['hostPid'] and uid==root['uid'])
    parent,_=birth(peer_pid)
    require(parent['bootId']==caller['bootId'] and parent['startTime']==caller['startTime'])
    for name,ns in caller['namespaces'].items():
        require(os.readlink('/proc/%d/ns/'%peer_pid+name)==ns)
    require(identity(os.stat('/proc/%d/exe'%peer_pid))==(caller['executable']['device'],caller['executable']['inode']))
    require(birth(peer_pid)[0]==parent)
    peer_fd=peer.fileno()
    peer_inode=os.fstat(peer_fd).st_ino
    # pass only the connected fd, not the listener, filesystem anchor or executable fd
    child=subprocess.Popen(['node','--permission','--input-type=module','-e',driver,'--',str(peer_fd),token,
        data['loaderSha256'],data['manifestSha256'],image['nodeVersion']],
        executable='/proc/%d/fd/%d'%(os.getpid(),sealed),stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,env={'PATH':'/usr/bin:/bin','LANG':'C.UTF-8'},pass_fds=(peer_fd,))
    peer.close()
    peer=None
    child_birth,ppid=birth(child.pid)
    require(ppid==os.getpid() and identity(os.stat('/proc/%d/exe'%child.pid))==identity(os.fstat(sealed)))
    publish('child.json',dict(child=child_birth,parent=parent,peerInode=peer_inode,fd=peer_fd))
    child.wait(timeout=15)
except Exception:
    pass
finally:
    # an error or lack of payload cannot leave any preflight child running
    if peer is not None:
        peer.close()
    if listener is not None:
        listener.close()
    if child is not None:
        if child.poll() is None:
            child.kill()
        child.wait()
    if sealed is not None:
        os.close(sealed)
    if root_fd is not None:
        # retain the private socket inode for allocation retirement without a path unlink race
        try:
            if owned:
                publish('terminal.json',dict(child=child_birth,code=None if child is None else child.returncode))
        finally:
            os.close(root_fd)
`;

// independently bind the actual child fd, sealed bytes and birth after reciprocal socket diagnosis
const verifyImage = `
import fcntl,hashlib,json,os,stat,sys
${codexConductorOwnedHostProc}
try:
    os.chdir('/')
    value=json.loads(sys.argv[1])
    child=value['child']
    pid=child['pid']
    path='/proc/%d'%pid
    def same():
        require(birth(pid)[0]==child and os.readlink(path+'/ns/net')==value['net'])
        socket=os.stat(path+'/fd/'+str(value['fd']))
        require(stat.S_ISSOCK(socket.st_mode) and socket.st_ino==value['peerInode'])
        require(os.readlink(path+'/exe')=='/memfd:rac-conductor-broker (deleted)')
    same()
    file=os.open(path+'/exe',os.O_RDONLY|os.O_CLOEXEC)
    try:
        entry=os.fstat(file)
        require(stat.S_ISREG(entry.st_mode) and entry.st_uid==value['uid'] and entry.st_nlink==0 and seals(file))
        require(6<=entry.st_size<=${maximumNodeImage} and image_sha(file,entry.st_size)==value['nodeSha256'])
        require(identity(os.stat(path+'/exe'))==identity(entry))
        same()
    finally:
        os.close(file)
    print('verified')
except Exception:
    sys.exit(1)
`;

// retain canonical bounded selectors from independently admitted local coordinates
function path(value: unknown): value is string {
  return typeof value === 'string' && value !== '/' && isAbsolute(value) && normalize(value) === value && !value.endsWith('/')
    && Buffer.byteLength(value) <= 4096 && !/[\x00-\x1f\x7f\\*?\[\]\p{Cs}]/u.test(value);
}
// pass exact trusted selectors through the non-login shell
function quote(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }
// give launch and preload one common byte identity
function sha(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex'); }
// keep filesystem identities decimal and lossless in both runtimes
function identity(value: unknown): value is string { return typeof value === 'string' && uint.test(value); }

// validate explicit evidence fields without using them as authority
function fields(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(name => Object.hasOwn(value, name));
}

// the birth is minted by the trusted parent, not a frame from the sealed child
function birth(value: unknown, bootId: string): value is CodexConductorBirth {
  return fields(value, ['pid', 'startTime', 'bootId']) && typeof value.pid === 'number' && Number.isSafeInteger(value.pid)
    && value.pid > 1 && value.pid <= 0x7fffffff && value.bootId === bootId && typeof value.startTime === 'string' && start.test(value.startTime);
}
// bound numeric kernel coordinates before any host query
function coordinate(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

// check the exact source directory and pin it for bounded receipt reads
function named(directory: Directory): boolean {
  try {
    const info = lstatSync(directory.path, { bigint: true });
    return realpathSync(directory.path) === directory.path && info.isDirectory() && String(info.dev) === directory.device
      && String(info.ino) === directory.inode && Number(info.uid) === directory.uid && (info.mode & 0o7777n) === 0o700n;
  } catch { return false; }
}

// check only the first entry of the exact pinned allocation
function empty(fd: number): boolean {
  const entries = opendirSync(`/proc/self/fd/${fd}`, { bufferSize: 1 });
  try { return entries.readSync() === null; }
  finally { entries.closeSync(); }
}

// read a completed private receipt from the pinned directory without following a replacement
function receipt(fd: number, basename: 'ready.json' | 'child.json' | 'terminal.json', uid: number): unknown {
  let handle: number | undefined;
  try {
    const file = `/proc/self/fd/${fd}/${basename}`;
    handle = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const first = fstatSync(handle, { bigint: true });
    // never trust special inodes, oversize data or permissive access
    if (!first.isFile() || first.nlink !== 1n || first.size > BigInt(bound)
        || Number(first.uid) !== uid || (first.mode & 0o7777n) !== 0o600n) throw new Error(unavailable);
    // the fixed publisher uses one write; an empty exclusive file is not a receipt yet
    if (first.size === 0n) return undefined;
    const bytes = Buffer.alloc(bound + 1);
    const count = readSync(handle, bytes, 0, bytes.length, 0);
    const last = lstatSync(file, { bigint: true });
    // decode only the exact unchanged once-published record
    if (BigInt(count) !== first.size || first.ino !== last.ino || first.dev !== last.dev || first.ctimeNs !== last.ctimeNs) throw new Error(unavailable);
    return JSON.parse(bytes.subarray(0, count).toString('utf8'));
  } catch (error) {
    // a record not yet published is distinct from a bad published record
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(unavailable);
  } finally {
    // close the one owned receipt fd
    if (handle !== undefined) closeSync(handle);
  }
}

// wait only within the bounded synthetic preflight, not an operator callback
async function until<T>(deadline: number, sample: () => T | undefined): Promise<T> {
  // use elapsed time even when the civil clock changes
  while (performance.now() < deadline) {
    const value = sample();
    // absence is the only retryable result
    if (value !== undefined) return value;
    await delay(20);
  }
  throw new Error(unavailable);
}

// bound an asynchronous host observation independently of its trusted implementation
async function within<T>(deadline: number, pending: Promise<T>): Promise<T> {
  const stop = new AbortController();
  try {
    return await Promise.race([pending, delay(Math.max(0, deadline - performance.now()), undefined, { signal: stop.signal })
      .then(() => { throw new Error(unavailable); })]);
  } finally {
    stop.abort();
  }
}

/** verify one fixed public module preload and retire it; never start a holder or grant admission */
export async function preflightCodexConductorHostBroker(options: CodexConductorHostBrokerOptions): Promise<CodexConductorHostBrokerDiagnostic> {
  try { return await preflight(options); }
  catch { throw new Error(unavailable); }
}

// retain the exact socket and allocation for the duration of a bounded attestation
async function preflight(options: CodexConductorHostBrokerOptions): Promise<CodexConductorHostBrokerDiagnostic> {
  // project only public selectors into the host argv, not additional caller fields
  const directory = Object.freeze({ path: options.directory.path, device: options.directory.device,
    inode: options.directory.inode, uid: options.directory.uid });
  const image = Object.freeze({ canonicalPath: options.image.canonicalPath, device: options.image.device,
    inode: options.image.inode, nodeSha256: options.image.nodeSha256, nodeVersion: options.image.nodeVersion, fingerprint: options.image.fingerprint });
  const environment = options.environment ?? process.env;
  const command = options.command ?? run;
  const tmuxDirectory = environment.RAC_HOST_TMUX_DIR;
  const tmux = environment.RAC_TMUX_BIN ?? '/usr/bin/tmux';
  // require ongoing caller ownership and the same dispatch route
  const active = (): boolean => options.current() === true && !options.signal?.aborted && environment.RAC_HOST_TMUX_DIR === tmuxDirectory
    && (environment.RAC_TMUX_BIN ?? '/usr/bin/tmux') === tmux && named(directory);
  // reject incomplete admission before reading or launching any code
  if (!path(tmuxDirectory) || !path(tmux) || !path(options.hostProc) || !path(directory.path) || !path(image.canonicalPath)
      || !identity(directory.device) || !identity(directory.inode) || !identity(image.device) || !identity(image.inode)
      || directory.uid !== process.getuid?.() || !digest.test(image.nodeSha256) || !/^\d+\.\d+\.\d+$/u.test(image.nodeVersion)
      || sha(JSON.stringify([image.canonicalPath, image.nodeSha256, image.nodeVersion])) !== image.fingerprint || !active()) throw new Error(unavailable);
  const caller = snapshotCodexConductorHostSelf(options.hostProc);
  const token = randomUUID();
  const socketPath = join(directory.path, 'preflight.sock');
  // bound the socket name before opening the exact directory
  if (Buffer.byteLength(socketPath) > 100 || !active()) throw new Error(unavailable);
  const local = openSync(directory.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  let socket: Socket | undefined;
  let launchDispatched = false;
  const deadline = performance.now() + timeoutMs;
  // rebind every post-await observation to the actual caller
  const check = (): void => {
    // a different proc view cannot authorize use of the old connection
    if (!active() || !isDeepStrictEqual(caller, snapshotCodexConductorHostSelf(options.hostProc))) throw new Error(unavailable);
  };
  // fixed host jobs contain only bounded selectors, never module bytes or an arbitrary script
  const job = async (script: string, selectors: object, extra?: string) => {
    // tmux bounds an individual command; only these fixed python jobs are compressed
    const encoded = deflateSync(script).toString('base64');
    const bootstrap = `import zlib,base64;exec(zlib.decompress(base64.b64decode("${encoded}")))`;
    const shell = ['/usr/bin/env -i PATH=/usr/bin:/bin LANG=C.UTF-8 /usr/bin/python3 -I -S -B -c', quote(bootstrap),
      quote(JSON.stringify(selectors)), ...(extra === undefined ? [] : [quote(extra)])].join(' ');
    // never split a too-long launcher into mutable follow-up commands
    if (Buffer.byteLength(shell) > maxCommand) throw new Error(unavailable);
    return within(deadline, command(tmux, ['-S', join(tmuxDirectory, 'default'), 'run-shell',
      ...(extra === undefined ? [] : ['-b']), tmuxFormatLiteral(shell)], undefined, 5000));
  };
  // a missing terminal receipt never permits sweeping the caller's allocation
  const completed = async () => until(deadline, () => receipt(local, 'terminal.json', directory.uid));
  try {
    const info = fstatSync(local, { bigint: true });
    // use one exact fresh anchor for both emptiness and subsequent receipts
    if (String(info.dev) !== directory.device || String(info.ino) !== directory.inode || !empty(local)) throw new Error(unavailable);
    const captured = captureCodexConductorModuleClosure();
    const loader = Buffer.from(codexConductorModuleClosureLoader);
    const manifest = Buffer.from(captured.manifest);
    check();
    launchDispatched = true;
    const launch = await job(launcher, { directory, image, caller, token, loaderSha256: sha(loader), manifestSha256: captured.manifestSha256 }, starter);
    // launcher submission does not attest a uid, process or socket
    if (launch.code !== 0 || launch.timedOut || launch.stdoutTruncated || launch.stderr !== '') throw new Error(unavailable);
    await until(deadline, () => {
      check();
      // a terminal refusal can never authenticate the preflight socket
      if (receipt(local, 'terminal.json', directory.uid) !== undefined) throw new Error(unavailable);
      const ready = receipt(local, 'ready.json', directory.uid);
      // a path that has not reached listen cannot race the first connect
      if (ready === undefined) return undefined;
      const endpoint = lstatSync(socketPath, { bigint: true });
      if (!fields(ready, ['device', 'inode', 'token']) || ready.token !== token || !endpoint.isSocket()
          || Number(endpoint.uid) !== directory.uid || (endpoint.mode & 0o7777n) !== 0o600n
          || String(endpoint.dev) !== ready.device || String(endpoint.ino) !== ready.inode) throw new Error(unavailable);
      return true;
    });
    socket = connect(socketPath);
    let released = false;
    let invalid = false;
    let ended = false;
    let response = Buffer.alloc(0);
    // no bytes can be accepted from a child before it has passed reciprocal proof
    socket.on('data', bytes => {
      // unprompted or oversized output cannot be interpreted as evidence
      if (!released || response.length + bytes.length > bound) { invalid = true; socket?.destroy(); return; }
      response = Buffer.concat([response, bytes]);
    });
    socket.on('error', () => { invalid = true; });
    socket.on('end', () => { ended = true; });
    // abort breaks only this retained connection
    const destroy = () => socket?.destroy();
    options.signal?.addEventListener('abort', destroy, { once: true });
    try {
      await until(deadline, () => {
        check();
        if (invalid || socket!.destroyed) throw new Error(unavailable);
        return socket!.connecting ? undefined : true;
      });
      const localSocket = snapshotCodexConductorSocket(socket);
      const observed = await until(deadline, () => {
        check();
        if (invalid || !localSocket.stillCurrent() || receipt(local, 'terminal.json', directory.uid) !== undefined) throw new Error(unavailable);
        return receipt(local, 'child.json', directory.uid);
      });
      const parent = { pid: caller.hostPid, startTime: caller.startTime, bootId: caller.bootId };
      if (!fields(observed, ['child', 'parent', 'peerInode', 'fd', 'token']) || observed.token !== token
          || !birth(observed.child, caller.bootId) || !isDeepStrictEqual(observed.parent, parent)
          || !coordinate(observed.fd, 3, 0x7fffffff) || !coordinate(observed.peerInode, 1, 0xffffffff)) throw new Error(unavailable);
      const child = observed.child;
      const peer = await within(deadline, options.peer(localSocket, child));
      check();
      if (invalid || !localSocket.stillCurrent() || peer.schema !== 'rac-codex-conductor-peer/v1'
          || peer.clientSocketInode !== localSocket.clientSocketInode || peer.netNamespace !== caller.namespaces.net
          || !isDeepStrictEqual(peer.holderBirth, child) || peer.holderFd !== observed.fd || peer.peerSocketInode !== observed.peerInode) throw new Error(unavailable);
      const verified = await job(verifyImage, { child, fd: observed.fd, peerInode: observed.peerInode,
        net: caller.namespaces.net, uid: directory.uid, nodeSha256: image.nodeSha256 });
      check();
      // release only the public fixed code after the final local and independent kernel checks
      if (invalid || !localSocket.stillCurrent() || verified.code !== 0 || verified.timedOut || verified.stdoutTruncated
          || verified.stderr !== '' || verified.stdout.trim() !== 'verified') throw new Error(unavailable);
      const sizes = Buffer.alloc(8);
      sizes.writeUInt32BE(loader.length);
      sizes.writeUInt32BE(manifest.length, 4);
      released = true;
      socket.write(Buffer.concat([sizes, loader, manifest]));
      const retired = await completed();
      // the parent may publish retirement before node has drained the last socket frame
      await until(deadline, () => ended ? true : undefined);
      check();
      if (invalid || !fields(retired, ['child', 'code', 'token']) || retired.token !== token
          || retired.code !== 0 || !isDeepStrictEqual(retired.child, child) || !response.toString('utf8').endsWith('\n')) throw new Error(unavailable);
      const result: unknown = JSON.parse(response.toString('utf8'));
      if (!fields(result, ['loaded', 'token', 'manifestSha256']) || result.loaded !== true || result.token !== token
          || result.manifestSha256 !== captured.manifestSha256) throw new Error(unavailable);
      return Object.freeze({ schema: 'rac-codex-conductor-host-preflight/v1', parentHostPid: parent.pid, childPid: child.pid,
        nodeSha256: image.nodeSha256, manifestSha256: captured.manifestSha256, retired: true });
    } finally {
      options.signal?.removeEventListener('abort', destroy);
    }
  } finally {
    socket?.destroy();
    // only the trusted launcher may stop/reap this job; retain unknown outcomes in its exact allocation
    if (launchDispatched) await completed().catch(() => undefined);
    closeSync(local);
  }
}
