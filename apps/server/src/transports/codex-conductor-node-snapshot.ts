import { createHash, randomBytes } from 'node:crypto';
import { constants, lstatSync, readFileSync, realpathSync, unlinkSync, type BigIntStats } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { run, tmuxFormatLiteral } from '../tmux/command.js';
import type { CodexConductorVerifiedHostNode } from './codex-conductor-host-capture.js';
import { verifyCodexConductorHostNode } from './codex-conductor-host-node.js';

export type CodexConductorNodeSnapshotDirectory = Readonly<{ path: string; device: string; inode: string }>;
export type CodexConductorNodeSnapshotAllocation = Readonly<{
  kind: 'temporary';
  checkout: CodexConductorNodeSnapshotDirectory;
  staging: CodexConductorNodeSnapshotDirectory;
  cache: CodexConductorNodeSnapshotDirectory;
  writeRoots: readonly string[];
}>;
type SnapshotOptions = Readonly<{
  /** actual same-host checkout, existing private directories and complete observed role write roots */
  allocation: CodexConductorNodeSnapshotAllocation;
  /** explicit independent authorization; no directory, environment flag or receipt grants it */
  admitAllocation(allocation: CodexConductorNodeSnapshotAllocation): boolean;
  environment?: NodeJS.ProcessEnv;
  command?: typeof run;
}>;
export type CodexConductorNodeSnapshot = Readonly<{
  path: string;
  device: string;
  inode: string;
  proof: CodexConductorVerifiedHostNode;
  retire(): Promise<void>;
}>;

const maximumImage = 128 * 1024 * 1024;
const unique = /^source-[a-f0-9]{24}$/u;
const uint = /^(?:0|[1-9]\d{0,19})$/u;
const hex = /^[a-f0-9]{64}$/u;
const bootId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const configNode = /^(?:[1-9]\d*)\.\d+\.\d+$/u;
const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]);
const unavailable = 'Conductor temporary host node snapshot unavailable';

// perform only sealed-source publication or exact owned snapshot retirement on the selected host
const job = String.raw`
import hashlib,json,os,re,signal,stat,sys
from contextlib import ExitStack

def require(condition):
    if not condition:
        raise ValueError()

def identity(entry):
    return (str(entry.st_dev),str(entry.st_ino))

def seal(entry):
    return (*identity(entry),entry.st_mode,entry.st_nlink,entry.st_uid,entry.st_size,entry.st_mtime_ns,entry.st_ctime_ns)

def beneath(path,root):
    return path==root or path.startswith(root+"/")

def named(path):
    require(os.path.realpath(path,strict=True)==path)
    return os.stat(path,follow_symlinks=False)

def timeout(*_):
    raise TimeoutError()

# the tmux client timeout does not terminate a separately running host job
signal.signal(signal.SIGALRM,timeout)
signal.alarm(6)
os.chdir("/")
directory=os.O_DIRECTORY|os.O_RDONLY|os.O_CLOEXEC|os.O_NOFOLLOW
reader=os.O_RDONLY|os.O_CLOEXEC|os.O_NOFOLLOW|os.O_NONBLOCK
header=bytes((127,69,76,70,2,1))
mode,raw=sys.argv[1:]
value=json.loads(raw)
allocation=value["allocation"]
cache=allocation["cache"]
sha=value["sha"]
require(re.fullmatch(r"[a-f0-9]{64}",sha))
owner=os.getuid()

# use pinned directories and remove only a positively identified owned entry
def pin(item,owned,private=False):
    path=item["path"]
    fd=os.open(path,directory)
    owned.callback(os.close,fd)
    entry=os.fstat(fd)
    require(identity(entry)==(item["device"],item["inode"]) and identity(named(path))==identity(entry))
    if private:
        require(entry.st_uid==owner and stat.S_IMODE(entry.st_mode)==0o700)
    return fd

def cache_boundary(fd):
    require(identity(os.fstat(fd))==(cache["device"],cache["inode"]))
    require(stat.S_IMODE(os.fstat(fd).st_mode)==0o700 and os.fstat(fd).st_uid==owner)
    roles=set()
    for root in allocation["writeRoots"]:
        entry=named(root)
        require(stat.S_ISDIR(entry.st_mode) and not beneath(cache["path"],root) and not beneath(root,cache["path"]))
        roles.add(identity(entry))
    parent=cache["path"]
    system_owner=os.stat("/").st_uid
    while True:
        entry=named(parent)
        system=parent in ("/","/home","/usr") or parent.startswith("/usr/")
        require(stat.S_ISDIR(entry.st_mode) and not entry.st_mode&0o022 and identity(entry) not in roles
                and (entry.st_uid in (0,owner) or system and entry.st_uid==system_owner))
        if parent==cache["path"]:
            require(identity(entry)==identity(os.fstat(fd)))
        if parent=="/":
            break
        parent=os.path.dirname(parent)

def remove(fd,name,expected):
    # never follow or remove a foreign replacement
    entry=os.stat(name,dir_fd=fd,follow_symlinks=False)
    require(identity(entry)==expected and stat.S_ISREG(entry.st_mode) and entry.st_uid==owner)
    os.unlink(name,dir_fd=fd)

def copy_image(source,entry,destination=None):
    digest=hashlib.sha256()
    count=0
    require(stat.S_ISREG(entry.st_mode) and 6<=entry.st_size<=134217728 and os.pread(source,6,0)==header)
    # hash the same immutable bytes that are written with the exact source length
    while count<=entry.st_size:
        chunk=os.read(source,min(1048576,entry.st_size-count+1))
        if not chunk:
            break
        count+=len(chunk)
        require(count<=entry.st_size)
        digest.update(chunk)
        if destination is not None:
            pending=memoryview(chunk)
            while pending:
                written=os.write(destination,pending)
                require(written>0)
                pending=pending[written:]
    require(count==entry.st_size and digest.hexdigest()==sha and seal(entry)==seal(os.fstat(source)))

# confirm the exact named read-only image in the originally admitted cache
def verify_entry(cache_fd,expected):
    result=os.open(sha,reader,dir_fd=cache_fd)
    try:
        entry=os.fstat(result)
        require(identity(entry)==expected and entry.st_nlink==1 and stat.S_IMODE(entry.st_mode)==0o500 and entry.st_uid==owner)
        copy_image(result,entry)
        require(seal(os.stat(sha,dir_fd=cache_fd,follow_symlinks=False))==seal(entry))
        cache_boundary(cache_fd)
    finally:
        os.close(result)

def publish(cache_fd,owned):
    source=value["source"]
    name=source["name"]
    require(re.fullmatch(r"source-[a-f0-9]{24}",name))
    checkout_fd=pin(allocation["checkout"],owned)
    stage_fd=pin(allocation["staging"],owned,private=True)
    fd=os.open(name,reader,dir_fd=stage_fd)
    owned.callback(os.close,fd)
    before=os.fstat(fd)
    require(identity(before)==(source["device"],source["inode"]) and before.st_size==source["size"] and
            stat.S_IMODE(before.st_mode)==0o400 and before.st_nlink==1 and before.st_uid==owner)
    # only the final hash-named entry is published and nothing is adopted
    temp=name
    writer=os.open(temp,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_CLOEXEC|os.O_NOFOLLOW,0o500,dir_fd=cache_fd)
    created=identity(os.fstat(writer))
    linked=False
    try:
        try:
            copy_image(fd,before,writer)
            require(seal(os.stat(name,dir_fd=stage_fd,follow_symlinks=False))==seal(before))
            require(identity(named(allocation["staging"]["path"]))==identity(os.fstat(stage_fd)) and
                    identity(named(allocation["checkout"]["path"]))==identity(os.fstat(checkout_fd)))
            os.fchmod(writer,0o500)
        finally:
            os.close(writer)
        # bind the closed verified copy atomically without replacing an existing name
        require(identity(os.stat(temp,dir_fd=cache_fd,follow_symlinks=False))==created)
        os.link(temp,sha,src_dir_fd=cache_fd,dst_dir_fd=cache_fd,follow_symlinks=False)
        linked=True
        remove(cache_fd,temp,created)
        temp=None
        verify_entry(cache_fd,created)
        return dict(path=cache["path"]+"/"+sha,device=created[0],inode=created[1],nodeSha256=sha)
    except BaseException:
        # a foreign published path or temporary name is never cleaned up by guessing
        if linked:
            remove(cache_fd,sha,created)
        if temp is not None:
            remove(cache_fd,temp,created)
        raise

try:
    with ExitStack() as owned:
        # shared paths are pinned only within the same observed kernel boot
        with open("/proc/sys/kernel/random/boot_id",encoding="ascii") as boot:
            require(boot.read(80).strip()==value["bootId"])
        cache_fd=pin(cache,owned,private=True)
        cache_boundary(cache_fd)
        if mode=="publish":
            response=publish(cache_fd,owned)
        elif mode=="verify":
            item=value["entry"]
            verify_entry(cache_fd,(item["device"],item["inode"]))
            response={"verified":True}
        elif mode=="retire":
            item=value["entry"]
            remove(cache_fd,sha,(item["device"],item["inode"]))
            response={"retired":True}
        else:
            raise ValueError()
    sys.stdout.write(json.dumps(response,separators=(",",":")))
except Exception:
    # never print source or proc data, or guess ownership on a failed publication
    sys.exit(1)
`;

// compare canonical components rather than ambiguous prefixes or shell words
function canonical(value: unknown): value is string {
  return typeof value === 'string' && value !== '/' && isAbsolute(value) && normalize(value) === value && !value.endsWith('/')
    && Buffer.byteLength(value) <= 4096 && !/[\x00-\x1f\x7f\\*?\[\]\p{Cs}]/u.test(value);
}

// permit only the explicit observed identity fields in a trusted allocation
function location(value: CodexConductorNodeSnapshotDirectory): CodexConductorNodeSnapshotDirectory {
  const { path, device, inode } = value;
  if (!canonical(path) || typeof device !== 'string' || typeof inode !== 'string' || !uint.test(device) || !uint.test(inode) || inode === '0') throw new Error(unavailable);
  return Object.freeze({ path, device, inode });
}

// lock the selected plan before opening or allocating any data
function coordinates(input: CodexConductorNodeSnapshotAllocation): CodexConductorNodeSnapshotAllocation {
  const { checkout, staging, cache } = input;
  const roots = [...input.writeRoots];
  if (input.kind !== 'temporary' || roots.length < 1 || roots.length > 256 || new Set(roots).size !== roots.length || roots.some(root => !canonical(root))) throw new Error(unavailable);
  const result = Object.freeze({ kind: 'temporary' as const, checkout: location(checkout), staging: location(staging), cache: location(cache), writeRoots: Object.freeze(roots) });
  // the role-owned shared data lane is ignored by the selected checkout
  if (dirname(result.staging.path) !== join(result.checkout.path, '.data')
      || result.cache.path === result.checkout.path || result.cache.path.startsWith(`${result.checkout.path}/`)) throw new Error(unavailable);
  return result;
}

// preserve the seal's exact attributes across reads and path comparison
function stamp(value: BigIntStats): string {
  return [value.dev, value.ino, value.mode, value.nlink, value.uid, value.size, value.mtimeNs, value.ctimeNs].join(':');
}

// identify a pinned exact inode without following pathname aliases
function same(value: BigIntStats, expected: Pick<CodexConductorNodeSnapshotDirectory, 'device' | 'inode'>): boolean {
  return String(value.dev) === expected.device && String(value.ino) === expected.inode;
}

// bind the local shared directory to the trusted same-host receipt
async function directory(receipt: CodexConductorNodeSnapshotDirectory, privateMode: boolean): Promise<FileHandle> {
  const handle = await open(receipt.path, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const entry = await handle.stat({ bigint: true });
    if (realpathSync(receipt.path) !== receipt.path || !same(entry, receipt) || !same(lstatSync(receipt.path, { bigint: true }), receipt)
        || !entry.isDirectory() || privateMode && ((entry.mode & 0o7777n) !== 0o700n || entry.uid !== BigInt(process.getuid?.() ?? -1))) throw new Error(unavailable);
    return handle;
  } catch {
    await handle.close();
    throw new Error(unavailable);
  }
}

// quote only the fixed host job and validated structured arguments
function quote(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }

type Entry = Readonly<{ path: string; device: string; inode: string; nodeSha256: string }>;

// stage the current process executable and provision only an explicitly admitted temporary copy
export async function provisionCodexConductorNodeSnapshot(options: SnapshotOptions): Promise<CodexConductorNodeSnapshot> {
  const allocation = coordinates(options.allocation);
  const { admitAllocation, command = run, environment = process.env } = options;
  const tmux = environment.RAC_TMUX_BIN ?? '/usr/bin/tmux';
  const tmuxDirectory = environment.RAC_HOST_TMUX_DIR;
  // authority is consulted before allocating and after each awaited host phase
  const current = (): boolean => environment.RAC_HOST_TMUX_DIR === tmuxDirectory
    && (environment.RAC_TMUX_BIN ?? '/usr/bin/tmux') === tmux && admitAllocation(allocation) === true;
  // refuse before acquiring any source or starting a host job
  if (!canonical(tmux) || !canonical(tmuxDirectory) || !current()) throw new Error(unavailable);
  const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  if (!bootId.test(boot)) throw new Error(unavailable);

  // execute only the fixed constrained publication operations
  const host = async (mode: 'publish' | 'verify' | 'retire', payload: object): Promise<unknown> => {
    try {
      const call = ['/usr/bin/env -i PATH=/usr/bin:/bin LANG=C.UTF-8 /usr/bin/python3 -I -S -B -c',
        quote(job), quote(mode), quote(JSON.stringify({ ...payload, bootId: boot }))].join(' ');
      const result = await command(tmux, ['-S', join(tmuxDirectory, 'default'), 'run-shell', tmuxFormatLiteral(call)], undefined, 7000);
      // raw job diagnostics never cross this boundary
      if (result.code !== 0 || result.timedOut === true || result.stdoutTruncated === true || result.stderr !== ''
          || Buffer.byteLength(result.stdout) > 8192) throw new Error(unavailable);
      return JSON.parse(result.stdout);
    } catch {
      throw new Error(unavailable);
    }
  };
  const nodeVersion = process.versions.node;
  const name = `source-${randomBytes(12).toString('hex')}`;
  const checkout = await directory(allocation.checkout, false);
  let stage: FileHandle | undefined;
  let writer: FileHandle | undefined;
  let written: BigIntStats | undefined;
  let entry: Entry | undefined;
  let retirement: Promise<void> | undefined;
  // cleanup does not acquire new authority after a lease loss
  const retire = (): Promise<void> => retirement ??= (async () => {
    // no inode proof means no authority to remove even a hash-named file
    if (entry === undefined) throw new Error(unavailable);
    const result = await host('retire', { allocation, sha: entry.nodeSha256, entry });
    if (JSON.stringify(result) !== '{"retired":true}') throw new Error(unavailable);
  })();
  try {
    stage = await directory(allocation.staging, true);
    if (!current() || !unique.test(name)) throw new Error(unavailable);
    const anchored = `/proc/self/fd/${stage.fd}/${name}`;
    // the selector is always the already running server image, never caller input
    const executable = await open('/proc/self/exe', constants.O_RDONLY | constants.O_NONBLOCK);
    let nodeSha256: string;
    try {
      const before = await executable.stat({ bigint: true });
      const header = Buffer.alloc(elf.length);
      // do not project a wrapper or oversized image
      if (!before.isFile() || before.size < BigInt(elf.length) || before.size > BigInt(maximumImage) || before.nlink !== 1n || !configNode.test(nodeVersion)
          || (await executable.read(header, 0, header.length, 0)).bytesRead !== header.length || !header.equals(elf)) throw new Error(unavailable);
      // an expired allocation cannot create a new staging file
      if (!current()) throw new Error(unavailable);
      writer = await open(anchored, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o400);
      written = await writer.stat({ bigint: true });
      const hash = createHash('sha256');
      let count = 0;
      // copy and hash one bounded pinned image before any host job
      for await (const part of executable.createReadStream({ autoClose: false, start: 0, end: Number(before.size) })) {
        count += part.length;
        if (count > Number(before.size)) throw new Error(unavailable);
        hash.update(part);
        await writer.writeFile(part);
      }
      if (count !== Number(before.size) || stamp(before) !== stamp(await executable.stat({ bigint: true }))) throw new Error(unavailable);
      nodeSha256 = hash.digest('hex');
      await writer.close();
      writer = undefined;
    } finally {
      await executable.close();
    }
    // verify the closed stage before the independently pinned host rescan
    const closed = lstatSync(anchored, { bigint: true });
    if (!current() || closed.dev !== written.dev || closed.ino !== written.ino || !closed.isFile() || closed.nlink !== 1n
        || (closed.mode & 0o7777n) !== 0o400n || !same(lstatSync(allocation.checkout.path, { bigint: true }), allocation.checkout)
        || !same(lstatSync(allocation.staging.path, { bigint: true }), allocation.staging)) throw new Error(unavailable);
    const value = await host('publish', { allocation, sha: nodeSha256, source: { name, device: String(closed.dev), inode: String(closed.ino), size: Number(closed.size) } });
    if (value === null || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).sort().join(',') !== 'device,inode,nodeSha256,path') throw new Error(unavailable);
    const fields = value as Entry;
    const path = join(allocation.cache.path, nodeSha256);
    if (fields.path !== path || fields.nodeSha256 !== nodeSha256 || !hex.test(nodeSha256)) throw new Error(unavailable);
    const observed = location(fields);
    entry = Object.freeze({ ...observed, nodeSha256 });
    if (!current()) throw new Error(unavailable);
    // expected digest, path and inode must match inside the initial sealed verifier before version execution
    const proof = await verifyCodexConductorHostNode(path, allocation.writeRoots, { environment, command,
      expectedImage: { canonicalPath: path, device: entry.device, inode: entry.inode, nodeSha256, nodeVersion } });
    if (!current() || proof.canonicalPath !== path || proof.nodeSha256 !== nodeSha256 || proof.nodeVersion !== nodeVersion) throw new Error(unavailable);
    // bridge or cache identity cannot change while the sealed version probe is in flight
    const verified = await host('verify', { allocation, sha: nodeSha256, entry });
    if (!current() || JSON.stringify(verified) !== '{"verified":true}') throw new Error(unavailable);
    return Object.freeze({ path, device: entry.device, inode: entry.inode, proof, retire });
  } catch {
    // refusal never exposes source details or falls back to the configured host binary
    if (entry !== undefined) await retire().catch(() => undefined);
    throw new Error(unavailable);
  } finally {
    try {
      await writer?.close();
      // the pinned local source is never reused or removed by a guessed path
      if (stage !== undefined && written !== undefined) {
        const anchored = `/proc/self/fd/${stage.fd}/${name}`;
        const found = lstatSync(anchored, { bigint: true });
        if (found.dev !== written.dev || found.ino !== written.ino || !found.isFile()) throw new Error(unavailable);
        unlinkSync(anchored);
      }
    } catch {
      if (entry !== undefined) await retire().catch(() => undefined);
      throw new Error(unavailable);
    } finally {
      await stage?.close();
      await checkout.close();
    }
  }
}
