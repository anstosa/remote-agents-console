import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import type { StockOmxActiveContainment, StockOmxPreparedContainment } from './stock-omx-containment.js';
import { StockOmxConversationStore, type StockOmxConversationRecord } from './stock-omx-conversation-store.js';
import { acquireStockOmxAttemptController, readStockOmxLaunchAttemptEvidence, stockOmxLaunchAttemptProcessState, type StockOmxAttemptControllerRelease, type StockOmxLaunchAttempt, type StockOmxLaunchAttemptSnapshot } from './stock-omx-launch-attempt.js';
import { captureStockOmxVerifiedProcessExitReceipt, observeStockOmxTerminalLaunchAttempt, stockOmxActiveContainmentDigest, type StockOmxFileIdentity, type StockOmxHostAttemptRetirementEvidence } from './stock-omx-owner.js';

const run = promisify(execFile);
const maximumArchivedAttempts = 32;
const generatedRoot = /^root-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const kernelBootId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const helperLimits = { timeout: 5_000, maxBuffer: 32 * 1024, env: { PATH: '/usr/bin:/bin' } };

export type StockOmxPreparedPointerSelection = Readonly<{
  rootPath: string;
  rootId: string;
  reservationId: string;
  generation: number;
  attemptId: string;
  recordDigest: string;
}>;

// bind the complete exact claim without sending an archive inventory over the host bridge
export function stockOmxPreparedPointerSelection(root: StockOmxConversationRecord): StockOmxPreparedPointerSelection {
  // canonicalize object key order without changing arrays or undefined JSON semantics
  const canonical = JSON.stringify(root, (_key, value: unknown) => value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left === right ? 0 : 1)) : value);
  return {
    rootPath: root.rootPath, rootId: root.rootId, reservationId: root.reservationId, generation: root.generation,
    attemptId: root.launchAttempt?.attemptId ?? '', recordDigest: createHash('sha256').update(canonical).digest('hex'),
  };
}

/** An interrupted or divergent exact-root transaction requires independent recovery. */
export class StockOmxPreparedPointerRecoveryRequired extends Error {
  constructor() { super('stock_omx_prepared_pointer_recovery_required'); }
}

// qualify the installed public pointer operations in a new disposable root
const barrierProbe = String.raw`
import {mkdir,lstat,readdir,rmdir} from 'node:fs/promises';
import {join} from 'node:path';
const root=process.cwd();
const state=join(root,'.omx','state');
const pointer=join(state,'session.json');
const lock=pointer+'.lock';
const native=await import(process.argv[1]);
// require a fixed isolated resolution before invoking any native mutator
const context=native.resolveSessionPointerContext(root);
if(context.sessionPath!==pointer || context.lockPath!==lock || context.cwd!==root) throw Error();
await mkdir(state,{recursive:true,mode:0o700});
const initial=await native.inspectSessionPointerLock(root);
if(initial.status!=='absent' || initial.lockPath!==lock) throw Error();
await mkdir(lock,{mode:0o700});
const pinned=await lstat(lock,{bigint:true});
// the barrier must block native start and be nonrecoverable through the native API
const before=await native.inspectSessionPointerLock(root);
if(before.status!=='missing-owner' || before.lockPath!==lock || before.safeToRecover!==false) throw Error();
let blocked=false;
try { await native.writeSessionStart(root,'rac-private-pointer-barrier-probe'); }
catch(error) { blocked=error?.code==='session_pointer_lock_recovery_required'; }
const recovery=await native.recoverSessionPointerLock(root);
const after=await lstat(lock,{bigint:true});
if(!blocked || recovery.recovered!==false || recovery.safeToRecover!==false || recovery.action!=='none'
    || recovery.lockPath!==lock || recovery.status!=='missing-owner' || pinned.dev!==after.dev || pinned.ino!==after.ino
    || (await readdir(lock)).length!==0 || (await readdir(state)).length!==1) throw Error();
await rmdir(lock);
// prove that the same public writer works without the empty barrier
await native.writeSessionStart(root,'rac-private-pointer-barrier-probe');
if(!(await lstat(pointer)).isFile()) throw Error();
process.stdout.write('qualified');
`;

// fingerprint only a trusted regular installed program or sibling module
async function installedIdentity(path: string): Promise<string> {
  const info = await lstat(path, { bigint: true });
  // reject aliases and installations writable by other users
  if (!info.isFile() || (info.mode & 0o022n) !== 0n || (info.uid !== 0n && info.uid !== BigInt(process.getuid!())) || await realpath(path) !== path) throw new Error();
  return [info.dev, info.ino, info.ctimeNs, info.size].join(':');
}

type BarrierProof = Readonly<{ paths: readonly string[]; identities: readonly string[] }>;

// recheck the same installed files after asynchronous owner or claim observations
async function barrierStillQualified(proof: BarrierProof): Promise<boolean> {
  return isDeepStrictEqual(proof.identities, await Promise.all(proof.paths.map(installedIdentity)));
}

// use only the native session module selected by the already verified wrapper path
async function qualifyEmptyBarrier(wrapperProgram: string): Promise<BarrierProof | undefined> {
  const wrapper = await realpath(wrapperProgram);
  const dist = dirname(dirname(wrapper));
  // a shell shim or unrelated installed program cannot select an arbitrary module
  if (wrapper !== join(dist, 'cli', 'omx.js') || basename(dist) !== 'dist') return undefined;
  const session = join(dist, 'hooks', 'session.js');
  const paths = [wrapper, session];
  const proof = { paths, identities: await Promise.all(paths.map(installedIdentity)) };
  const work = await mkdtemp(join(await realpath(tmpdir()), 'rac-omx-barrier-'));
  try {
    const { stdout } = await run(process.execPath, ['--input-type=module', '-e', barrierProbe, pathToFileURL(session).href], {
      ...helperLimits, cwd: work, env: { PATH: '/usr/bin:/bin', HOME: work, OMX_ROOT: work, OMX_STATE_ROOT: work },
    });
    // the same exact installation must still be present after the probe
    return stdout === 'qualified' && await barrierStillQualified(proof) ? proof : undefined;
  } finally {
    // remove only the disposable probe scope
    await rm(work, { recursive: true, force: true });
  }
}

// keep every namespace mutation on pinned descriptors using atomic no-replace moves
const pointerTransaction = String.raw`
import ctypes,fcntl,hashlib,json,os,re,stat,sys

uid=os.getuid()
flags=os.O_RDONLY|os.O_CLOEXEC|os.O_NOFOLLOW
directory=flags|os.O_DIRECTORY
pointer='session.json'
lock='session.json.lock'
journal='.rac-prepared-pointer-recovery.json'
stage_prefix='.rac-prepared-pointer-stage-'
quarantine_prefix='.rac-prepared-pointer-quarantine-'
maximum=1024*1024
retained=False

class RecoveryRequired(Exception):
    pass

# never accept a structurally ambiguous proof
def require(ok):
    if not ok:
        raise ValueError()

# retain decimal identity fields without platform number rounding
def identity(value):
    return {'device':str(value.st_dev),'inode':str(value.st_ino),'uid':value.st_uid}

# use metadata that survives an inode-preserving rename
def file_identity(value):
    return {**identity(value),'mode':stat.S_IMODE(value.st_mode),'links':value.st_nlink,'size':value.st_size,'modified':str(value.st_mtime_ns)}

# compare a frozen read without treating an access-time update as a write
def same_read(before,after):
    return (before.st_ctime_ns==after.st_ctime_ns and file_identity(before)==file_identity(after)
        and stat.S_IFMT(before.st_mode)==stat.S_IFMT(after.st_mode))

# pin one private directory and its exact current entry
def pin(name,parent=None,expected=None):
    if parent is None:
        require(os.path.realpath(name)==name)
    fd=os.open(name,directory,dir_fd=parent)
    info=os.fstat(fd)
    require(info.st_uid==uid and stat.S_IMODE(info.st_mode)==0o700)
    require(expected is None or identity(info)==expected)
    check_dir(fd,name,parent)
    return fd

# detect path replacements without following aliases
def check_dir(fd,name,parent=None):
    info=os.stat(name,follow_symlinks=False,dir_fd=parent)
    require(stat.S_ISDIR(info.st_mode) and identity(info)==identity(os.fstat(fd)) and stat.S_IMODE(info.st_mode)==0o700)

# distinguish exact absence from all other IO errors
def absent(fd,name):
    try:
        os.stat(name,dir_fd=fd,follow_symlinks=False)
    except FileNotFoundError:
        return True
    return False

# inspect a bounded local namespace without globbing unrelated directories
def names(fd):
    entries=[]
    with os.scandir(fd) as found:
        for entry in found:
            require(len(entries)<4096)
            entries.append(entry.name)
    return sorted(entries)

# ignore prior completed archives but refuse any retained transaction residue
def check_state(fd,allowed_stage=None,allow_journal=False,allow_lock=False):
    entries=names(fd)
    if (not allow_journal and journal in entries) or any(name.startswith(stage_prefix) and name!=allowed_stage for name in entries):
        raise RecoveryRequired()
    require(allow_lock or lock not in entries)
    require(not any(name.startswith(lock+'.recovery.') for name in entries))

# read bounded bytes from a same-uid regular file without following links
def read_exact(fd,name,limit,private=False,sync=False):
    original=os.stat(name,dir_fd=fd,follow_symlinks=False)
    require(stat.S_ISREG(original.st_mode) and original.st_nlink==1 and original.st_uid==uid and 0<original.st_size<=limit)
    require(stat.S_IMODE(original.st_mode)==0o600 if private else original.st_mode&0o022==0)
    h=os.open(name,flags|os.O_NONBLOCK,dir_fd=fd)
    try:
        before=os.fstat(h)
        require(same_read(original,before))
        with os.fdopen(os.dup(h),'rb') as stream:
            raw=stream.read(limit+1)
        current=os.fstat(h)
        require(len(raw)==original.st_size and len(raw)<=limit and same_read(original,current)
            and same_read(original,os.stat(name,dir_fd=fd,follow_symlinks=False)))
        # a retry can confirm previously visible but unconfirmed bytes
        if sync:
            os.fsync(h)
        return raw,file_identity(current),str(current.st_ctime_ns)
    finally:
        os.close(h)

# reject duplicate object keys whose interpretation could change across readers
def object_row(pairs):
    row=dict(pairs)
    require(len(row)==len(pairs))
    return row

# accept only finite complete native json objects
def decode(raw):
    value=json.loads(raw,object_pairs_hook=object_row)
    require(type(value) is dict)
    return value

# accept only zero-fill at the boundary after a complete native record
def lifecycle_rows(raw):
    lines=raw.split(b'\n')
    for index,line in enumerate(lines):
        last=index==len(lines)-1
        if line.startswith(b'\0') and index>0 and lines[index-1]:
            line=line.lstrip(b'\0')
            if last and not line:
                return
            require(not last and line.startswith(b'{'))
        if last:
            require(not line)
            return
        yield decode(line)

# freeze daily logs and verify the uncommitted lifecycle
def lifecycle(omx,p,committed,reconciled):
    fd=pin('logs',omx)
    try:
        entries=[name for name in names(fd) if re.fullmatch(r'omx-\d{4}-\d{2}-\d{2}\.jsonl',name)]
        receipt=[]
        wrapper=None
        last=None
        remaining=maximum
        for name in entries:
            raw,info,changed=read_exact(fd,name,remaining)
            remaining-=len(raw)
            receipt.append([name,info,changed,hashlib.sha256(raw).hexdigest()])
            # hash the original bytes even when a crash left padding between records
            for e in lifecycle_rows(raw):
                require(type(e.get('event')) is str)
                # the host exit verifier checks the committed lifecycle
                if committed or (e.get('session_id')!=p['session_id'] and e.get('owner_omx_session_id')!=p['session_id']):
                    continue
                # a reconciliation must belong to the same start and selected child
                if reconciled and e['event']=='session_start_reconciled':
                    timestamp=e.get('timestamp')
                    require(wrapper is not None and e.get('session_id')==p['session_id']
                        and e.get('native_session_id')==p['native_session_id'] and e.get('pid')==p['pid']
                        and e.get('effective_cwd',p['cwd'])==p['cwd'] and instant(timestamp)
                        and timestamp>(last or p['started_at']))
                    last=timestamp
                    continue
                # reject terminal evidence and unrelated native ownership effects
                require(e['event'] not in ('session_start_reconciled','session_end')
                    and (e.get('native_session_id') is None or reconciled and e['event']=='subagent_session_start'))
                # bind the unique wrapper start to the canonical pointer
                if e['event']=='session_start':
                    pid=e.get('pid')
                    require(wrapper is None and type(pid) is int and e.get('timestamp')==p['started_at']
                        and (1<pid<p['pid'] and e.get('session_id')==p['session_id'] if reconciled else pid==p['pid'])
                        and e.get('launch_lineage_token',p['launch_lineage_token'])==p['launch_lineage_token'])
                    wrapper=pid
        check_dir(fd,'logs',omx)
        require((committed or wrapper is not None) and (not reconciled or last is not None)
            and [name for name in names(fd) if re.fullmatch(r'omx-\d{4}-\d{2}-\d{2}\.jsonl',name)]==entries)
        return [identity(os.fstat(fd)),receipt],wrapper,last
    finally:
        os.close(fd)

# accept only sortable native millisecond timestamps
def instant(value):
    return type(value) is str and re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z',value)

# freeze the native sidecar through the pointer move
def sidecar(state,thread,p,last):
    sessions=pin('sessions',state)
    owner=pin(thread,sessions)
    try:
        raw,info,changed=read_exact(owner,'session-owner.json',65536,True)
        # an uncommitted reconciliation must pin the same child birth and workspace
        if last is not None:
            row=decode(raw)
            started=row.get('started_at')
            require(row.get('session_id')==thread and row.get('native_session_id')==thread
                and row.get('owner_omx_session_id') is None and row.get('launch_lineage_token') is None
                and row.get('cwd')==p['cwd'] and row.get('state_root')==os.path.join(p['state_root'],'sessions',thread)
                and row.get('platform')=='linux' and row.get('identity_schema_version')==2
                and row.get('pid')==p['pid'] and row.get('process_identity')==p['process_identity']
                and instant(started) and p['started_at']<=started<=last)
        check_dir(owner,thread,sessions)
        check_dir(sessions,'sessions',state)
        return {'file':info,'changed':changed,'bytes':hashlib.sha256(raw).hexdigest(),
            'sessions':identity(os.fstat(sessions)),'directory':identity(os.fstat(owner))}
    finally:
        os.close(owner)
        os.close(sessions)

# fingerprint exactly the ordered receipts in the proved prefix
def chain_digest(receipts):
    return hashlib.sha256(json.dumps(receipts,separators=(',',':')).encode()).hexdigest()

# name only the current reservation's initial slot observation
def origin_name(s):
    require(re.fullmatch(r'reservation-[a-f0-9-]{36}',s['reservationId']))
    return '.rac-prepared-pointer-origin-'+s['reservationId']+'.json'

# distinguish an observed empty slot from an absent archive
def origin_row(s,attempt,claim,empty):
    return {'schema':'rac-stock-omx-pointer-origin/v1','root':s['rootIdentity'],'rootId':s['rootId'],
        'reservationId':s['reservationId'],'generation':s['initialClaimGeneration'],'attemptId':attempt,'claimId':claim,'empty':empty}

# bind the first claimed slot before its wrapper or any quarantine can run
def mark_origin(root,s,empty):
    if s['generation']!=s['initialClaimGeneration']:
        return
    name=origin_name(s)
    if not absent(root,name):
        existing=decode(read_exact(root,name,65536,True,True)[0])
        require(type(existing.get('empty')) is bool and (empty or not existing['empty'])
            and existing==origin_row(s,s['attemptId'],s['claimId'],existing['empty']))
        os.fsync(root)
        return
    body=json.dumps(origin_row(s,s['attemptId'],s['claimId'],empty),separators=(',',':')).encode()
    fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=root)
    try:
        require(os.write(fd,body)==len(body))
        os.fsync(fd)
    finally:
        os.close(fd)
    os.fsync(root)

# bound completed-quarantine inspection to the selected state root
def archive_names(state):
    entries=[name for name in names(state) if name.startswith(quarantine_prefix)]
    require(len(entries)<=64)
    return entries

# admit only an exact completed move bound to a durable claim
def completed_archive(state,omx,s,name,claims):
    require(re.fullmatch(r'\.rac-prepared-pointer-quarantine-[a-f0-9-]{36}',name))
    directory=pin(name,state)
    try:
        raw,info,changed=read_exact(directory,'receipt.json',65536,True)
        row=decode(raw)
        attempt=row.get('attemptId')
        # an archived claim can clear the slot even if it never starts
        require(type(attempt) is str and attempt in claims)
        claim=claims[attempt]
        reservation=claim.get('reservationId')
        require(row.get('schema')=='rac-stock-omx-prepared-pointer-recovery/v1'
            and row.get('claimId')==claim['claimId'] and row.get('rootId')==s['rootId']
            and row.get('root')==s['rootIdentity'] and row.get('state')==identity(os.fstat(state))
            and row.get('omx')==identity(os.fstat(omx))
            and type(reservation) is str and row.get('reservationId')==reservation
            and type(row.get('generation')) is int and 0<row['generation']<s['generation']
            and row['generation']==claim.get('generation')
            and row.get('archive')==name and row.get('stagingIdentity')==identity(os.fstat(directory)))
        current=reservation==s['reservationId']
        # a foreign clear predates the owner that separates the two reservations
        require(row['generation']>=s['initialClaimGeneration'] if current else row['generation']<s['initialClaimGeneration']-2)
        archived,archived_info,_=read_exact(directory,pointer,65536,True)
        point=row['pointer']
        require(archived_info==point['file'] and hashlib.sha256(archived).hexdigest()==point['bytes'])
        check_dir(directory,name,state)
        receipt={'attemptId':attempt,'directory':name,'file':info,'changed':changed,'bytes':hashlib.sha256(raw).hexdigest()}
        return row,decode(archived),receipt,current
    finally:
        os.close(directory)

# both retired preparations and committed owners retain exact clearing claims
def archive_claims(s):
    claims={item['attemptId']:item for item in s['archivedOwnerAttempts'] if 'claimId' in item}
    claims.update(s['retiredPreparationClaims'])
    return claims

# historical clears cannot negate an exact first claim's empty observation
def initially_empty(state,omx,s):
    claims=archive_claims(s)
    entries=archive_names(state)
    for name in entries:
        try:
            _,_,_,current=completed_archive(state,omx,s,name,claims)
        except (OSError,ValueError,KeyError,TypeError):
            return False
        # a current archive cannot prove a pristine slot
        if current:
            return False
    return archive_names(state)==entries

# bind the failed attempt to a prior completed pointer move under its lease
def predecessor(root,state,omx,s,p,required):
    candidates=[]
    claims=archive_claims(s)
    for name in archive_names(state):
        row,archived_pointer,receipt,current=completed_archive(state,omx,s,name,claims)
        # exclude historical archives only after verifying their durable claim
        if not current:
            continue
        require(receipt['attemptId'] in s['retiredPreparationClaims'] and archived_pointer.get('session_id')!=p['session_id'])
        point=row['pointer']
        # an unreconciled archive records the earlier wrapper birth directly
        birth=archived_pointer.get('process_identity')
        wrapper=(archived_pointer.get('native_session_id') is None and type(archived_pointer.get('pid')) is int
            and archived_pointer['pid']==point.get('wrapperPid') and type(birth) is dict and type(birth.get('birth')) is str
            and birth['birth']==point.get('birth') and 'preparedAttemptId' not in point)
        candidates.append({'generation':row['generation'],'receipt':receipt,'prior':row.get('priorAttemptId'),'point':point,'wrapper':wrapper,
            'owner':archived_pointer.get('session_id'),'thread':archived_pointer.get('native_session_id')})
    # generations order claims and the frozen receipt links prove one slot history
    candidates_by_attempt={item['receipt']['attemptId'] for item in candidates}
    if not candidates:
        require(not required)
        return None,None
    require(len(candidates_by_attempt)==len(candidates))
    candidates.sort(key=lambda item:item['generation'])
    first=candidates[0]
    prior=first['prior']
    # a dependent receipt cannot begin a chain even when its remaining links are intact
    require(type(prior) is str and prior!=s['attemptId'] and prior not in candidates_by_attempt
        and not any(field in first['point'] for field in ('preparedAttemptId','predecessor','predecessorChain')))
    claim=s['retiredPreparationClaims'].get(prior)
    committed=[item for item in s['archivedOwnerAttempts'] if item['ownerId']==first['owner']]
    # an initial clear must name the retired wrapper or the archived committed owner it displaced
    if first['wrapper']:
        require(claim is not None and claim['started'] and claim.get('reservationId')==s['reservationId']
            and claim.get('generation')==s['initialClaimGeneration']
            and decode(read_exact(root,origin_name(s),65536,True)[0])==origin_row(s,prior,claim['claimId'],True))
    else:
        require(first['thread']==s['threadId'] and first['point'].get('committedOwnerId')==first['owner']
            and len(committed)==1 and committed[0].get('attemptId')==prior)
    receipts=[first['receipt']]
    for older,newer in zip(candidates,candidates[1:]):
        previous=older['receipt']
        require(older['generation']<newer['generation'] and newer['prior']==previous['attemptId']
            and newer['point'].get('predecessor')==previous
            and (newer['wrapper'] or newer['point'].get('preparedAttemptId')==previous['attemptId']))
        # old reconciled receipts have the exact immediate reference and no prefix digest
        require((not newer['wrapper'] and 'predecessorChain' not in newer['point']) or newer['point'].get('predecessorChain')==chain_digest(receipts))
        receipts.append(newer['receipt'])
    # freeze every link through the transaction while selecting one head for birth proof
    return receipts[-1],chain_digest(receipts)

# freeze the exact provisional or reconciled pointer
def snapshot(root,state,omx,s):
    raw,info,changed=read_exact(state,pointer,65536,True)
    p=decode(raw)
    process=p.get('process_identity')
    owner=p.get('session_id')
    lineage=p.get('launch_lineage_token')
    thread=p.get('native_session_id')
    committed=owner in s['archivedOwnerIds']
    reconciled=thread is not None and not committed
    require(type(owner) is str and re.fullmatch(r'[A-Za-z0-9._:-]{1,160}',owner) and owner not in ('.','..')
        and p.get('owner_omx_session_id') is None
        and type(lineage) is str and re.fullmatch(r'[A-Za-z0-9_-]{16,128}',lineage)
        and p.get('cwd')==s['workspace'] and p.get('state_root')==s['stateRoot']
        and instant(p.get('started_at'))
        and p.get('platform')=='linux' and p.get('identity_schema_version')==2
        and type(p.get('pid')) is int and 1<=p['pid']<=2147483647
        and type(process) is dict and process.get('platform')=='linux'
        and type(process.get('birth')) is str and re.fullmatch(r'[1-9][0-9]{0,19}',process['birth']))
    # native thread paths must match the exact resume target
    if thread is not None:
        require(type(thread) is str and re.fullmatch(r'[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}',thread,re.I)
            and thread==s['threadId'])
    else:
        require(owner not in s['archivedOwnerIds'])
    history,wrapper,last=lifecycle(omx,p,committed,reconciled)
    # carry only bounded identity and digests back to the caller
    import_hash=hashlib.sha256(json.dumps(history,separators=(',',':')).encode()).hexdigest()
    point={'birth':process['birth'],'file':info,'changed':changed,'bytes':hashlib.sha256(raw).hexdigest(),
        'history':import_hash,'omx':identity(os.fstat(omx)),'state':identity(os.fstat(state))}
    # bind the archived owner or the wrapper from the uncommitted history
    if committed:
        point.update({'committedOwnerId':owner,'childPid':p['pid'],'lineage':lineage,'sidecar':sidecar(state,thread,p,None)})
    else:
        point['wrapperPid']=wrapper
        # preserve existing slot ancestry even before the native child reconciles
        prior,chain=predecessor(root,state,omx,s,p,reconciled)
        if prior is not None:
            point.update({'predecessor':prior,'predecessorChain':chain})
        # a known reservation cannot clear a wrapper whose expected archive vanished
        if prior is None and 'priorAttemptId' in s and not absent(root,origin_name(s)):
            original=s['priorAttemptId']
            claim=s['retiredPreparationClaims'].get(original)
            require(claim is not None and claim['started'] and claim.get('reservationId')==s['reservationId']
                and claim.get('generation')==s['initialClaimGeneration']
                and decode(read_exact(root,origin_name(s),65536,True)[0])==origin_row(s,original,claim['claimId'],True))
        if reconciled:
            point.update({'preparedAttemptId':prior['attemptId'],'childPid':p['pid'],'sidecar':sidecar(state,thread,p,last)})
    return point

# use linux's no-replace flag for both directories and regular files
def move_absent(before_fd,before,after_fd,after):
    move=ctypes.CDLL(None,use_errno=True).renameat2
    move.argtypes=[ctypes.c_int,ctypes.c_char_p,ctypes.c_int,ctypes.c_char_p,ctypes.c_uint]
    if move(before_fd,os.fsencode(before),after_fd,os.fsencode(after),1)!=0:
        raise OSError(ctypes.get_errno(),'no-replace move refused')

# pin the successor itself in addition to the caller's controller lease
def check_claim(attempt,s):
    check_dir(attempt,s['attemptDirectory'])
    named=os.stat('controller.lock',dir_fd=attempt,follow_symlinks=False)
    inherited=os.fstat(3)
    # the inherited open file description, not a pathname, owns flock for this process
    require(stat.S_ISREG(inherited.st_mode) and stat.S_IMODE(inherited.st_mode)==0o600
        and inherited.st_nlink==1 and inherited.st_size==0 and inherited.st_uid==uid
        and identity(inherited)==identity(named)==s['controllerLockIdentity'])
    fcntl.flock(3,fcntl.LOCK_EX|fcntl.LOCK_NB)
    require(absent(attempt,'started') and absent(attempt,'revoked'))
    armed=pin('armed',attempt,s['armedIdentity'])
    require(not names(armed))
    os.close(armed)

# verify canonical root and namespace identities at each mutation boundary
def check_scope(root,omx,state,attempt,s):
    check_dir(root,s['rootPath'])
    require(os.path.realpath(s['rootPath'])==s['rootPath'] and os.path.realpath(s['workspace'])==s['workspace'])
    check_dir(omx,'.omx',root)
    check_dir(state,'state',omx)
    check_claim(attempt,s)

# read or commit one exact successor-leased transaction
def main(s):
    global retained
    os.umask(0o077)
    root=pin(s['rootPath'],expected=s['rootIdentity'])
    attempt=pin(s['attemptDirectory'],expected=s['attemptIdentity'])
    require(os.path.realpath(s['workspace'])==s['workspace'] and os.path.isdir(s['workspace']))
    check_claim(attempt,s)
    if absent(root,'.omx'):
        require('expected' not in s)
        mark_origin(root,s,True)
        return {'status':'absent'}
    omx=pin('.omx',root)
    if absent(omx,'state'):
        require('expected' not in s)
        mark_origin(root,s,True)
        return {'status':'absent'}
    state=pin('state',omx)
    check_state(state)
    if absent(state,pointer):
        require('expected' not in s)
        # only the first claim can distinguish historical clears from a pristine current slot
        if s['generation']==s['initialClaimGeneration']:
            empty=initially_empty(state,omx,s)
            check_scope(root,omx,state,attempt,s)
            check_state(state)
            require(absent(state,pointer))
            mark_origin(root,s,empty)
        return {'status':'absent'}
    check_scope(root,omx,state,attempt,s)
    mark_origin(root,s,False)
    before=snapshot(root,state,omx,s)
    if 'expected' not in s:
        return {'status':'found','point':before}
    require(before==s['expected'])
    key=s['quarantineId']
    require(re.fullmatch(r'[a-f0-9-]{36}',key))
    staged=stage_prefix+key
    archive=quarantine_prefix+key
    require(absent(state,staged) and absent(state,archive))
    # stage a new private directory and pin the empty inode before publication
    os.mkdir(staged,0o700,dir_fd=state)
    retained=True
    staging=pin(staged,state)
    os.mkdir('barrier',0o700,dir_fd=staging)
    barrier=pin('barrier',staging)
    require(not names(barrier))
    os.fsync(barrier)
    os.fsync(staging)
    # persist recovery coordinates before the canonical lock can move
    body=json.dumps({'schema':'rac-stock-omx-prepared-pointer-recovery/v1',
        'root':s['rootIdentity'],'state':before['state'],'omx':before['omx'],
        'rootId':s['rootId'],'reservationId':s['reservationId'],'generation':s['generation'],
        'claimId':s['claimId'],'attemptId':s['attemptId'],'priorAttemptId':s['priorAttemptId'],
        'staged':staged,'archive':archive,'stagingIdentity':identity(os.fstat(staging)),
        'barrierIdentity':identity(os.fstat(barrier)),'pointer':before},separators=(',',':')).encode()
    j=os.open(journal,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=state)
    require(os.write(j,body)==len(body))
    os.fsync(j)
    os.fsync(state)
    check_scope(root,omx,state,attempt,s)
    check_state(state,staged,True)
    require(snapshot(root,state,omx,s)==before)
    move_absent(staging,'barrier',state,lock)
    check_dir(barrier,lock,state)
    require(not names(barrier))
    os.fsync(state)
    # only the proven barrier allows moving this exact pointer into quarantine
    check_scope(root,omx,state,attempt,s)
    check_state(state,staged,True,True)
    require(snapshot(root,state,omx,s)==before)
    check_dir(barrier,lock,state)
    require(not names(barrier))
    move_absent(state,pointer,staging,pointer)
    try:
        moved,moved_identity,_=read_exact(staging,pointer,65536,True)
        require(moved_identity==before['file'] and hashlib.sha256(moved).hexdigest()==before['bytes'])
    except Exception:
        # a racing occupant must be restored only into an empty original slot
        move_absent(staging,pointer,state,pointer)
        raise
    require(absent(state,pointer))
    os.fsync(staging)
    os.fsync(state)
    check_scope(root,omx,state,attempt,s)
    check_state(state,staged,True,True)
    check_dir(barrier,lock,state)
    require(not names(barrier))
    # release only the exact empty barrier by returning it to its private staging coordinate
    move_absent(state,lock,staging,'barrier')
    try:
        check_dir(barrier,'barrier',staging)
        require(not names(barrier))
    except Exception:
        move_absent(staging,'barrier',state,lock)
        raise
    os.rmdir('barrier',dir_fd=staging)
    os.fsync(staging)
    check_dir(staging,staged,state)
    move_absent(state,staged,state,archive)
    check_dir(staging,archive,state)
    os.fsync(state)
    # keep the journal with the exact archived bytes rather than unlinking it
    require(same_read(os.stat(journal,dir_fd=state,follow_symlinks=False),os.fstat(j)))
    move_absent(state,journal,staging,'receipt.json')
    require(same_read(os.stat('receipt.json',dir_fd=staging,follow_symlinks=False),os.fstat(j)))
    os.fsync(staging)
    os.fsync(state)
    check_scope(root,omx,state,attempt,s)
    check_state(state)
    require(absent(state,pointer))
    return {'status':'ready'}

try:
    result=main(decode(sys.argv[1]))
except RecoveryRequired:
    result={'status':'recovery-required'}
except Exception:
    result={'status':'recovery-required' if retained else 'refused'}
print(json.dumps(result,separators=(',',':')))
`;

type FrozenPointerFile = Readonly<{ device: string; inode: string; uid: number; mode: number }>;
type Point = Readonly<{ birth: string; bytes: string; file: FrozenPointerFile }> & (
  | Readonly<{ wrapperPid: number; committedOwnerId?: never; preparedAttemptId?: string; predecessor?: Readonly<{ attemptId: string }> }>
  | Readonly<{ committedOwnerId: string; childPid: number; lineage: string; sidecar: Readonly<{ file: FrozenPointerFile }> }>
);
type Transaction = Readonly<{
  status: 'absent' | 'found' | 'ready' | 'refused' | 'recovery-required';
  point?: Point;
}>;

// classify only fixed machine outcomes and never publish private native data
async function transaction(input: object, controller: StockOmxAttemptControllerRelease): Promise<Transaction> {
  // the same open file description survives host node or initiating controller death
  const child = spawn('/usr/bin/python3', ['-I', '-c', pointerTransaction, JSON.stringify(input)], {
    env: helperLimits.env, stdio: ['ignore', 'pipe', 'ignore', controller.descriptor],
  });
  const stdout = await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failed = false;
    // wait for actual child close even after a timeout so the lease is never released early
    const fail = () => {
      failed = true;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(fail, helperLimits.timeout);
    child.once('error', () => { failed = true; });
    // stdout is the fixed pipe carrying classification and frozen identifiers
    child.stdout!.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > helperLimits.maxBuffer) fail();
      else chunks.push(chunk);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (failed || code !== 0 || signal !== null) reject(new Error('stock OMX pointer transaction did not settle'));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
  const result = JSON.parse(stdout) as Transaction;
  // retained residue is not permission to discard an unknown barrier
  if (result.status === 'recovery-required') throw new StockOmxPreparedPointerRecoveryRequired();
  return result;
}

// confirm the actual host wrapper birth and its independent contained topology
function terminalWrapper(active: StockOmxActiveContainment, bootId: string, uid: number): boolean {
  const { wrapper, prepared: { monitor, namespaceInit, pidNamespace } } = active;
  return /^pid:\[\d+\]$/u.test(pidNamespace) && /^pid:\[\d+\]$/u.test(monitor.pidNamespace)
    && monitor.pidNamespace !== pidNamespace && namespaceInit.pidNamespace === pidNamespace && wrapper.pidNamespace === pidNamespace
    && new Set([monitor.pid, namespaceInit.pid, wrapper.pid]).size === 3
    && kernelBootId.test(wrapper.bootId) && kernelBootId.test(bootId)
    && [monitor, namespaceInit, wrapper].every(process => Number.isSafeInteger(process.pid) && process.pid > 0
      && process.bootId === wrapper.bootId && process.uid === uid && /^[1-9]\d{0,19}$/u.test(process.startTime))
    && namespaceInit.namespacePid === 1 && namespaceInit.parentPid === monitor.pid
    && Number.isSafeInteger(wrapper.namespacePid) && wrapper.namespacePid > 1 && wrapper.parentPid === namespaceInit.pid
    && wrapper.sessionId === wrapper.pid && wrapper.processGroupId === wrapper.pid
    && (wrapper.bootId !== bootId || ['absent', 'reused'].includes(stockOmxLaunchAttemptProcessState(wrapper)));
}

type TerminalPreparation = Readonly<{ snapshot: StockOmxLaunchAttemptSnapshot; sameBoot?: StockOmxHostAttemptRetirementEvidence }>;

// bind the durable namespace to the exact launch gate
function matchesPreparationGate(prepared: StockOmxPreparedContainment, attempt: StockOmxLaunchAttempt): boolean {
  const gate = prepared.gate;
  return prepared.schema === 'rac-stock-omx-prepared-containment/v1'
    && gate.stateRoot === attempt.endpoint.stateRoot && gate.claimId === attempt.claimId && gate.generation === attempt.gateGeneration
    && gate.agentId === attempt.agentId && gate.holderGeneration === attempt.holderGeneration && gate.controlSocket === attempt.endpoint.socket
    && gate.attemptDirectory === attempt.attemptDirectory && gate.attemptDevice === attempt.attemptIdentity.device && gate.attemptInode === attempt.attemptIdentity.inode
    && gate.armedDevice === attempt.armedIdentity.device && gate.armedInode === attempt.armedIdentity.inode;
}

// distinguish an older boot from terminal process observations on this boot
async function terminalPreparation(attempt: StockOmxLaunchAttempt, bootId: string, uid: number): Promise<TerminalPreparation> {
  const snapshot = await readStockOmxLaunchAttemptEvidence(attempt);
  const { active, prepared } = snapshot;
  // all three exact births from an older boot are terminal as a unit
  if (snapshot.gate === 'started' && active?.schema === 'rac-stock-omx-active-containment/v1' && active.wrapper.bootId !== bootId
      && isDeepStrictEqual(snapshot.attempt, attempt) && prepared !== undefined && isDeepStrictEqual(active.prepared, prepared)
      && matchesPreparationGate(prepared, attempt) && terminalWrapper(active, bootId, uid)) return { snapshot };
  const sameBoot = await observeStockOmxTerminalLaunchAttempt(attempt);
  return { snapshot: sameBoot.snapshot, sameBoot };
}

// match a pointer birth to a complete terminal contained preparation
function matchesArchivedPointer(observation: TerminalPreparation, prior: StockOmxLaunchAttempt, point: Extract<Point, { wrapperPid: number }>, stateRoot: string, bootId: string, uid: number): boolean {
  const { snapshot, sameBoot } = observation;
  const prepared = snapshot.prepared;
  const wrapper = snapshot.active?.wrapper;
  const terminal = snapshot.terminal;
  // an exact archived namespace may have exited before writing its terminal file
  const preparationMatches = point.preparedAttemptId === undefined
    ? wrapper?.startTime === point.birth
    : point.preparedAttemptId === prior.attemptId && wrapper !== undefined
      && /^[1-9]\d{0,19}$/u.test(wrapper.startTime) && BigInt(point.birth) > BigInt(wrapper.startTime)
      && snapshot.forkRequest === undefined && snapshot.forkResult === undefined;
  const terminalBirths = sameBoot === undefined ? wrapper !== undefined && wrapper.bootId !== bootId
    : sameBoot.schema === 'rac-stock-omx-host-attempt-retirement/v1' && sameBoot.monitorStop === 'already-terminal'
      && sameBoot.namespaceInitTerminal && ['absent', 'reused'].includes(sameBoot.monitorState) && ['absent', 'reused'].includes(sameBoot.namespaceInitState)
      && sameBoot.monitorState === snapshot.monitorState && sameBoot.namespaceInitState === snapshot.namespaceInitState
      && isDeepStrictEqual(sameBoot.monitor, prepared?.monitor) && isDeepStrictEqual(sameBoot.namespaceInit, prepared?.namespaceInit);
  return terminalBirths
    && snapshot.gate === 'started' && isDeepStrictEqual(snapshot.attempt, prior) && prepared !== undefined
    && snapshot.active?.schema === 'rac-stock-omx-active-containment/v1' && isDeepStrictEqual(snapshot.active.prepared, prepared)
    && (terminal === undefined ? sameBoot === undefined || point.preparedAttemptId !== undefined
      : terminal.schema === 'rac-stock-omx-containment-exit/v1' && terminal.monitorExited === true && terminal.namespaceInitExited === true
        && terminal.remainingNamespaceProcesses === 0 && isDeepStrictEqual(terminal.monitor, prepared.monitor)
        && isDeepStrictEqual(terminal.namespaceInit, prepared.namespaceInit))
    && wrapper !== undefined && wrapper.namespacePid === point.wrapperPid && preparationMatches
    && terminalWrapper(snapshot.active, bootId, uid)
    && prior.endpoint.stateRoot === stateRoot && matchesPreparationGate(prepared, prior);
}

// bind the verifier's inode to the frozen transaction file
function sameFrozenFile(file: StockOmxFileIdentity, frozen: FrozenPointerFile): boolean {
  return file.kind === 'file' && file.device === frozen.device && file.inode === frozen.inode
    && file.uid === frozen.uid && (file.mode & 0o7777) === frozen.mode;
}

// verify the exact archived committed namespace without signalling processes
async function committedPredecessor(root: StockOmxConversationRecord, point: Extract<Point, { committedOwnerId: string }>, workspace: string, attempt: StockOmxLaunchAttempt, bootId: string): Promise<StockOmxLaunchAttempt | undefined> {
  const candidates = root.archivedOwners.filter(entry => entry.owner.ownerId === point.committedOwnerId && entry.retirement.rootId === root.rootId);
  // reject ambiguous archival identity even when only one proof is usable
  if (candidates.length !== 1) return undefined;
  const { owner, retirement, launchAttempt: previous, containmentDigest, recordGeneration } = candidates[0]!;
  const retained = owner.containment;
  const stateRoot = attempt.endpoint.stateRoot;
  // require the same retired generation, thread and contained child birth
  if (root.threadId !== owner.threadId || retirement.basis !== 'verified-process-exit' || recordGeneration >= root.generation
      || retained === undefined || previous === undefined || previous.attemptId === attempt.attemptId
      || previous.endpoint.stateRoot !== stateRoot || !isDeepStrictEqual(previous, retained.attempt)
      || containmentDigest !== stockOmxActiveContainmentDigest(retained.active)
      || point.childPid !== retained.child.namespacePid || point.birth !== owner.child.startTime || point.lineage !== owner.lineageToken) return undefined;
  const exit = await captureStockOmxVerifiedProcessExitReceipt({
    receipt: owner, rootPath: root.rootPath, rootIdentity: root.rootIdentity, stateRoot, workspace, uid: root.rootIdentity.uid
  });
  // require the same present pointer and sidecar under fresh exit proof
  if (exit.pointer === null || !sameFrozenFile(exit.pointer, point.file) || !sameFrozenFile(exit.sidecar, point.sidecar.file)) return undefined;
  // a fresh boot proves the old births are gone and still needs the exact durable launch
  if (exit.census.state === 'boot-changed' && exit.census.currentBootId === bootId) {
    const observed = await terminalPreparation(previous, bootId, root.rootIdentity.uid);
    if (observed.sameBoot !== undefined || !isDeepStrictEqual(observed.snapshot.active, retained.active)) return undefined;
  } else if (exit.containment === undefined || !isDeepStrictEqual(exit.containment.attempt, previous)
      || !isDeepStrictEqual(exit.containment.active, retained.active)) return undefined;
  return previous;
}

// inspect the exact controller-selected armed claim without acquiring a competing lease
async function armedUnstarted(attempt: StockOmxLaunchAttempt): Promise<boolean> {
  const evidence = await readStockOmxLaunchAttemptEvidence(attempt);
  return evidence.gate === 'armed' && evidence.prepared === undefined && evidence.holderRoute === undefined;
}

/** Take the host successor lease before inspecting or mutating its exact prepared root. */
export async function prepareStockOmxPointerForLaunch(selection: StockOmxPreparedPointerSelection, workspace: string, attempt: StockOmxLaunchAttempt, wrapperProgram: string): Promise<boolean> {
  const uid = process.getuid?.();
  const stateRoot = join(selection.rootPath, '.omx', 'state');
  // reject a foreign root, detached claim or path alias before calling any helper
  if (process.platform !== 'linux' || uid === undefined || stateRoot !== attempt.endpoint.stateRoot
      || selection.attemptId !== attempt.attemptId || !/^[a-f0-9]{64}$/u.test(selection.recordDigest)
      || !isAbsolute(selection.rootPath) || resolve(selection.rootPath) !== selection.rootPath || !generatedRoot.test(selection.rootId)
      || basename(selection.rootPath) !== selection.rootId || basename(dirname(selection.rootPath)) !== 'stock-omx-roots'
      || !isAbsolute(workspace) || resolve(workspace) !== workspace || !isAbsolute(wrapperProgram)) return false;
  let committing = false;
  let controller: StockOmxAttemptControllerRelease | undefined;
  try {
    // the caller releases its lease before handing authority across the host boundary
    controller = await acquireStockOmxAttemptController(attempt);
    if (controller === undefined) return false;
    const store = await StockOmxConversationStore.open(dirname(dirname(selection.rootPath)));
    // require the durable root claim rather than a caller's remembered snapshot
    const current = async (): Promise<StockOmxConversationRecord | undefined> => {
      const record = (await store.snapshot()).records.find(row => row.reservationId === selection.reservationId);
      if (record === undefined || record.phase !== 'prepared' || record.owner !== null || record.rootIdentity.uid !== uid
          || record.claimedBy !== attempt.claimId || !isDeepStrictEqual(record.launchAttempt, attempt)
          || !isDeepStrictEqual(stockOmxPreparedPointerSelection(record), selection) || !await armedUnstarted(attempt)) return undefined;
      return record;
    };
    const root = await current();
    // only the durable initial claim can publish its exact slot coordinates
    if (root === undefined || root.launchClaim?.generation !== root.generation) return false;
    const archives = root.retiredPreparations ?? [];
    // keep history traversal and forensic input bounded
    if (archives.length > maximumArchivedAttempts || root.archivedOwners.length > maximumArchivedAttempts) return false;
    // a revoked slot clear can veto an older completed claim without proving a writer
    const input = {
      rootIdentity: root.rootIdentity, rootPath: root.rootPath, rootId: root.rootId, workspace, stateRoot,
      reservationId: root.reservationId, generation: root.generation, claimId: attempt.claimId, attemptId: attempt.attemptId,
      initialClaimGeneration: Math.max(0, ...root.archivedOwners.map(entry => entry.recordGeneration)) + 2,
      attemptDirectory: attempt.attemptDirectory, attemptIdentity: attempt.attemptIdentity, armedIdentity: attempt.armedIdentity,
      controllerLockIdentity: attempt.controllerLockIdentity,
      threadId: root.threadId, archivedOwnerIds: root.archivedOwners.map(entry => entry.owner.ownerId),
      archivedOwnerAttempts: root.archivedOwners.map(entry => ({ ownerId: entry.owner.ownerId,
        attemptId: entry.launchAttempt?.attemptId, ...(entry.launchAttempt?.endpoint.stateRoot === stateRoot
          ? { claimId: entry.launchAttempt.claimId, ...entry.launchClaim } : undefined) })),
      retiredPreparationClaims: Object.fromEntries(archives.filter(entry => entry.attempt.endpoint.stateRoot === stateRoot && entry.attempt.attemptId !== attempt.attemptId)
        .map(entry => [entry.attempt.attemptId, { claimId: entry.attempt.claimId, started: entry.basis === 'contained-exit', ...entry.launchClaim }]))
    };
    const inspected = await transaction(input, controller);
    // no-op for roots without an existing pointer
    if (inspected.status === 'absent') return true;
    // unrelated prepared operations must not inherit cold resume recovery authority
    if (inspected.status !== 'found' || inspected.point === undefined || root.operation !== 'cold-resume' || root.threadId === null) return false;
    const point = inspected.point;
    const bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    const matching: StockOmxLaunchAttempt[] = [];
    // examine every exact contained retirement instead of inferring from archive order
    for (const archived of archives) {
      if (archived.basis !== 'contained-exit' || archived.attempt.endpoint.stateRoot !== stateRoot || archived.attempt.attemptId === attempt.attemptId) continue;
      const observed = await terminalPreparation(archived.attempt, bootId, uid).catch(() => undefined);
      // a previously retired candidate with unresolved host births blocks this root
      if (observed === undefined) return false;
      // an unrelated archive cannot be used to excuse a still-live wrapper
      if (observed.snapshot.active !== undefined && !terminalWrapper(observed.snapshot.active, bootId, uid)) return false;
      // uncommitted pointers use archived preparation evidence
      if (point.committedOwnerId === undefined && matchesArchivedPointer(observed, archived.attempt, point, stateRoot, bootId, uid)) matching.push(archived.attempt);
    }
    // an uncommitted pointer needs one positively identified retired wrapper
    if (point.committedOwnerId === undefined && matching.length !== 1) return false;
    const barrier = await qualifyEmptyBarrier(wrapperProgram);
    if (barrier === undefined || !await current()) return false;
    let previous: StockOmxLaunchAttempt | undefined;
    // reobserve exact predecessor authority before moving any pointer
    if (point.committedOwnerId !== undefined) previous = await committedPredecessor(root, point, workspace, attempt, bootId);
    else {
      previous = matching[0]!;
      // an unreconciled pointer still needs the same exact prior slot claim
      if (point.predecessor !== undefined && point.predecessor.attemptId !== previous.attemptId) return false;
      const final = await terminalPreparation(previous, bootId, uid);
      // reject changed uncommitted owner evidence
      if (!matchesArchivedPointer(final, previous, point, stateRoot, bootId, uid)) return false;
    }
    // keep the successor and installed barrier proof pinned through capture
    if (previous === undefined || !await current() || !await barrierStillQualified(barrier)
        || (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim() !== bootId) return false;
    committing = true;
    const result = await transaction({ ...input, expected: point, quarantineId: randomUUID(), priorAttemptId: previous.attemptId }, controller);
    return result.status === 'ready' && await current() !== undefined;
  } catch (error) {
    // a killed or malformed commit helper may have published the recovery journal
    if (error instanceof StockOmxPreparedPointerRecoveryRequired || committing) throw new StockOmxPreparedPointerRecoveryRequired();
    return false;
  } finally {
    // this closes only node's lease reference and never unlocks an inherited child fd
    await controller?.();
  }
}
