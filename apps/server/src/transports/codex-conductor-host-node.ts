import { createHash } from 'node:crypto';
import { isAbsolute, join, normalize } from 'node:path';
import { run, tmuxFormatLiteral } from '../tmux/command.js';
import type { CodexConductorVerifiedHostNode } from './codex-conductor-host-capture.js';

const maximumOutput = 8192;
const fingerprint = /^[a-f0-9]{64}$/u;
const nodeProbe = `
import fcntl,hashlib,json,os,select,stat,subprocess,sys,time
try:
    selected,raw,potential_raw,expected_raw=sys.argv[1:]
    roots=json.loads(raw)
    potential=json.loads(potential_raw)
    expected=json.loads(expected_raw)
    source=os.path.realpath(selected)
    system_owner=os.stat("/").st_uid
    def root_state():
        # existing roots are mandatory and potential roots can have only an absent canonical suffix
        before={}
        members=set()
        for root,required in [(path,True) for path in roots]+[(path,False) for path in potential]:
            if root=="/" or source==root or source.startswith(root+"/"):
                raise ValueError()
            prefix=""
            for part in root.split("/")[1:]:
                prefix+="/"+part
                try:
                    entry=os.lstat(prefix)
                except FileNotFoundError:
                    if required:
                        raise
                    before[prefix]=None
                    break
                # an existing link or non-directory is not an absent write root
                if not stat.S_ISDIR(entry.st_mode) or os.path.realpath(prefix,strict=True)!=prefix:
                    raise ValueError()
                before[prefix]=(entry.st_dev,entry.st_ino,entry.st_mode,entry.st_uid)
            else:
                members.add(root)
        return before,members
    root_before=root_state()
    root_entries,root_members=root_before
    possible_aliases={}
    for prefix,identity in root_entries.items():
        if identity is not None:
            possible_aliases.setdefault(identity[:2],set()).add(prefix)
    parent=os.path.dirname(source)
    # shared writable ancestors cannot establish a trusted host executable
    while True:
        entry=os.stat(parent,follow_symlinks=False)
        system_parent=parent in ("/","/home","/usr") or parent.startswith("/usr/")
        aliases=possible_aliases.get((entry.st_dev,entry.st_ino),set())
        if not stat.S_ISDIR(entry.st_mode) or entry.st_mode&0o022 or (entry.st_uid not in (0,os.getuid()) and not (system_parent and entry.st_uid==system_owner)) or parent in root_members or aliases-{parent}:
            raise ValueError()
        if parent=="/":
            break
        parent=os.path.dirname(parent)
    fd=os.open(source,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK|os.O_CLOEXEC)
    try:
        before=os.fstat(fd)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink!=1 or before.st_size<1 or before.st_size>536870912 or before.st_mode&0o6022 or not before.st_mode&0o111 or before.st_uid not in (0,os.getuid()):
            raise ValueError()
        header=os.pread(fd,6,0)
        # a sealed wrapper could execute another mutable interpreter or script
        if header!=bytes((127,69,76,70,2,1)):
            raise ValueError()
        sealed=os.memfd_create("rac-conductor-node-admission",os.MFD_ALLOW_SEALING|os.MFD_CLOEXEC)
        digest=hashlib.sha256()
        count=0
        # copy and hash one bounded source before any version code can execute
        while True:
            chunk=os.read(fd,min(1048576,before.st_size-count+1))
            if not chunk:
                break
            count+=len(chunk)
            if count>before.st_size:
                raise ValueError()
            digest.update(chunk)
            view=memoryview(chunk)
            # partial memfd writes cannot shorten the admitted image
            while view:
                written=os.write(sealed,view)
                if written<=0:
                    raise ValueError()
                view=view[written:]
        after=os.fstat(fd)
        named=os.stat(source,follow_symlinks=False)
        # inode identity and every mutable source attribute must remain unchanged
        fields=lambda item:(item.st_dev,item.st_ino,item.st_mode,item.st_nlink,item.st_uid,item.st_size,item.st_mtime_ns,item.st_ctime_ns)
        if count!=before.st_size or fields(before)!=fields(after) or fields(after)!=fields(named) or os.path.realpath(selected)!=source or root_state()!=root_before:
            raise ValueError()
        sha=digest.hexdigest()
        # caller-admitted bytes and inode must match before any candidate code executes
        if expected is not None and (sha!=expected["nodeSha256"] or expected.get("canonicalPath",source)!=source or expected.get("device",str(before.st_dev))!=str(before.st_dev) or expected.get("inode",str(before.st_ino))!=str(before.st_ino)):
            raise ValueError()
        os.fchmod(sealed,0o555)
        fcntl.fcntl(sealed,fcntl.F_ADD_SEALS,fcntl.F_SEAL_WRITE|fcntl.F_SEAL_GROW|fcntl.F_SEAL_SHRINK|fcntl.F_SEAL_SEAL)
        # execute only the exact sealed bytes after independent filesystem admission
        result=subprocess.Popen(["/proc/self/fd/"+str(sealed),"-p","process.versions.node"],pass_fds=(sealed,),cwd="/",env={"PATH":"/usr/bin:/bin","LANG":"C.UTF-8"},stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
        output=b""
        deadline=time.monotonic()+3
        try:
            # bound output while reading, rather than after communicate allocates it
            while True:
                remaining=deadline-time.monotonic()
                if remaining<=0 or not select.select([result.stdout],[],[],remaining)[0]:
                    raise ValueError()
                chunk=os.read(result.stdout.fileno(),33-len(output))
                if not chunk:
                    break
                output+=chunk
                if len(output)>32:
                    raise ValueError()
            if result.wait(timeout=max(0.001,deadline-time.monotonic()))!=0:
                raise ValueError()
        finally:
            # only this exact version child may survive an invalid response
            if result.poll() is None:
                result.kill()
            result.wait()
            result.stdout.close()
        version=output.decode("ascii").strip()
        if len(version)>32 or expected is not None and version!=expected["nodeVersion"] or root_state()!=root_before or fields(os.fstat(fd))!=fields(os.stat(source,follow_symlinks=False)) or fields(os.fstat(fd))!=fields(before) or os.path.realpath(selected)!=source:
            raise ValueError()
        value=[source,sha,version]
        proof=hashlib.sha256(json.dumps(value,separators=(",",":"),ensure_ascii=False).encode()).hexdigest()
        sys.stdout.write(json.dumps(dict(canonicalPath=source,nodeSha256=sha,nodeVersion=version,fingerprint=proof),separators=(",",":")))
    finally:
        os.close(fd)
except Exception:
    # raw paths and subprocess diagnostics never cross the admission boundary
    sys.exit(1)
`;

// permit only canonical configured coordinates without a shell or glob interpretation
function path(value: unknown): value is string {
  return typeof value === 'string' && isAbsolute(value) && normalize(value) === value && value !== '/'
    && Buffer.byteLength(value) <= 4096 && !/[\x00-\x1f\x7f\\*?\[\]\p{Cs}]/u.test(value);
}

// quote a trusted selector without enabling shell expansion
function quote(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }

export type CodexConductorExpectedNodeImage = Readonly<{
  nodeSha256: string;
  nodeVersion: string;
  canonicalPath?: string;
  device?: string;
  inode?: string;
}>;

/** admit a configured host node outside all actual role write sources, using sealed version execution */
export async function verifyCodexConductorHostNode(node: string, writeRoots: readonly string[], options: Readonly<{
  environment?: NodeJS.ProcessEnv;
  command?: typeof run;
  expectedImage?: CodexConductorExpectedNodeImage;
  /** other configured, not-yet-created workspace locations; never inferred current writes */
  potentialWriteRoots?: readonly string[];
}> = {}): Promise<CodexConductorVerifiedHostNode> {
  try {
    const environment = options.environment ?? process.env;
    const command = options.command ?? run;
    const directory = environment.RAC_HOST_TMUX_DIR;
    const executable = environment.RAC_TMUX_BIN ?? '/usr/bin/tmux';
    const expected = options.expectedImage;
    const potential = options.potentialWriteRoots ?? [];
    // an empty unverified root list or container-local fallback cannot authorize the interpreter
    if (!path(node) || !path(directory) || !path(executable) || writeRoots.length < 1 || writeRoots.length > 256
      || writeRoots.length + potential.length > 256 || [...writeRoots, ...potential].some(root => !path(root))) throw new Error();
    // a publisher can require its authenticated exact image, not merely a Node-like version
    if (expected !== undefined && (!fingerprint.test(expected.nodeSha256) || !/^\d+\.\d+\.\d+$/u.test(expected.nodeVersion)
      || expected.canonicalPath !== undefined && !path(expected.canonicalPath)
      || [expected.device, expected.inode].some(value => value !== undefined && !/^\d{1,24}$/u.test(value))
      || Object.keys(expected).some(key => !['nodeSha256', 'nodeVersion', 'canonicalPath', 'device', 'inode'].includes(key)))) throw new Error();
    const roots = JSON.stringify([...writeRoots]);
    const potentialRoots = JSON.stringify([...potential]);
    const image = JSON.stringify(expected ?? null);
    const script = ['/usr/bin/env -i PATH=/usr/bin:/bin LANG=C.UTF-8 /usr/bin/python3 -I -S -B -c', quote(nodeProbe), quote(node), quote(roots),
      quote(potentialRoots), quote(image)].join(' ');
    const response = await command(executable, ['-S', join(directory, 'default'), 'run-shell', tmuxFormatLiteral(script)], undefined, 5000);
    // changed bridge selection cannot publish the result of the old host job
    if (environment.RAC_HOST_TMUX_DIR !== directory || (environment.RAC_TMUX_BIN ?? '/usr/bin/tmux') !== executable
      || JSON.stringify([...writeRoots]) !== roots || JSON.stringify([...(options.potentialWriteRoots ?? [])]) !== potentialRoots
      || JSON.stringify(options.expectedImage ?? null) !== image
      || response.code !== 0 || response.timedOut === true || response.stdoutTruncated === true
      || response.stderr !== '' || Buffer.byteLength(response.stdout) > maximumOutput) throw new Error();
    const value: unknown = JSON.parse(response.stdout);
    // only the exact independently observed preimage is accepted as the host proof
    if (value === null || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).sort().join(',') !== 'canonicalPath,fingerprint,nodeSha256,nodeVersion') throw new Error();
    const proof = value as CodexConductorVerifiedHostNode;
    const version = /^(\d+)\.(\d+)\.(\d+)$/u.exec(proof.nodeVersion);
    if (!path(proof.canonicalPath) || !fingerprint.test(proof.fingerprint) || !fingerprint.test(proof.nodeSha256)
      || version === null || Number(version[1]) < 22 || Number(version[1]) === 22 && Number(version[2]) < 19
      || createHash('sha256').update(JSON.stringify([proof.canonicalPath, proof.nodeSha256, proof.nodeVersion])).digest('hex') !== proof.fingerprint) throw new Error();
    return Object.freeze({ ...proof });
  } catch { throw new Error('Conductor host node admission unavailable'); }
}
