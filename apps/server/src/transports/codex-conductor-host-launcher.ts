import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, opendirSync, readlinkSync, readSync, realpathSync, statSync, type BigIntStats } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { isAbsolute, join, normalize } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { deflateSync } from 'node:zlib';
import { run, tmuxFormatLiteral } from '../tmux/command.js';
import { sendCodexConductorBootstrap, type CodexConductorBootstrapDelivery, type CodexConductorBootstrapExchangeIdentity } from './codex-conductor-bootstrap-channel.js';
import { acceptCodexConductorHostedControlPeer } from './codex-conductor-control-socket.js';
import type { CodexConductorBirth } from './codex-conductor-containment.js';
import { codexConductorOwnedHostProc, codexConductorSealHostImage, type CodexConductorHostBrokerOptions } from './codex-conductor-host-broker.js';
import { CodexConductorHostCapture } from './codex-conductor-host-capture.js';
import { snapshotCodexConductorHostSelf, type CodexConductorHostSelf } from './codex-conductor-host-self.js';
import { captureCodexConductorModuleClosure, codexConductorModuleClosureLoader } from './codex-conductor-module-closure.js';
import { bindCodexConductorHostMetadataDescriptor, codexConductorHostMetadataSchema, publishCodexConductorHostMetadataDelivery,
  readCodexConductorHostMetadataFailure, readCodexConductorHostMetadataReceipt,
  type CodexConductorHostMetadataBinding, type CodexConductorHostMetadataFailure, type CodexConductorHostMetadataReceipt } from './codex-conductor-host-metadata.js';

type Directory = CodexConductorHostBrokerOptions['directory'];
type Image = CodexConductorHostBrokerOptions['image'];
export type CodexConductorHostLaunchOptions = Readonly<{
  directory: Directory;
  image: Image;
  hostProc: string;
  descriptor: Buffer;
  /** the caller transfers ownership of both independent key buffers even on early refusal */
  controllerKey: Buffer;
  answerKey: Buffer;
  /** independent role/source admission remains the owning factory's responsibility */
  current(): boolean;
  environment?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}>;
export type CodexConductorHostLaunchReceipt = Readonly<{
  child: CodexConductorBirth; fd: number; nonce: string; caller: CodexConductorHostSelf;
  hostLaunch: CodexConductorHostSelf; hostRoot: Readonly<{ device: string; inode: string }>;
}>;
export type CodexConductorHostLaunch = Readonly<{ delivery: CodexConductorBootstrapDelivery; owner: CodexConductorBirth;
  hostLaunch: CodexConductorHostSelf; hostRoot: CodexConductorHostLaunchReceipt['hostRoot']; moduleClosureSha256?: string;
  metadataSupervisor?: CodexConductorBirth }>;

const unavailable = 'Conductor persistent host delivery unavailable';
const startupMs = 30_000;
const keyBytes = 32;
const descriptorLimit = 1152 * 1024;
const loaderLimit = 16 * 1024;
const manifestLimit = 2 * 1024 * 1024;
const receiptLimit = 8192;
// fit the fixed public supervisor and long canonical paths below the per-argument limit
const shellLimit = 64 * 1024;
const digest = /^[a-f0-9]{64}$/u;
const numberText = /^(?:0|[1-9]\d{0,19})$/u;
const namespaceNames = ['pid', 'net', 'user', 'mnt'] as const;

// the only admitted entry is statically selected by the verified compiled module closure
const starter = String.raw`
import {createHash} from 'node:crypto';
import {closeSync,fstatSync,openSync,readSync} from 'node:fs';
import {Socket} from 'node:net';
const [descriptor, raw]=process.argv.slice(1);
const context=JSON.parse(raw);
const socket=new Socket({fd:Number(descriptor),readable:true,writable:true,allowHalfOpen:true});
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const stop=()=>socket.destroy();
const timeout=new AbortController();
const deadline=timeout.signal;
const timer=setTimeout(()=>timeout.abort(),22000);
const prefix=Buffer.alloc(8);
let publicBytes, prefixOffset=0, payloadOffset=0, split, loaded=false;

// keep exactly the preload reader's bytes separate from the later bootstrap protocol
const preload=new Promise((resolve,reject)=>{
  const fail=()=>{cleanup(); reject(Error('Conductor preload unavailable'));};
  const cleanup=()=>{
    socket.off('readable',read);
    socket.off('end',fail);
    socket.off('close',fail);
    deadline.removeEventListener('abort',fail);
  };
  const read=()=>{
    try{
      // drain available chunks instead of waiting above the stream's high water mark
      while(prefixOffset<8&&socket.readableLength>0){
        const chunk=socket.read(Math.min(8-prefixOffset,socket.readableLength));
        if(!Buffer.isBuffer(chunk))throw Error();
        prefixOffset+=chunk.copy(prefix,prefixOffset);
        chunk.fill(0);
      }
      if(prefixOffset!==8)return;
      if(publicBytes===undefined){
        split=prefix.readUInt32BE(0);
        const manifest=prefix.readUInt32BE(4);
        if(!split||split>16384||!manifest||manifest>2097152)throw Error();
        publicBytes=Buffer.alloc(split+manifest);
      }
      while(payloadOffset<publicBytes.length&&socket.readableLength>0){
        const chunk=socket.read(Math.min(publicBytes.length-payloadOffset,socket.readableLength));
        if(!Buffer.isBuffer(chunk))throw Error();
        payloadOffset+=chunk.copy(publicBytes,payloadOffset);
        chunk.fill(0);
      }
      if(payloadOffset!==publicBytes.length)return;
      if(socket.readableLength!==0)throw Error();
      cleanup();
      resolve(split);
    }catch{fail();}
  };
  socket.once('end',fail);
  socket.once('close',fail);
  deadline.addEventListener('abort',fail,{once:true});
  socket.on('readable',read);
  read();
});
socket.on('error',stop);

// hash the executing memfd rather than rereading the original mutable pathname
function runningNodeFingerprint(){
  const fd=openSync('/proc/self/exe','r');
  try{
    const executable=fstatSync(fd);
    // admit only a bounded anonymous executing image
    if(!executable.isFile()||executable.nlink!==0||executable.size<6||executable.size>134217728)throw Error();
    const hash=createHash('sha256'),chunk=Buffer.alloc(1048576);
    let count=0;
    // hash the same sealed descriptor to eof
    for(let size;(size=readSync(fd,chunk,0,chunk.length,null))!==0;){
      count+=size;
      // refuse any excess before hashing it
      if(count>executable.size)throw Error();
      hash.update(chunk.subarray(0,size));
    }
    // a partial image does not attest the executable
    if(count!==executable.size)throw Error();
    // argv0 is the original canonical source independently opened by the supervisor
    return sha(JSON.stringify([process.argv0,hash.digest('hex'),process.versions.node]));
  }finally{closeSync(fd);}
}

try {
  const split=await preload;
  const loader=publicBytes.subarray(0,split), manifest=publicBytes.subarray(split);
  const closureSha256=sha(manifest),nodeFingerprint=runningNodeFingerprint();
  // the loader and closure must match the same admitted node image
  if(sha(loader)!==context.loaderSha256||closureSha256!==context.manifestSha256||nodeFingerprint!==context.nodeFingerprint)throw Error();
  const api=await import('data:text/javascript;base64,'+loader.toString('base64'));
  const entry=await api.loadCodexConductorModuleClosure(manifest,closureSha256);
  if(deadline.aborted||socket.destroyed||socket.readableLength!==0||typeof entry.runCodexConductorHostBootstrapReceiver!=='function')throw Error();
  publicBytes.fill(0);
  prefix.fill(0);
  // an acknowledged public program is not a bootstrap or native admission receipt
  const receipt='RAC-CODEX-CONDUCTOR-PRELOAD/1 '+context.expected.nonce+' '+context.manifestSha256+'\n';
  await new Promise((resolve,reject)=>socket.write(receipt,error=>error?reject(error):resolve()));
  if(deadline.aborted||socket.destroyed||socket.writableLength!==0||socket.listenerCount('readable')!==0||socket.listenerCount('data')!==0)throw Error();
  clearTimeout(timer);
  socket.off('error',stop);
  loaded=true;
  // the compiled receiver owns this exact socket and must consume/close before native boot
  await entry.runCodexConductorHostBootstrapReceiver({socket,expected:context.expected,caller:context.caller,directory:context.directory,
    packageSource:Object.freeze({closureSha256,nodeFingerprint})});
} catch {
  process.exitCode=1;
} finally {
  clearTimeout(timer);
  publicBytes?.fill(0);
  prefix?.fill(0);
  if(!socket.destroyed)socket.destroy();
  if(!loaded)process.exitCode=1;
}
`;

// run one detached supervisor which waits on its exact child, not on the bootstrap socket
const supervisor = `
import ctypes,fcntl,hashlib,json,os,secrets,socket,stat,struct,subprocess,sys
${codexConductorOwnedHostProc}
${codexConductorSealHostImage}
data=json.loads(sys.argv[1])
driver=sys.argv[2]
raw=sys.argv[3]
context=json.loads(raw)
root=data['directory']
image=data['image']
caller=data['caller']
nonce=context['expected']['nonce']
root_fd=None
listener=None
endpoint_pin=None
peer=None
child=None
sealed=None
child_birth=None
owned=False
publication_attempted=False

# publish only bounded nonsecret receipts without stealing a prior allocation
def publish(name,value):
    value['nonce']=nonce
    blob=json.dumps(value,separators=(',',':')).encode()
    require(0<len(blob)<=${receiptLimit})
    fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=root_fd)
    try:
        require(os.write(fd,blob)==len(blob))
        os.fsync(fd)
    finally:
        os.close(fd)
    os.fsync(root_fd)

# accept only the filesystem inode belonging to this listener
def same_endpoint(value,before):
    return identity(value)==identity(before) and stat.S_ISSOCK(value.st_mode) and value.st_uid==root['uid'] and stat.S_IMODE(value.st_mode)==0o600

# rename atomically without replacing an unrelated name
def move_absent(before_dir,before,after_dir,after):
    rename=ctypes.CDLL(None,use_errno=True).renameat2
    rename.argtypes=[ctypes.c_int,ctypes.c_char_p,ctypes.c_int,ctypes.c_char_p,ctypes.c_uint]
    if rename(before_dir,os.fsencode(before),after_dir,os.fsencode(after),1)!=0:
        raise OSError(ctypes.get_errno(),'private endpoint move refused')

# never unlink a mutable public pathname or an unrelated captured inode
def retire_endpoint(name,before,pin):
    require(identity(os.stat(root['path'],follow_symlinks=False))==identity(os.fstat(root_fd)))
    require(same_endpoint(os.fstat(pin),before) and same_endpoint(os.stat(name,dir_fd=root_fd,follow_symlinks=False),before))
    # move into one owned private directory so the public slot can never be unlinked by race
    quarantine='.bootstrap-retire-'+secrets.token_hex(12)
    mask=os.umask(0o077)
    try:
        os.mkdir(quarantine,0o700,dir_fd=root_fd)
    finally:
        os.umask(mask)
    stage=os.open(quarantine,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=root_fd)
    try:
        pinned=os.fstat(stage)
        require(pinned.st_uid==root['uid'] and stat.S_IMODE(pinned.st_mode)==0o700)
        move_absent(root_fd,name,stage,'socket')
        captured=os.stat('socket',dir_fd=stage,follow_symlinks=False)
        # if the original path changed during the move keep the unrelated object intact
        if not same_endpoint(captured,before):
            move_absent(stage,'socket',root_fd,name)
            raise ValueError()
        require(same_endpoint(os.stat('socket',dir_fd=stage,follow_symlinks=False),os.fstat(pin)))
        os.unlink('socket',dir_fd=stage)
        os.fsync(stage)
        require(identity(os.stat(quarantine,dir_fd=root_fd,follow_symlinks=False))==identity(pinned))
        os.rmdir(quarantine,dir_fd=root_fd)
        os.fsync(root_fd)
        # a new occupant is not the retirement we are allowed to acknowledge
        try:
            os.stat(name,dir_fd=root_fd,follow_symlinks=False)
        except FileNotFoundError:
            return
        raise ValueError()
    finally:
        os.close(stage)

# the independent supervisor captures the actual sealed child's host identities
def child_launch(pid,expected,expected_parent,binary):
    process='/proc/%d'%pid
    first,parent=birth(pid)
    require(first==expected and parent==expected_parent)
    namespace_pids=[row.split()[1:] for row in open(process+'/status').read(32768).splitlines() if row.startswith('NSpid:')]
    require(len(namespace_pids)==1 and len(namespace_pids[0])>0 and all(part.isdecimal() and int(part)>0 for part in namespace_pids[0])
        and int(namespace_pids[0][0])==pid)
    names=('pid','net','user','mnt')
    namespaces={name:os.readlink(process+'/ns/'+name) for name in names}
    exe=os.stat(process+'/exe')
    hostroot=os.stat(process+'/root')
    require(stat.S_ISREG(exe.st_mode) and identity(exe)==identity(binary) and stat.S_ISDIR(hostroot.st_mode))
    # no changed birth, mount root, sealed executable or namespace may publish a positive launch
    require(birth(pid)==(first,parent) and identity(os.stat(process+'/exe'))==identity(exe)
        and identity(os.stat(process+'/root'))==identity(hostroot)
        and all(os.readlink(process+'/ns/'+name)==namespaces[name] for name in names))
    as_identity=lambda item:dict(device=str(item.st_dev),inode=str(item.st_ino))
    return (dict(hostPid=pid,namespacePid=int(namespace_pids[0][-1]),startTime=first['startTime'],
        bootId=first['bootId'],namespaces=namespaces,executable=as_identity(exe)),as_identity(hostroot))

try:
    os.chdir('/')
    os.umask(0o177)
    require(os.path.realpath(root['path'],strict=True)==root['path'])
    root_fd=os.open(root['path'],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
    entry=os.fstat(root_fd)
    require(identity(entry)==(root['device'],root['inode']) and stat.S_IMODE(entry.st_mode)==0o700
        and entry.st_uid==root['uid']==os.getuid())
    with os.scandir(root_fd) as files:
        require(next(files,None) is None)
    publish('launch.json',dict(supervisor=birth(os.getpid())[0],descriptorSha256=context['expected']['descriptorSha256']))
    owned=True
    sealed=seal_node(image,'rac-conductor-owner')
    listener=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
    sock='bootstrap.sock'
    listener.bind('/proc/self/fd/%d/'%root_fd+sock)
    endpoint=os.stat(sock,dir_fd=root_fd,follow_symlinks=False)
    require(stat.S_ISSOCK(endpoint.st_mode) and stat.S_IMODE(endpoint.st_mode)==0o600 and endpoint.st_uid==root['uid'])
    endpoint_pin=os.open(sock,os.O_PATH|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=root_fd)
    require(same_endpoint(os.fstat(endpoint_pin),endpoint))
    listener.listen(1)
    publish('ready.json',dict(device=str(endpoint.st_dev),inode=str(endpoint.st_ino)))
    listener.settimeout(9)
    peer,_=listener.accept()
    pid,uid,_=struct.unpack('=3i',peer.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))
    # independently verify the kernel peer rather than the bootstrap's caller labels
    require(pid==caller['hostPid'] and uid==root['uid'])
    actual,_=birth(pid)
    require(actual==context['caller'])
    for name,ns in caller['namespaces'].items():
        require(os.readlink('/proc/%d/ns/'%pid+name)==ns)
    require(identity(os.stat('/proc/%d/exe'%pid))==(caller['executable']['device'],caller['executable']['inode']))
    require(birth(pid)[0]==actual)
    # after exact peer authentication only its connected descriptor survives
    listener.close()
    listener=None
    retire_endpoint(sock,endpoint,endpoint_pin)
    os.close(endpoint_pin)
    endpoint_pin=None
    fd=peer.fileno()
    # permit only the connected fd, and keep child directories searchable under an owner-private umask
    args=[image['canonicalPath'],'--input-type=module','-e',driver,'--',str(fd),raw]
    child=subprocess.Popen(args,executable='/proc/%d/fd/%d'%(os.getpid(),sealed),stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,env={'PATH':'/usr/bin:/bin','LANG':'C.UTF-8'},pass_fds=(fd,),umask=0o077)
    peer.close()
    peer=None
    child_birth,parent=birth(child.pid)
    require(parent==os.getpid() and identity(os.stat('/proc/%d/exe'%child.pid))==identity(os.fstat(sealed)))
    host_launch,host_root=child_launch(child.pid,child_birth,os.getpid(),os.fstat(sealed))
    os.close(sealed)
    sealed=None
    # another process can see the receipt before its publisher's fsync returns
    publication_attempted=True
    publish('child.json',dict(child=child_birth,fd=fd,hostLaunch=host_launch,hostRoot=host_root,caller=caller))
    # no preflight deadline or EOF event owns the persistent supervisor after publication
    child.wait()
except Exception:
    pass
finally:
    if peer is not None:
        peer.close()
    if listener is not None:
        listener.close()
    if endpoint_pin is not None:
        os.close(endpoint_pin)
    # keep supervising even if publication failed after the record may have become visible
    if child is not None:
        if not publication_attempted and child.poll() is None:
            child.kill()
        child.wait()
    if sealed is not None:
        os.close(sealed)
    if root_fd is not None:
        try:
            if owned and (child is None or child.poll() is not None):
                publish('terminal.json',dict(child=child_birth,code=None if child is None else child.returncode))
        finally:
            os.close(root_fd)
`;

// keep amount and provenance of host command input fixed
function path(value: unknown): value is string {
  return typeof value === 'string' && value !== '/' && isAbsolute(value) && normalize(value) === value && !value.endsWith('/')
    && Buffer.byteLength(value) <= 4096 && !/[\x00-\x1f\x7f\\*?\[\]\p{Cs}]/u.test(value);
}

// quote all fixed host selectors without evaluating user strings
function quote(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }

// hash exact bytes or the fixed launcher argv preimage
function sha(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex'); }

// project private filesystem identity without trusting a pathname
function same(value: BigIntStats, identity: Pick<Directory, 'device' | 'inode'>): boolean {
  return String(value.dev) === identity.device && String(value.ino) === identity.inode;
}

// verify one owned, unaliased rendezvous across all asynchronous gaps
function named(directory: Directory): boolean {
  try {
    const value = lstatSync(directory.path, { bigint: true });
    return value.isDirectory() && same(value, directory) && value.uid === BigInt(directory.uid)
      && (value.mode & 0o7777n) === 0o700n && realpathSync(directory.path) === directory.path;
  } catch { return false; }
}

// require the retired public endpoint to stay absent without modifying a new occupant
function retiredBootstrapEndpoint(anchor: string): boolean {
  try {
    lstatSync(join(anchor, 'bootstrap.sock'));
    return false;
  } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
}

// bound all selectors that cross into Python or proc
function within(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

// exact record shape rejects appended authority-like fields
function fields(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length === keys.length
    && keys.every(key => Object.hasOwn(value, key));
}

// a receipt proposes only an exact process lifetime from the current host boot
function birth(value: unknown, bootId: string): value is CodexConductorBirth {
  return fields(value, ['pid', 'startTime', 'bootId']) && within(value.pid, 2, 0x7fff_ffff)
    && typeof value.startTime === 'string' && /^\d{1,20}$/u.test(value.startTime) && value.bootId === bootId;
}

// validate only exact lossless kernel identity fields, never infer them from paths
function coordinate(value: unknown): value is CodexConductorHostLaunchReceipt['hostRoot'] {
  return fields(value, ['device', 'inode']) && typeof value.device === 'string' && numberText.test(value.device)
    && typeof value.inode === 'string' && numberText.test(value.inode);
}

// require the receipt's physical host fields to agree with its original selected birth
function launchReceipt(value: unknown, expected: CodexConductorBootstrapExchangeIdentity, caller: CodexConductorHostSelf): CodexConductorHostLaunchReceipt {
  const bootId = caller.bootId;
  if (!fields(value, ['child', 'fd', 'nonce', 'hostLaunch', 'hostRoot', 'caller']) || value.nonce !== expected.nonce
      || !isDeepStrictEqual(value.caller, caller)
      || !birth(value.child, bootId) || !within(value.fd, 3, 0x7fff_ffff) || !coordinate(value.hostRoot)
      || !fields(value.hostLaunch, ['hostPid', 'namespacePid', 'startTime', 'bootId', 'namespaces', 'executable'])) throw new Error(unavailable);
  const { child, fd, nonce, hostRoot, hostLaunch } = value;
  const { hostPid, namespacePid, startTime, executable, namespaces } = hostLaunch;
  // a typed receipt remains diagnostic until the actual proc and socket proofs match
  if (hostPid !== child.pid || startTime !== child.startTime || hostLaunch.bootId !== child.bootId
      || !within(namespacePid, 1, 0x7fff_ffff) || !coordinate(executable) || !fields(namespaces, namespaceNames)
      || !namespaceNames.every(name => typeof namespaces[name] === 'string' && new RegExp(`^${name}:\\[[1-9]\\d{0,19}\\]$`, 'u').test(namespaces[name]))) {
    throw new Error(unavailable);
  }
  return Object.freeze({ child: Object.freeze(child), fd, nonce, caller, hostRoot: Object.freeze(hostRoot),
    hostLaunch: Object.freeze({ hostPid, namespacePid, startTime, bootId, executable: Object.freeze(executable),
      namespaces: Object.freeze(namespaces) as CodexConductorHostSelf['namespaces'] }) });
}

// read only the still-named bounded private receipt under the pinned directory
function receipt(anchor: string, name: 'ready.json' | 'child.json' | 'terminal.json' | 'launch.json', uid: number, durable = false): unknown {
  const file = join(anchor, name);
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = fstatSync(fd, { bigint: true });
    // an in-progress exclusive file is not proof and cannot bypass file ownership checks
    if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(uid) || (before.mode & 0o7777n) !== 0o600n
        || before.size > BigInt(receiptLimit)) throw new Error(unavailable);
    if (before.size === 0n) return undefined;
    const bytes = Buffer.allocUnsafe(receiptLimit + 1);
    const size = readSync(fd, bytes, 0, bytes.length, 0);
    // one-shot metadata requires proof that the exact terminal publication crossed fsync
    if (durable) fsyncSync(fd);
    const after = lstatSync(file, { bigint: true });
    if (size !== Number(before.size) || before.dev !== after.dev || before.ino !== after.ino
        || before.size !== after.size || before.ctimeNs !== after.ctimeNs) throw new Error(unavailable);
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)));
  } catch (error) {
    // only proven absence of an unpublished receipt is retryable
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(unavailable);
  } finally { if (fd !== undefined) closeSync(fd); }
}

// ensure only the fixed canonical public descriptor can enter a launch
function publicDescriptor(input: Buffer): Buffer {
  if (!Buffer.isBuffer(input) || input.length < 2 || input.length > descriptorLimit) throw new Error(unavailable);
  const encoded = Buffer.from(input);
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(encoded);
  const document: unknown = JSON.parse(text);
  if (typeof document !== 'object' || document === null || Array.isArray(document)
      || !['rac-codex-conductor-host-bootstrap/v1', codexConductorHostMetadataSchema].includes((document as { schema?: string }).schema ?? '')
      || JSON.stringify(document) !== text) throw new Error(unavailable);
  return encoded;
}

// use this only after callerView has verified the actual host procfs mount and boot
function childStillLive(hostProc: string, child: CodexConductorBirth, parentPid?: number): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(join(hostProc, String(child.pid), 'stat'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const bytes = Buffer.allocUnsafe(4097);
    const length = readSync(fd, bytes, 0, bytes.length, 0);
    const stat = bytes.subarray(0, length).toString('utf8');
    const end = stat.lastIndexOf(')');
    const fields = stat.slice(end + 2).split(' ');
    return length > 0 && length < bytes.length && end > 0 && stat.slice(0, stat.indexOf(' ')) === String(child.pid)
      && /^[RSDTWtKPI]$/u.test(fields[0] ?? '') && fields[19] === child.startTime
      && (parentPid === undefined || fields[1] === String(parentPid));
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
}

// independently recheck the parent-observed child against the RAC's actual host proc view
function launchStillLive(hostProc: string, receipt: CodexConductorHostLaunchReceipt): boolean {
  let fd: number | undefined;
  try {
    const { child, hostLaunch, hostRoot } = receipt;
    const task = join(hostProc, String(child.pid));
    if (!childStillLive(hostProc, child)) return false;
    fd = openSync(join(task, 'status'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const bytes = Buffer.allocUnsafe(16385);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    const ids = /^NSpid:[\t ]+([\d\t ]+)$/mu.exec(bytes.subarray(0, count).toString())?.[1]?.trim().split(/\s+/u);
    const exe = statSync(join(task, 'exe'), { bigint: true });
    const root = statSync(join(task, 'root'), { bigint: true });
    // the sealed executable and actual mount root must match the supervisor's independent snapshot
    return count > 0 && count < bytes.length && ids?.[0] === String(hostLaunch.hostPid) && ids.at(-1) === String(hostLaunch.namespacePid)
      && exe.isFile() && exe.nlink === 0n && same(exe, hostLaunch.executable) && root.isDirectory() && same(root, hostRoot)
      && namespaceNames.every(name => readlinkSync(join(task, 'ns', name)) === hostLaunch.namespaces[name])
      && childStillLive(hostProc, child);
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
}

// consume exactly the preload acknowledgment without borrowing future protocol bytes
function preload(socket: Socket, payload: Buffer, expected: Buffer, check: () => void, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    let wrote = false;
    let read = false;
    // release all preload I/O observers before the existing bootstrap channel owns the socket
    const cleanup = () => {
      socket.off('readable', receive);
      socket.off('end', failed);
      socket.off('close', failed);
      socket.off('error', failed);
      signal.removeEventListener('abort', failed);
    };
    const failed = () => { cleanup(); socket.destroy(); reject(new Error(unavailable)); };
    const settled = () => {
      if (!wrote || !read) return;
      // a successful byte exchange still requires current host and caller proof
      try { check(); cleanup(); resolve(); }
      catch { failed(); }
    };
    const receive = () => {
      try {
        // the receiver may already have written READY; never consume that later frame here
        if (read || socket.readableLength < expected.length) return;
        const value: unknown = socket.read(expected.length);
        if (!Buffer.isBuffer(value) || value.length !== expected.length || !value.equals(expected)) throw new Error(unavailable);
        read = true;
        settled();
      } catch { failed(); }
    };
    socket.on('readable', receive);
    socket.once('end', failed);
    socket.once('close', failed);
    socket.once('error', failed);
    signal.addEventListener('abort', failed, { once: true });
    try {
      check();
      socket.write(payload, error => {
        if (error != null) { failed(); return; }
        wrote = true;
        settled();
      });
      receive();
    } catch { failed(); }
  });
}

/** launch and deliver custody to one actual sealed physical owner; never infer effective role admission */
export async function launchCodexConductorHost(options: CodexConductorHostLaunchOptions): Promise<CodexConductorHostLaunch | undefined> {
  return await deliverCodexConductorHost(options);
}

// the metadata caller may observe a refusal before the only host dispatch boundary
async function deliverCodexConductorHost(options: CodexConductorHostLaunchOptions, refusedBeforeDispatch?: () => void): Promise<CodexConductorHostLaunch | undefined> {
  const { controllerKey: suppliedController, answerKey: suppliedAnswer } = options;
  let controllerKey: Buffer | undefined;
  let answerKey: Buffer | undefined;
  let metadataKey: Buffer | undefined;
  let socket: Socket | undefined;
  let local: number | undefined;
  let submitted = false;
  const scope = new AbortController();
  const signal = AbortSignal.any([scope.signal, AbortSignal.timeout(startupMs), ...(options.signal === undefined ? [] : [options.signal])]);
  try {
    const descriptor = publicDescriptor(options.descriptor);
    const document = JSON.parse(descriptor.toString('utf8')) as { schema: string };
    const metadata = document.schema === codexConductorHostMetadataSchema ? bindCodexConductorHostMetadataDescriptor(document) : undefined;
    const environment = options.environment ?? process.env;
    const tmuxDirectory = environment.RAC_HOST_TMUX_DIR;
    const tmux = environment.RAC_TMUX_BIN ?? '/usr/bin/tmux';
    const node = environment.RAC_HOST_NODE_BIN?.trim();
    const hostProc = options.hostProc;
    const directory = Object.freeze({ path: options.directory.path, device: options.directory.device,
      inode: options.directory.inode, uid: options.directory.uid });
    // metadata may reuse the sealed rendezvous only at its independently bound private inode
    if (metadata !== undefined && !isDeepStrictEqual(metadata.descriptor.bootstrap, directory)) throw new Error(unavailable);
    const image = Object.freeze({ canonicalPath: options.image.canonicalPath, device: options.image.device, inode: options.image.inode,
      nodeSha256: options.image.nodeSha256, nodeVersion: options.image.nodeVersion, fingerprint: options.image.fingerprint });
    // take independent fixed ownership before an external wait may change the supplied views
    if (!Buffer.isBuffer(suppliedController) || !Buffer.isBuffer(suppliedAnswer) || suppliedController.length !== keyBytes || suppliedAnswer.length !== keyBytes
        || timingSafeEqual(suppliedController, suppliedAnswer) || suppliedController.buffer === suppliedAnswer.buffer
          && Math.abs(suppliedController.byteOffset - suppliedAnswer.byteOffset) < keyBytes) throw new Error(unavailable);
    controllerKey = Buffer.from(suppliedController);
    answerKey = Buffer.from(suppliedAnswer);
    suppliedController.fill(0);
    suppliedAnswer.fill(0);
    // reject invalid source and launch coordinates before any host operation
    if (!path(tmuxDirectory) || !path(tmux) || !path(hostProc) || !path(node) || !path(directory.path) || !path(image.canonicalPath)
        || directory.uid !== process.getuid?.() || !numberText.test(directory.device) || !numberText.test(directory.inode)
        || !numberText.test(image.device) || !numberText.test(image.inode) || !digest.test(image.nodeSha256)
        || !/^\d{1,9}\.\d{1,9}\.\d{1,9}$/u.test(image.nodeVersion)
        || sha(JSON.stringify([image.canonicalPath, image.nodeSha256, image.nodeVersion])) !== image.fingerprint
        || signal.aborted || options.current() !== true || !named(directory)) throw new Error(unavailable);
    const caller = snapshotCodexConductorHostSelf(hostProc);
    const callerBirth = { pid: caller.hostPid, startTime: caller.startTime, bootId: caller.bootId };
    const expected: CodexConductorBootstrapExchangeIdentity = Object.freeze({ nonce: randomUUID(), descriptorSha256: sha(descriptor) });
    metadataKey = metadata === undefined ? undefined : Buffer.from(controllerKey);
    if (metadata !== undefined && metadata.descriptorSha256 !== expected.descriptorSha256) throw new Error(unavailable);
    const endpoint = join(directory.path, 'bootstrap.sock');
    // both the actual sun_path and the standalone tmux command are bounded
    if (Buffer.byteLength(endpoint) > 100) throw new Error(unavailable);
    local = openSync(directory.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    if (!same(fstatSync(local, { bigint: true }), directory)) throw new Error(unavailable);
    const anchor = `/proc/self/fd/${local}`;
    const list = opendirSync(anchor, { bufferSize: 1 });
    try { if (list.readSync() !== null) throw new Error(unavailable); }
    finally { list.closeSync(); }
    const check = () => {
      // proof cannot follow a replaced source, allocation, runtime configuration or caller
      if (signal.aborted || options.current() !== true || !named(directory) || environment.RAC_HOST_TMUX_DIR !== tmuxDirectory
          || (environment.RAC_TMUX_BIN ?? '/usr/bin/tmux') !== tmux || environment.RAC_HOST_NODE_BIN?.trim() !== node
          || !isDeepStrictEqual(caller, snapshotCodexConductorHostSelf(hostProc))) throw new Error(unavailable);
    };
    const until = async <T>(read: () => T | undefined): Promise<T> => {
      for (;;) {
        check();
        // any actual terminal record makes startup unavailable rather than reusable
        if (receipt(anchor, 'terminal.json', directory.uid) !== undefined) throw new Error(unavailable);
        const value = read();
        if (value !== undefined) return value;
        await delay(20, undefined, { signal });
      }
    };
    const capture = new CodexConductorHostCapture({ environment,
      // the sealed host probe independently compares bytes to this already admitted image
      verifyNode: async selected => { if (selected !== node) throw new Error(unavailable); return image; } });
    const { manifest, manifestSha256 } = captureCodexConductorModuleClosure();
    const loader = Buffer.from(codexConductorModuleClosureLoader);
    const graph = Buffer.from(manifest);
    if (loader.length < 1 || loader.length > loaderLimit || graph.length < 1 || graph.length > manifestLimit) throw new Error(unavailable);
    const publicContext = JSON.stringify({ directory, caller: callerBirth, expected, nodeFingerprint: image.fingerprint,
      loaderSha256: sha(loader), manifestSha256 });
    // detach only this fixed host supervisor from the tmux client lifetime
    const compression = deflateSync(supervisor).toString('base64');
    const wrapper = `import zlib,base64;exec(zlib.decompress(base64.b64decode("${compression}")))`;
    const shell = ['/usr/bin/env -i PATH=/usr/bin:/bin LANG=C.UTF-8 /usr/bin/setsid --fork /usr/bin/python3 -I -S -B -c',
      quote(wrapper), quote(JSON.stringify({ directory, image, caller })), quote(starter), quote(publicContext)].join(' ') + ' </dev/null >/dev/null 2>&1';
    if (Buffer.byteLength(shell) > shellLimit) throw new Error(unavailable);
    const args = ['-S', join(tmuxDirectory, 'default'), 'run-shell', '-b', tmuxFormatLiteral(shell)];
    check();
    // any invocation of the host launcher is uncertain until independently observed
    submitted = true;
    const launched = await run(tmux, args, undefined, 5000);
    check();
    if (launched.code !== 0 || launched.timedOut || launched.stdoutTruncated || launched.stderr !== '') throw new Error(unavailable);
    await until(() => {
      const value = receipt(anchor, 'ready.json', directory.uid);
      if (value === undefined) return undefined;
      const actual = lstatSync(endpoint, { bigint: true });
      if (!fields(value, ['device', 'inode', 'nonce']) || value.nonce !== expected.nonce || !actual.isSocket()
          || actual.uid !== BigInt(directory.uid) || (actual.mode & 0o7777n) !== 0o600n
          || String(actual.dev) !== value.device || String(actual.ino) !== value.inode) throw new Error(unavailable);
      return true;
    });
    socket = connect({ path: endpoint, allowHalfOpen: true });
    // preserve connection failure as an exact inability to use this owned fd
    let socketError = false;
    socket.on('error', () => { socketError = true; });
    const child = await until(() => {
      if (socketError || socket!.destroyed) throw new Error(unavailable);
      if (socket!.connecting) return undefined;
      const value = receipt(anchor, 'child.json', directory.uid);
      if (value === undefined) return undefined;
      const launched = launchReceipt(value, expected, caller);
      if (!retiredBootstrapEndpoint(anchor) || !launchStillLive(hostProc, launched)) throw new Error(unavailable);
      return launched;
    });
    let metadataSupervisor: CodexConductorBirth | undefined;
    // remember the live supervisor of this actual child before either process can retire
    if (metadata !== undefined) {
      const row = receipt(anchor, 'launch.json', directory.uid, true);
      if (!fields(row, ['supervisor', 'descriptorSha256', 'nonce']) || row.descriptorSha256 !== expected.descriptorSha256
          || row.nonce !== expected.nonce || !birth(row.supervisor, caller.bootId) || !childStillLive(hostProc, row.supervisor)
          || !childStillLive(hostProc, child.child, row.supervisor.pid)) throw new Error(unavailable);
      metadataSupervisor = Object.freeze({ ...row.supervisor });
    }
    const argv = [image.canonicalPath, '--input-type=module', '-e', starter, '--', String(child.fd), publicContext];
    const witness = await capture.bootstrapPeer(socket, { birth: child.child, uid: directory.uid,
      cmdlineSha256: sha(argv.join('\0') + '\0') }, hostProc, signal);
    check();
    const peer = acceptCodexConductorHostedControlPeer(socket, witness);
    if (peer === undefined) throw new Error(unavailable);
    const sourceCurrent = () => {
      check();
      if (socketError || !retiredBootstrapEndpoint(anchor) || !launchStillLive(hostProc, child)
          || receipt(anchor, 'terminal.json', directory.uid) !== undefined) throw new Error(unavailable);
    };
    const stillAdmitted = () => {
      sourceCurrent();
      // preload requires the socket still open but source checks also run after protocol eof
      if (!peer.current()) throw new Error(unavailable);
    };
    const sizes = Buffer.alloc(8);
    sizes.writeUInt32BE(loader.length);
    sizes.writeUInt32BE(graph.length, 4);
    await preload(socket, Buffer.concat([sizes, loader, graph]),
      Buffer.from(`RAC-CODEX-CONDUCTOR-PRELOAD/1 ${expected.nonce} ${manifestSha256}\n`), stillAdmitted, signal);
    stillAdmitted();
    const delivery = await sendCodexConductorBootstrap({
      socket, peer, expected, controllerKey, answerKey, descriptor, signal,
      // owning source withdrawal wins immediately before any protected key bytes are queued
      current: () => { try { sourceCurrent(); return true; } catch { return false; } },
      validateDescriptor: value => Buffer.from(JSON.stringify(value)).equals(descriptor),
    });
    check();
    // delivery and a still-observed physical owner are not startup or role admission
    if (delivery === undefined || receipt(anchor, 'terminal.json', directory.uid) !== undefined || !launchStillLive(hostProc, child)) {
      throw new Error(unavailable);
    }
    // a one-shot reader may begin only after the same attested physical delivery check as a persistent owner
    if (metadata !== undefined && metadataKey !== undefined) publishCodexConductorHostMetadataDelivery({
      binding: metadata, key: metadataKey, nonce: delivery.nonce, owner: child.child,
    });
    return Object.freeze({ delivery, owner: child.child, hostLaunch: child.hostLaunch, hostRoot: child.hostRoot,
      ...(metadata === undefined ? {} : { moduleClosureSha256: manifestSha256, metadataSupervisor }) });
  } catch { return undefined; }
  finally {
    scope.abort();
    socket?.destroy();
    // caller-owned key custody is consumed even when no bytes left the process
    if (Buffer.isBuffer(suppliedController)) suppliedController.fill(0);
    if (Buffer.isBuffer(suppliedAnswer)) suppliedAnswer.fill(0);
    controllerKey?.fill(0);
    answerKey?.fill(0);
    metadataKey?.fill(0);
    if (local !== undefined) closeSync(local);
    // never reinterpret an error or timeout after host dispatch as a positive no-dispatch
    if (!submitted) refusedBeforeDispatch?.();
  }
}

export type CodexConductorTargetMetadataOptions = Omit<CodexConductorHostLaunchOptions, 'directory' | 'descriptor' | 'controllerKey' | 'answerKey'>
  & Readonly<{ binding: CodexConductorHostMetadataBinding; noDispatch?(observation: CodexConductorMetadataNoDispatch): void;
    retiredFailure?(observation: CodexConductorMetadataRetiredFailure): void }>;
export type CodexConductorMetadataNoDispatch = Readonly<{ descriptorSha256: string;
  allocation: CodexConductorHostMetadataBinding['descriptor']['allocation'];
  bootstrap: CodexConductorHostMetadataBinding['descriptor']['bootstrap'] }>;
const noMetadataDispatches = new WeakSet<CodexConductorMetadataNoDispatch>();
export type CodexConductorTargetMetadataObservation = Readonly<{ launch: CodexConductorHostLaunch;
  receipt: CodexConductorHostMetadataReceipt; image: CodexConductorTargetMetadataOptions['image'] }>;
export type CodexConductorMetadataRetiredFailure = Readonly<{ launch: CodexConductorHostLaunch; receipt: CodexConductorHostMetadataFailure }>;
const metadataObservations = new WeakSet<object>();
const metadataRetiredFailures = new WeakSet<object>();

// a supplied json document cannot replace an actual sealed launch and exact retirement
export function isCodexConductorTargetMetadataObservation(value: unknown): value is CodexConductorTargetMetadataObservation {
  return typeof value === 'object' && value !== null && metadataObservations.has(value);
}

// only this launcher's locally observed pre-dispatch refusal may free a reservation
export function isCodexConductorMetadataNoDispatch(value: unknown): value is CodexConductorMetadataNoDispatch {
  return typeof value === 'object' && value !== null && noMetadataDispatches.has(value as CodexConductorMetadataNoDispatch);
}

// distinguish an independently retired failed run from a usable metadata observation
export function isCodexConductorMetadataRetiredFailure(value: unknown): value is CodexConductorMetadataRetiredFailure {
  return typeof value === 'object' && value !== null && metadataRetiredFailures.has(value);
}

// prove absence of the exact old birth rather than treating an access error as physical retirement
function retiredBirth(hostProc: string, value: CodexConductorBirth): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(join(hostProc, String(value.pid), 'stat'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const bytes = Buffer.allocUnsafe(4097);
    const length = readSync(fd, bytes, 0, bytes.length, 0);
    const stat = bytes.subarray(0, length).toString('utf8');
    const end = stat.lastIndexOf(')');
    const startTime = stat.slice(end + 2).split(' ')[19];
    return length > 0 && length < bytes.length && end > 0 && stat.startsWith(`${value.pid} (`)
      && startTime !== undefined && numberText.test(startTime) && value.startTime !== startTime;
  } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** observe the exact one-shot sealed metadata task without exposing a native writer or elevating its result */
export async function observeCodexConductorTargetMetadata(options: CodexConductorTargetMetadataOptions):
  Promise<CodexConductorTargetMetadataObservation | undefined> {
  const key = randomBytes(keyBytes);
  let directoryFd: number | undefined;
  try {
    const binding = bindCodexConductorHostMetadataDescriptor(options.binding.descriptor);
    const directory = binding.descriptor.bootstrap;
    if (binding.descriptorSha256 !== options.binding.descriptorSha256) return undefined;
    const image = Object.freeze({ ...options.image });
    let beforeDispatch = false;
    const launch = await deliverCodexConductorHost({ ...options, image, directory, descriptor: Buffer.from(JSON.stringify(binding.descriptor)),
      controllerKey: Buffer.from(key), answerKey: randomBytes(keyBytes) }, () => { beforeDispatch = true; });
    // mint only local evidence for this exact attempted metadata allocation and named bootstrap
    if (launch === undefined && beforeDispatch && options.noDispatch !== undefined && options.current() === true) {
      const witness = Object.freeze({ descriptorSha256: binding.descriptorSha256, allocation: Object.freeze({ ...binding.descriptor.allocation }),
        bootstrap: Object.freeze({ ...directory }) });
      noMetadataDispatches.add(witness);
      options.noDispatch(witness);
    }
    if (launch?.metadataSupervisor === undefined || options.current() !== true) return undefined;
    directoryFd = openSync(directory.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const anchor = `/proc/self/fd/${directoryFd}`;
    // fixed no-account native fixtures have a separate bound from the thirty second key handshake
    const signal = AbortSignal.any([AbortSignal.timeout(435_000), ...(options.signal === undefined ? [] : [options.signal])]);
    // a lost or incomplete terminal observation leaves the original allocation held
    while (!signal.aborted && options.current() === true && named(directory)
        && same(fstatSync(directoryFd, { bigint: true }), directory)
        && snapshotCodexConductorHostSelf(options.hostProc).bootId === launch.owner.bootId) {
      const terminal = receipt(anchor, 'terminal.json', directory.uid, true);
      if (terminal !== undefined) {
        fsyncSync(directoryFd);
        // the supervisor publishes terminal only after reaping the exact child of this bootstrap nonce
        if (!fields(terminal, ['child', 'code', 'nonce']) || terminal.nonce !== launch.delivery.nonce
            || !isDeepStrictEqual(terminal.child, launch.owner) || terminal.code !== 0 && terminal.code !== 1
            || !retiredBootstrapEndpoint(anchor) || !retiredBirth(options.hostProc, launch.owner)) return undefined;
        // a visible terminal row can precede exact supervisor exit
        if (!retiredBirth(options.hostProc, launch.metadataSupervisor)) {
          await delay(25, undefined, { signal });
          continue;
        }
        const identity = { binding, key, nonce: launch.delivery.nonce, owner: launch.owner };
        // a failed child only discharges the exact reservation after independent native and monitor reaping
        if (terminal.code === 1) {
          const result = readCodexConductorHostMetadataFailure(identity);
          if (result !== undefined && result.moduleClosureSha256 === launch.moduleClosureSha256
              && result.native.pid !== launch.metadataSupervisor.pid && result.monitor.pid !== launch.metadataSupervisor.pid
              && retiredBirth(options.hostProc, result.native) && retiredBirth(options.hostProc, result.monitor)
              && named(directory) && options.current() === true && !signal.aborted) {
            const observation = Object.freeze({ launch, receipt: result });
            metadataRetiredFailures.add(observation);
            options.retiredFailure?.(observation);
          }
          return undefined;
        }
        const result = readCodexConductorHostMetadataReceipt(identity);
        if (result === undefined || result.sources.moduleClosureSha256 !== launch.moduleClosureSha256
            || result.native.bootId !== launch.owner.bootId || result.monitor.bootId !== launch.owner.bootId
            || !retiredBirth(options.hostProc, result.native) || !retiredBirth(options.hostProc, result.monitor)
            || !named(directory) || options.current() !== true || signal.aborted) return undefined;
        const observation = Object.freeze({ launch, receipt: result, image });
        metadataObservations.add(observation);
        return observation;
      }
      await delay(25, undefined, { signal });
    }
    return undefined;
  } catch { return undefined; }
  finally {
    key.fill(0);
    if (directoryFd !== undefined) closeSync(directoryFd);
  }
}
