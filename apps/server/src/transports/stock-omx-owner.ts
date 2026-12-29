import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, readdir, readlink, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type {
  StockOmxActiveContainment,
  StockOmxContainmentExitProof,
  StockOmxContainmentProcess,
} from './stock-omx-containment.js';
import type {
  StockOmxLaunchAttempt,
  StockOmxLaunchAttemptProcessState,
  StockOmxLaunchAttemptSnapshot,
} from './stock-omx-launch-attempt.js';

export type StockOmxFileIdentity = Readonly<{
  device: string;
  inode: string;
  uid: number;
  mode: number;
  kind: 'file' | 'directory';
}>;

export type StockOmxFileEvidence<T> = Readonly<{
  path: string;
  canonicalPath: string;
  frozen: StockOmxFileIdentity;
  opened: StockOmxFileIdentity;
  final: StockOmxFileIdentity;
  parent: StockOmxFileIdentity;
  value: T;
}>;

export type StockOmxProcessEvidence = Readonly<{
  pid: number;
  startTime: string;
  bootId: string;
  uid: number;
  parentPid: number;
  processGroup: number;
  session: number;
  executable: StockOmxFileIdentity;
  cwd: StockOmxFileIdentity;
}>;

export type StockOmxSessionState = Readonly<{
  session_id: string;
  native_session_id?: string | null;
  owner_omx_session_id?: string | null;
  launch_lineage_token?: string | null;
  cwd: string;
  state_root: string;
  started_at: string;
  pid: number;
  platform: 'linux';
  identity_schema_version: 2;
  process_identity: Readonly<{ platform: 'linux'; birth: string }>;
}>;

export type StockOmxHistoryEvent = Readonly<{
  event: string;
  session_id?: string;
  native_session_id?: string;
  pid?: number;
  timestamp?: string;
}>;

export type StockOmxActivationReceipt = Readonly<{
  schema: 'rac-stock-omx-activation/v1';
  threadId: string;
  turnId: string;
  restored: boolean;
  sessionStartCompleted: true;
  stopperStopped: true;
  terminalTurn: 'completed-empty' | 'completed-native-compaction-only';
  compactionItemIds: readonly string[];
  ordinaryPromptAdmissions: 0;
  operatorCallbacks: 0;
}>;

export type StockOmxNamespaceProcessEvidence = Readonly<{
  hostPid: number;
  startTime: string;
  bootId: string;
  uid: number;
  namespacePids: readonly number[];
  namespacePid: number;
  pidNamespace: string;
}>;

export type StockOmxOwnerContainment = Readonly<{
  schema: 'rac-stock-omx-owner-containment/v1';
  attempt: StockOmxLaunchAttempt;
  active: StockOmxActiveContainment;
  wrapper: StockOmxNamespaceProcessEvidence;
  child: StockOmxNamespaceProcessEvidence;
}>;

export type StockOmxActiveContainmentInput = Readonly<{
  launchAttempt: StockOmxLaunchAttempt;
  activeReceiptSha256: string;
}>;

export type StockOmxHostAttemptRetirementEvidence = Readonly<{
  schema: 'rac-stock-omx-host-attempt-retirement/v1';
  snapshot: StockOmxLaunchAttemptSnapshot;
  monitor: StockOmxContainmentProcess;
  namespaceInit: StockOmxContainmentProcess;
  monitorState: Exclude<StockOmxLaunchAttemptProcessState, 'alive' | 'boot-changed' | 'ambiguous'>;
  namespaceInitState: Exclude<StockOmxLaunchAttemptProcessState, 'alive' | 'boot-changed' | 'ambiguous'>;
  monitorStop: 'pidfd-sigkill' | 'already-terminal';
  namespaceInitTerminal: true;
}>;

export type StockOmxContainedExitEvidence = Readonly<{
  attempt: StockOmxLaunchAttempt;
  gate: 'started';
  active: StockOmxActiveContainment;
  terminal?: StockOmxContainmentExitProof;
  hostRetirement?: StockOmxHostAttemptRetirementEvidence;
  monitorState: Exclude<StockOmxLaunchAttemptProcessState, 'alive' | 'boot-changed' | 'ambiguous'>;
  namespaceInitState: Exclude<StockOmxLaunchAttemptProcessState, 'alive' | 'boot-changed' | 'ambiguous'>;
}>;

export type StockOmxOwnerExpectation = Readonly<{
  ownerId: string;
  threadId: string;
  turnId: string;
  workspace: string;
  stateRoot: string;
  uid: number;
  wrapper: StockOmxProcessEvidence;
  child: StockOmxProcessEvidence;
  containment?: StockOmxOwnerContainment;
  historyBaseline: Readonly<{ length: number; sessionStartCount: number; reconciledCount: number; digest: string }>;
}>;

export type StockOmxOwnerObservation = Readonly<{
  before: StockOmxFileEvidence<StockOmxSessionState>;
  after: StockOmxFileEvidence<StockOmxSessionState>;
  sidecar: StockOmxFileEvidence<StockOmxSessionState>;
  wrapper: StockOmxProcessEvidence;
  child: StockOmxProcessEvidence;
  containment?: StockOmxOwnerContainment;
  history: readonly StockOmxHistoryEvent[];
  activation: StockOmxActivationReceipt;
}>;

export type StockOmxOwnerHostBaseline = Readonly<{
  stateRoot: string;
  workspace: string;
  uid: number;
  root: StockOmxFileIdentity;
  workspaceIdentity: StockOmxFileIdentity;
  before: StockOmxFileEvidence<StockOmxSessionState>;
  wrapper: StockOmxProcessEvidence;
  child: StockOmxProcessEvidence;
  containment?: StockOmxOwnerContainment;
  history: readonly StockOmxHistoryEvent[];
}>;

export type StockOmxOwnerHostObservation = Readonly<{
  before: StockOmxFileEvidence<StockOmxSessionState>;
  after: StockOmxFileEvidence<StockOmxSessionState>;
  sidecar: StockOmxFileEvidence<StockOmxSessionState>;
  wrapper: StockOmxProcessEvidence;
  child: StockOmxProcessEvidence;
  containment?: StockOmxOwnerContainment;
  history: readonly StockOmxHistoryEvent[];
}>;

export type StockOmxOwnerReceipt = Readonly<{
  schema: 'rac-stock-omx-owner-evidence/v1';
  ownerId: string;
  threadId: string;
  turnId: string;
  nativeStartedAt?: string;
  wrapper: Readonly<{ pid: number; startTime: string; bootId: string; uid: number }>;
  child: Readonly<{ pid: number; startTime: string; bootId: string; uid: number }>;
  containment?: StockOmxOwnerContainment;
  lineageToken: string;
  history: Readonly<{ startIndex: number; reconciledIndex: number }>;
}>;

export type StockOmxOwnerVerification =
  | Readonly<{ ok: true; receipt: StockOmxOwnerReceipt }>
  | Readonly<{ ok: false; code: string }>;

export type StockOmxRetainedOwnerExpectation = Readonly<{
  receipt: StockOmxOwnerReceipt;
  stateRoot: string;
  workspace: string;
  uid: number;
}>;

export type StockOmxRetainedOwnerObservation = Readonly<{
  stateRoot: string;
  workspace: string;
  root: StockOmxFileIdentity;
  workspaceIdentity: StockOmxFileIdentity;
  pointer: StockOmxFileEvidence<StockOmxSessionState>;
  sidecar: StockOmxFileEvidence<StockOmxSessionState>;
  wrapper: StockOmxProcessEvidence;
  child: StockOmxProcessEvidence;
  containment?: StockOmxOwnerContainment;
  history: readonly StockOmxHistoryEvent[];
}>;

export type StockOmxRetainedOwnerVerification =
  | Readonly<{ ok: true; receipt: StockOmxOwnerReceipt }>
  | Readonly<{ ok: false; code: string }>;

export type StockOmxExitedProcessObservation = Readonly<{
  expected: StockOmxOwnerReceipt['wrapper'];
  state: 'absent' | 'reused' | 'alive' | 'ambiguous';
  observed?: StockOmxOwnerReceipt['wrapper'];
}>;

export type StockOmxWriterCensus = Readonly<{
  state: 'boot-changed' | 'clear' | 'remaining' | 'ambiguous';
  expectedBootId: string;
  currentBootId?: string;
  sessionId: number;
  processGroupId: number;
  remaining?: readonly Readonly<{
    pid: number;
    startTime: string;
    bootId: string;
    uid: number;
    processGroup: number;
    session: number;
  }>[];
}>;

export type StockOmxExitedOwnerExpectation = Readonly<{
  receipt: StockOmxOwnerReceipt;
  rootPath: string;
  rootIdentity: Readonly<{ device: string; inode: string; uid: number }>;
  stateRoot: string;
  workspace: string;
  uid: number;
  hostRetirement?: StockOmxHostAttemptRetirementEvidence;
}>;

export type StockOmxExitedOwnerObservation = Readonly<{
  rootBefore: StockOmxFileIdentity;
  rootAfter: StockOmxFileIdentity;
  stateRootBefore: StockOmxFileIdentity;
  stateRootAfter: StockOmxFileIdentity;
  workspaceBefore: StockOmxFileIdentity;
  workspaceAfter: StockOmxFileIdentity;
  pointerBefore: StockOmxFileEvidence<StockOmxSessionState> | null;
  pointerAfter: StockOmxFileEvidence<StockOmxSessionState> | null;
  finalizationBefore?: StockOmxFileEvidence<string>;
  finalizationAfter?: StockOmxFileEvidence<string>;
  sidecarBefore: StockOmxFileEvidence<StockOmxSessionState>;
  sidecarAfter: StockOmxFileEvidence<StockOmxSessionState>;
  historyBefore: readonly StockOmxHistoryEvent[];
  historyAfter: readonly StockOmxHistoryEvent[];
  wrapper: StockOmxExitedProcessObservation;
  child: StockOmxExitedProcessObservation;
  census: StockOmxWriterCensus;
  containment?: StockOmxContainedExitEvidence;
}>;

export type StockOmxVerifiedProcessExitReceipt = Readonly<{
  schema: 'rac-stock-omx-verified-process-exit/v1';
  ownerId: string;
  threadId: string;
  rootPath: string;
  rootIdentity: Readonly<{ device: string; inode: string; uid: number }>;
  sidecar: StockOmxFileIdentity;
  wrapper: StockOmxExitedProcessObservation;
  child: StockOmxExitedProcessObservation;
  census: StockOmxWriterCensus;
  containment?: StockOmxContainedExitEvidence;
  history: Readonly<{ startIndex: number; reconciledIndex: number }>;
}> & (
  | Readonly<{ pointer: StockOmxFileIdentity; finalizedHistory?: never }>
  | Readonly<{ pointer: null; finalizedHistory: StockOmxFileIdentity }>
);

export type StockOmxExitedOwnerVerification =
  | Readonly<{ ok: true; receipt: StockOmxVerifiedProcessExitReceipt }>
  | Readonly<{ ok: false; code: string }>;

const sessionIdPattern = /^[A-Za-z0-9._:-]{1,160}$/u;
const nativeThreadIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const bootIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const historyNamePattern = /^omx-\d{4}-\d{2}-\d{2}\.jsonl$/u;
const maxEvidenceBytes = 1024 * 1024;
const maxProcessCensusEntries = 131_072;
const preparedRetirementTimeoutMs = 10_000;
const pidfdStopProgram = [
  'import hashlib,json,os,select,signal,sys',
  'e=json.load(sys.stdin)',
  'p=e["pid"]',
  'fd=os.pidfd_open(p,0)',
  'raw=open(f"/proc/{p}/stat","rb").read().decode("ascii")',
  'close=raw.rfind(")")',
  'fields=raw[close+2:].strip().split()',
  'status=open(f"/proc/{p}/status","r",encoding="ascii").read()',
  'uid=int(next(line for line in status.splitlines() if line.startswith("Uid:")).split()[1])',
  'nspid=int(next(line for line in status.splitlines() if line.startswith("NSpid:")).split()[-1])',
  'actual={"pid":int(raw[:raw.find("(")].strip()),"parentPid":int(fields[1]),"processGroupId":int(fields[2]),"sessionId":int(fields[3]),"startTime":fields[19],"bootId":open("/proc/sys/kernel/random/boot_id","r",encoding="ascii").read().strip(),"uid":uid,"namespacePid":nspid,"pidNamespace":os.readlink(f"/proc/{p}/ns/pid"),"executable":os.path.realpath(f"/proc/{p}/exe"),"argvSha256":hashlib.sha256(open(f"/proc/{p}/cmdline","rb").read()).hexdigest()}',
  'sys.exit(75) if actual!=e else None',
  'sent=True',
  'try: signal.pidfd_send_signal(fd,signal.SIGKILL)',
  'except ProcessLookupError: sent=False',
  'poll=select.poll();poll.register(fd,select.POLLIN)',
  'sys.exit(76) if not poll.poll(8000) else None',
  'sys.stdout.write("killed" if sent else "gone")',
].join('\n');

// accept only the canonical utc instant emitted by the stock session writer
function validNativeStartedAt(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(Date.parse(value)).toISOString() === value;
}

// decode one persisted public process identity without accepting partial evidence
function decodeReceiptProcess(value: unknown): StockOmxOwnerReceipt['wrapper'] {
  const row = value as Partial<StockOmxOwnerReceipt['wrapper']> | null;
  // boot-qualified process births and effective uid are mandatory
  if (row === null || typeof row !== 'object' || !Number.isSafeInteger(row.pid) || (row.pid as number) <= 1
      || typeof row.startTime !== 'string' || !/^\d+$/u.test(row.startTime)
      || typeof row.bootId !== 'string' || !bootIdPattern.test(row.bootId)
      || !Number.isSafeInteger(row.uid) || (row.uid as number) < 0) {
    throw new Error('stock OMX owner receipt process is invalid');
  }
  return { pid: row.pid as number, startTime: row.startTime, bootId: row.bootId, uid: row.uid as number };
}

// validate one serialized launch-attempt directory identity
function validAttemptIdentity(value: unknown): boolean {
  const row = value as Partial<StockOmxLaunchAttempt['attemptIdentity']> | null;
  return row !== null && typeof row === 'object'
    && typeof row.device === 'string' && /^\d+$/u.test(row.device)
    && typeof row.inode === 'string' && /^\d+$/u.test(row.inode)
    && Number.isSafeInteger(row.uid) && (row.uid as number) >= 0;
}

// validate one exact containment process receipt without consulting procfs
function validContainmentProcess(value: unknown): value is StockOmxContainmentProcess {
  const row = value as Partial<StockOmxContainmentProcess> | null;
  // every retained selector is mandatory before it can bind owner evidence
  if (row === null || typeof row !== 'object' || !Number.isSafeInteger(row.pid) || (row.pid as number) <= 1
      || typeof row.startTime !== 'string' || !/^\d+$/u.test(row.startTime)
      || typeof row.bootId !== 'string' || !bootIdPattern.test(row.bootId)
      || !Number.isSafeInteger(row.uid) || (row.uid as number) < 0
      || !Number.isSafeInteger(row.parentPid) || (row.parentPid as number) < 0
      || !Number.isSafeInteger(row.processGroupId) || (row.processGroupId as number) <= 1
      || !Number.isSafeInteger(row.sessionId) || (row.sessionId as number) <= 1
      || !Number.isSafeInteger(row.namespacePid) || (row.namespacePid as number) < 1
      || typeof row.pidNamespace !== 'string' || !/^pid:\[\d+\]$/u.test(row.pidNamespace)
      || typeof row.executable !== 'string' || !isAbsolute(row.executable)
      || typeof row.argvSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(row.argvSha256)) return false;
  return true;
}

// normalize one independently captured host-to-namespace process mapping
function decodeNamespaceProcess(
  value: unknown,
  expected: StockOmxOwnerReceipt['wrapper'],
): StockOmxNamespaceProcessEvidence {
  const row = value as Partial<StockOmxNamespaceProcessEvidence> | null;
  const namespacePids = row?.namespacePids;
  // the host birth and every nested pid must be exact and bounded
  if (row === null || typeof row !== 'object' || row.hostPid !== expected.pid
      || row.startTime !== expected.startTime || row.bootId !== expected.bootId || row.uid !== expected.uid
      || !Array.isArray(namespacePids) || namespacePids.length < 2 || namespacePids.length > 32
      || namespacePids.some(pid => !Number.isSafeInteger(pid) || pid < 1)
      || namespacePids[0] !== expected.pid || row.namespacePid !== namespacePids.at(-1)
      || typeof row.namespacePid !== 'number' || typeof row.pidNamespace !== 'string'
      || !/^pid:\[\d+\]$/u.test(row.pidNamespace)) {
    throw new Error('stock OMX owner namespace process is invalid');
  }
  return {
    hostPid: expected.pid, startTime: expected.startTime, bootId: expected.bootId, uid: expected.uid,
    namespacePids: [...namespacePids], namespacePid: row.namespacePid, pidNamespace: row.pidNamespace,
  };
}

// normalize the optional active containment binding retained by one owner receipt
function decodeOwnerContainment(
  value: unknown,
  wrapperBirth: StockOmxOwnerReceipt['wrapper'],
  childBirth: StockOmxOwnerReceipt['child'],
): StockOmxOwnerContainment {
  const row = value as Partial<StockOmxOwnerContainment> | null;
  const attempt = row?.attempt as Partial<StockOmxLaunchAttempt> | undefined;
  const endpoint = attempt?.endpoint as Partial<StockOmxLaunchAttempt['endpoint']> | undefined;
  const active = row?.active as Partial<StockOmxActiveContainment> | undefined;
  const prepared = active?.prepared as Partial<StockOmxActiveContainment['prepared']> | undefined;
  const gate = prepared?.gate as Partial<StockOmxActiveContainment['prepared']['gate']> | undefined;
  // a receipt may reference only one complete generated attempt and active phase
  if (row === null || typeof row !== 'object' || row.schema !== 'rac-stock-omx-owner-containment/v1'
      || attempt?.schema !== 'rac-stock-omx-launch-attempt/v1'
      || typeof attempt.attemptId !== 'string' || !/^attempt-[0-9a-f-]{36}$/iu.test(attempt.attemptId)
      || typeof attempt.claimId !== 'string' || !/^claim-[0-9a-f-]{36}$/iu.test(attempt.claimId)
      || typeof attempt.agentId !== 'string' || !sessionIdPattern.test(attempt.agentId)
      || typeof attempt.gateGeneration !== 'string' || !/^gate-[0-9a-f-]{36}$/iu.test(attempt.gateGeneration)
      || typeof attempt.holderGeneration !== 'string' || !/^[0-9a-f-]{36}$/iu.test(attempt.holderGeneration)
      || typeof attempt.baseDirectory !== 'string' || !isAbsolute(attempt.baseDirectory)
      || typeof attempt.attemptDirectory !== 'string' || attempt.attemptDirectory !== join(attempt.baseDirectory, attempt.attemptId)
      || endpoint?.schema !== 'rac-stock-omx-holder-control/v1' || typeof endpoint.socket !== 'string'
      || !isAbsolute(endpoint.socket) || typeof endpoint.stateRoot !== 'string' || !isAbsolute(endpoint.stateRoot)
      || endpoint.generation !== attempt.holderGeneration
      || !validAttemptIdentity(attempt.baseIdentity) || !validAttemptIdentity(attempt.holderDirectoryIdentity)
      || !validAttemptIdentity(attempt.attemptIdentity) || !validAttemptIdentity(attempt.armedIdentity)
      || !validAttemptIdentity(attempt.controllerLockIdentity)
      || active?.schema !== 'rac-stock-omx-active-containment/v1'
      || prepared?.schema !== 'rac-stock-omx-prepared-containment/v1'
      || typeof prepared.pidNamespace !== 'string' || !/^pid:\[\d+\]$/u.test(prepared.pidNamespace)
      || typeof prepared.invocationSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(prepared.invocationSha256)
      || typeof prepared.environmentSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(prepared.environmentSha256)
      || !validContainmentProcess(prepared.monitor) || !validContainmentProcess(prepared.namespaceInit)
      || !validContainmentProcess(active.wrapper) || prepared.namespaceInit.namespacePid !== 1
      || active.wrapper.namespacePid !== 2 || prepared.namespaceInit.pidNamespace !== prepared.pidNamespace
      || active.wrapper.pidNamespace !== prepared.pidNamespace
      || gate?.generation !== attempt.gateGeneration || gate.claimId !== attempt.claimId
      || gate.agentId !== attempt.agentId || gate.holderGeneration !== attempt.holderGeneration
      || gate.controlSocket !== endpoint.socket || gate.stateRoot !== endpoint.stateRoot
      || gate.attemptDirectory !== attempt.attemptDirectory
      || gate.attemptDevice !== attempt.attemptIdentity?.device || gate.attemptInode !== attempt.attemptIdentity?.inode
      || gate.armedDevice !== attempt.armedIdentity?.device || gate.armedInode !== attempt.armedIdentity?.inode) {
    throw new Error('stock OMX owner containment is invalid');
  }
  const wrapper = decodeNamespaceProcess(row.wrapper, wrapperBirth);
  const child = decodeNamespaceProcess(row.child, childBirth);
  // namespace mappings must bind the active wrapper and one deeper native child
  if (wrapper.pidNamespace !== prepared.pidNamespace || child.pidNamespace !== prepared.pidNamespace
      || wrapper.namespacePid !== active.wrapper.namespacePid || child.namespacePid <= wrapper.namespacePid
      || active.wrapper.pid !== wrapper.hostPid || active.wrapper.startTime !== wrapper.startTime
      || active.wrapper.bootId !== wrapper.bootId || active.wrapper.uid !== wrapper.uid) {
    throw new Error('stock OMX owner containment mapping is invalid');
  }
  return {
    schema: row.schema,
    attempt: structuredClone(attempt as StockOmxLaunchAttempt),
    active: structuredClone(active as StockOmxActiveContainment),
    wrapper,
    child,
  };
}

// strictly normalize one persisted owner receipt to its public bounded contract
export function decodeStockOmxOwnerReceipt(value: unknown): StockOmxOwnerReceipt {
  const row = value as Partial<StockOmxOwnerReceipt> | null;
  const history = row?.history;
  // all public fields must be exact and bounded before holder or routing use
  if (row === null || typeof row !== 'object' || row.schema !== 'rac-stock-omx-owner-evidence/v1'
      || typeof row.ownerId !== 'string' || !sessionIdPattern.test(row.ownerId) || row.ownerId === '.' || row.ownerId === '..'
      || typeof row.threadId !== 'string' || !nativeThreadIdPattern.test(row.threadId)
      || typeof row.turnId !== 'string' || !sessionIdPattern.test(row.turnId) || row.turnId === '.' || row.turnId === '..'
      || (row.nativeStartedAt !== undefined && !validNativeStartedAt(row.nativeStartedAt))
      || typeof row.lineageToken !== 'string' || row.lineageToken.length === 0 || row.lineageToken.length > 1024
      || !Number.isSafeInteger(history?.startIndex) || (history?.startIndex as number) < 0
      || !Number.isSafeInteger(history?.reconciledIndex) || (history?.reconciledIndex as number) < 0
      || (history?.startIndex as number) >= (history?.reconciledIndex as number)) {
    throw new Error('stock OMX owner receipt is invalid');
  }
  const wrapper = decodeReceiptProcess(row.wrapper);
  const child = decodeReceiptProcess(row.child);
  // a receipt always binds a distinct wrapper-child pair on one boot and uid
  if (wrapper.pid === child.pid || wrapper.bootId !== child.bootId || wrapper.uid !== child.uid) {
    throw new Error('stock OMX owner receipt process pair is invalid');
  }
  const containment = row.containment === undefined ? undefined : decodeOwnerContainment(row.containment, wrapper, child);
  return {
    schema: row.schema, ownerId: row.ownerId, threadId: row.threadId, turnId: row.turnId,
    ...(row.nativeStartedAt === undefined ? {} : { nativeStartedAt: row.nativeStartedAt }),
    wrapper, child, lineageToken: row.lineageToken,
    ...(containment === undefined ? {} : { containment }),
    history: { startIndex: history!.startIndex, reconciledIndex: history!.reconciledIndex },
  };
}

// provide a non-throwing guard for persisted holder records
export function isStockOmxOwnerReceipt(value: unknown): value is StockOmxOwnerReceipt {
  try {
    decodeStockOmxOwnerReceipt(value);
    return true;
  } catch {
    return false;
  }
}

// translate one kernel file identity
function fileIdentity(value: Awaited<ReturnType<typeof lstat>>): StockOmxFileIdentity {
  return {
    device: String(value.dev), inode: String(value.ino), uid: Number(value.uid), mode: Number(value.mode),
    kind: value.isFile() ? 'file' : 'directory',
  };
}

// read one opened file inside the fixed evidence ceiling
async function readBounded(handle: Awaited<ReturnType<typeof open>>): Promise<Buffer> {
  const output = Buffer.alloc(maxEvidenceBytes + 1);
  let offset = 0;
  // fill only the fixed buffer
  while (offset < output.length) {
    const { bytesRead } = await handle.read(output, offset, output.length - offset, offset);
    // eof settles the snapshot
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  // a complete ceiling is ambiguous
  if (offset > maxEvidenceBytes) throw new Error('stock OMX evidence exceeded its bound');
  return output.subarray(0, offset);
}

// freeze one no-follow regular file and its parent
async function readFrozenFile(path: string): Promise<Readonly<{
  raw: Buffer;
  canonicalPath: string;
  frozen: StockOmxFileIdentity;
  opened: StockOmxFileIdentity;
  final: StockOmxFileIdentity;
  parent: StockOmxFileIdentity;
}>> {
  const frozen = await lstat(path);
  const parent = await lstat(dirname(path));
  // regular file under a real directory only
  if (!frozen.isFile() || frozen.isSymbolicLink() || !parent.isDirectory() || parent.isSymbolicLink()) {
    throw new Error('stock OMX evidence path is not a regular file');
  }
  const handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const opened = await handle.stat();
    // opened inode must be the frozen path
    if (!opened.isFile() || opened.dev !== frozen.dev || opened.ino !== frozen.ino) {
      throw new Error('stock OMX evidence file changed before open');
    }
    const raw = await readBounded(handle);
    const [final, finalParent, canonicalPath] = await Promise.all([lstat(path), lstat(dirname(path)), realpath(path)]);
    // path remains the opened inode
    if (!final.isFile() || final.isSymbolicLink() || final.dev !== opened.dev || final.ino !== opened.ino
        || final.size !== opened.size || final.mtimeMs !== opened.mtimeMs || final.ctimeMs !== opened.ctimeMs) {
      throw new Error('stock OMX evidence file changed during read');
    }
    // parent remains the frozen directory
    if (!finalParent.isDirectory() || finalParent.isSymbolicLink() || finalParent.dev !== parent.dev
        || finalParent.ino !== parent.ino || finalParent.uid !== parent.uid || finalParent.mode !== parent.mode) {
      throw new Error('stock OMX evidence parent changed during read');
    }
    return {
      raw, canonicalPath, frozen: fileIdentity(frozen), opened: fileIdentity(opened),
      final: fileIdentity(final), parent: fileIdentity(parent),
    };
  } finally {
    await handle.close();
  }
}

// decode the exact public session-state shape
function sessionState(value: unknown): StockOmxSessionState {
  const row = value as Partial<StockOmxSessionState> | null;
  const identity = row?.process_identity;
  // exact required fields only
  if (row === null || typeof row !== 'object' || typeof row.session_id !== 'string'
      || !(typeof row.native_session_id === 'string' || row.native_session_id === null || row.native_session_id === undefined)
      || !(typeof row.owner_omx_session_id === 'string' || row.owner_omx_session_id === null || row.owner_omx_session_id === undefined)
      || !(typeof row.launch_lineage_token === 'string' || row.launch_lineage_token === null || row.launch_lineage_token === undefined)
      || typeof row.cwd !== 'string' || typeof row.state_root !== 'string' || typeof row.started_at !== 'string'
      || typeof row.pid !== 'number' || row.platform !== 'linux' || row.identity_schema_version !== 2
      || identity?.platform !== 'linux' || typeof identity.birth !== 'string') {
    throw new Error('stock OMX session state is malformed');
  }
  return row as StockOmxSessionState;
}

// capture one exact JSON owner file
async function readOwnerFile(path: string): Promise<StockOmxFileEvidence<StockOmxSessionState>> {
  const evidence = await readFrozenFile(path);
  let value: unknown;
  try {
    value = JSON.parse(evidence.raw.toString('utf8'));
  } catch {
    throw new Error('stock OMX owner file is not JSON');
  }
  return { path, canonicalPath: evidence.canonicalPath, frozen: evidence.frozen, opened: evidence.opened,
    final: evidence.final, parent: evidence.parent, value: sessionState(value) };
}

// capture one exact live process twice
async function captureProcess(pid: number): Promise<StockOmxProcessEvidence> {
  // exact live pid only
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('stock OMX process selector is invalid');
  // capture one proc snapshot
  const capture = async (): Promise<StockOmxProcessEvidence> => {
    const [raw, processDirectory, bootHandle] = await Promise.all([
      open(`/proc/${pid}/stat`, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW),
      stat(`/proc/${pid}`),
      open('/proc/sys/kernel/random/boot_id', fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW),
    ]);
    let text: string;
    let bootId: string;
    try {
      text = (await readBounded(raw)).toString('ascii');
      bootId = (await readBounded(bootHandle)).toString('ascii').trim();
    } finally {
      await Promise.all([raw.close(), bootHandle.close()]);
    }
    const close = text.lastIndexOf(')');
    const fields = text.slice(close + 2).trim().split(/\s+/u);
    const parentPid = Number(fields[1]);
    const processGroup = Number(fields[2]);
    const session = Number(fields[3]);
    const startTime = fields[19];
    // stable linux stat record only
    if (close < 0 || Number(text.slice(0, text.indexOf('(')).trim()) !== pid || fields[0] === 'Z' || fields[0] === 'X'
        || !Number.isSafeInteger(parentPid) || !Number.isSafeInteger(processGroup) || processGroup <= 1
        || !Number.isSafeInteger(session) || session <= 1 || startTime === undefined || !/^\d+$/u.test(startTime)
        || !bootIdPattern.test(bootId) || processDirectory.uid !== process.getuid?.()) {
      throw new Error('stock OMX process identity is unavailable');
    }
    const [executable, cwd] = await Promise.all([stat(`/proc/${pid}/exe`), stat(`/proc/${pid}/cwd`)]);
    return { pid, parentPid, processGroup, session, startTime, bootId, uid: processDirectory.uid,
      executable: fileIdentity(executable), cwd: fileIdentity(cwd) };
  };
  const first = await capture();
  const second = await capture();
  // refuse process replacement during capture
  if (!sameProcess(first, second)) throw new Error('stock OMX process changed during capture');
  return first;
}

// read one host birth and its complete nested pid vector without following caller paths
async function captureNamespaceSample(
  expected: StockOmxProcessEvidence,
): Promise<StockOmxNamespaceProcessEvidence> {
  const directoryPath = `/proc/${expected.pid}`;
  const directoryBefore = await lstat(directoryPath);
  const [statHandle, statusHandle, bootHandle] = await Promise.all([
    open(join(directoryPath, 'stat'), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW),
    open(join(directoryPath, 'status'), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW),
    open('/proc/sys/kernel/random/boot_id', fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW),
  ]);
  let statText: string;
  let statusText: string;
  let bootId: string;
  try {
    [statText, statusText, bootId] = await Promise.all([
      readBounded(statHandle).then(value => value.toString('ascii')),
      readBounded(statusHandle).then(value => value.toString('ascii')),
      readBounded(bootHandle).then(value => value.toString('ascii').trim()),
    ]);
  } finally {
    await Promise.all([statHandle.close(), statusHandle.close(), bootHandle.close()]);
  }
  const [directoryAfter, pidNamespace] = await Promise.all([lstat(directoryPath), readlink(join(directoryPath, 'ns', 'pid'))]);
  const close = statText.lastIndexOf(')');
  const fields = close < 1 ? [] : statText.slice(close + 2).trim().split(/\s+/u);
  const startTime = fields[19];
  const uid = Number(/^Uid:\s+(\d+)/mu.exec(statusText)?.[1]);
  const namespacePids = /^NSpid:\s+([\d\s]+)/mu.exec(statusText)?.[1]?.trim().split(/\s+/u).map(Number);
  // one unchanged proc directory must retain the expected host birth and namespace chain
  if (!directoryBefore.isDirectory() || directoryBefore.dev !== directoryAfter.dev
      || directoryBefore.ino !== directoryAfter.ino || directoryBefore.uid !== directoryAfter.uid
      || close < 1 || Number(statText.slice(0, statText.indexOf('(')).trim()) !== expected.pid
      || startTime !== expected.startTime || bootId !== expected.bootId || uid !== expected.uid
      || namespacePids === undefined || namespacePids.length < 2 || namespacePids.length > 32
      || namespacePids.some(pid => !Number.isSafeInteger(pid) || pid < 1)
      || namespacePids[0] !== expected.pid || !/^pid:\[\d+\]$/u.test(pidNamespace)) {
    throw new Error('stock OMX process namespace identity is unavailable');
  }
  return {
    hostPid: expected.pid, startTime: expected.startTime, bootId: expected.bootId, uid: expected.uid,
    namespacePids, namespacePid: namespacePids.at(-1)!, pidNamespace,
  };
}

// capture one stable host-to-namespace mapping twice
async function captureNamespaceProcess(
  expected: StockOmxProcessEvidence,
): Promise<StockOmxNamespaceProcessEvidence> {
  const first = await captureNamespaceSample(expected);
  const second = await captureNamespaceSample(expected);
  // a namespace transition or pid replacement during capture proves no mapping
  if (!isDeepStrictEqual(first, second)) throw new Error('stock OMX process namespace changed during capture');
  return first;
}

// inspect one exact durable attempt in the caller's current host pid namespace
export async function captureStockOmxLaunchAttemptSnapshot(
  attempt: StockOmxLaunchAttempt,
): Promise<StockOmxLaunchAttemptSnapshot> {
  const { inspectStockOmxLaunchAttempt } = await import('./stock-omx-launch-attempt.js');
  return await inspectStockOmxLaunchAttempt(attempt);
}

// stop only one pidfd-bound monitor after revalidating its complete retained birth
async function stopPreparedMonitor(expected: StockOmxContainmentProcess): Promise<boolean> {
  const child = spawn('/usr/bin/python3', ['-c', pidfdStopProgram], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin:/bin', LANG: 'C' },
  });
  child.stdin.end(JSON.stringify(expected));
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  // retain only bounded helper diagnostics from the exact child
  child.stdout.on('data', value => {
    // oversized output cannot become retirement evidence
    if (stdout.reduce((sum, part) => sum + part.length, 0) < 4_096) stdout.push(Buffer.from(value));
  });
  child.stderr.on('data', value => {
    // oversized output cannot become retirement evidence
    if (stderr.reduce((sum, part) => sum + part.length, 0) < 4_096) stderr.push(Buffer.from(value));
  });
  const [code, signal] = await once(child, 'exit') as [number | null, NodeJS.Signals | null];
  const result = Buffer.concat(stdout).toString('ascii');
  // only a complete pidfd helper success can authorize host terminal evidence
  if (code !== 0 || signal !== null || !['killed', 'gone'].includes(result)) {
    throw new Error('stock OMX started monitor pidfd stop failed');
  }
  return result === 'killed';
}

// retire one ownerless started namespace through its exact host-visible bwrap monitor
export async function retireStockOmxStartedLaunchAttempt(
  attempt: StockOmxLaunchAttempt,
): Promise<StockOmxHostAttemptRetirementEvidence> {
  const { inspectStockOmxLaunchAttempt } = await import('./stock-omx-launch-attempt.js');
  let snapshot = await inspectStockOmxLaunchAttempt(attempt);
  // an armed or revoked pre-start gate has no irreversible started namespace authority
  if (snapshot.gate !== 'started' || snapshot.prepared === undefined) {
    throw new Error('stock OMX started attempt is not retireable');
  }
  const prepared = snapshot.prepared;
  let monitorKilled = false;
  // only the complete retained monitor birth may receive the pidfd-bound signal
  if (snapshot.monitorState === 'alive') monitorKilled = await stopPreparedMonitor(prepared.monitor);
  else if (!['absent', 'reused'].includes(snapshot.monitorState ?? '')) {
    throw new Error('stock OMX started monitor identity is unresolved');
  }
  // a live init without its exact monitor has no narrow stop authority in this operation
  if (!monitorKilled && snapshot.namespaceInitState === 'alive') {
    throw new Error('stock OMX started namespace init remains live without its monitor');
  }
  const deadline = Date.now() + preparedRetirementTimeoutMs;
  // observe only the two receipt-selected births until the fixed terminal deadline
  while (Date.now() < deadline) {
    snapshot = await inspectStockOmxLaunchAttempt(attempt);
    // absence or stable reuse of both exact births proves pid namespace teardown
    if (['absent', 'reused'].includes(snapshot.monitorState ?? '')
        && ['absent', 'reused'].includes(snapshot.namespaceInitState ?? '')) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  // no terminal receipt is written while either exact birth remains unresolved
  if (!['absent', 'reused'].includes(snapshot.monitorState ?? '')
      || !['absent', 'reused'].includes(snapshot.namespaceInitState ?? '')) {
    throw new Error('stock OMX started namespace did not retire');
  }
  return {
    schema: 'rac-stock-omx-host-attempt-retirement/v1', snapshot,
    monitor: structuredClone(prepared.monitor), namespaceInit: structuredClone(prepared.namespaceInit),
    monitorState: snapshot.monitorState as StockOmxHostAttemptRetirementEvidence['monitorState'],
    namespaceInitState: snapshot.namespaceInitState as StockOmxHostAttemptRetirementEvidence['namespaceInitState'],
    monitorStop: monitorKilled ? 'pidfd-sigkill' : 'already-terminal',
    namespaceInitTerminal: true,
  };
}

// observe an already-terminal started namespace without sending any signal
export async function observeStockOmxTerminalLaunchAttempt(
  attempt: StockOmxLaunchAttempt,
): Promise<StockOmxHostAttemptRetirementEvidence> {
  const { inspectStockOmxLaunchAttempt } = await import('./stock-omx-launch-attempt.js');
  const snapshot = await inspectStockOmxLaunchAttempt(attempt);
  // committed owner recovery may observe only exact terminal births, never retire a live owner
  if (snapshot.gate !== 'started' || snapshot.prepared === undefined
      || !['absent', 'reused'].includes(snapshot.monitorState ?? '')
      || !['absent', 'reused'].includes(snapshot.namespaceInitState ?? '')) {
    throw new Error('stock OMX started namespace remains unresolved');
  }
  return {
    schema: 'rac-stock-omx-host-attempt-retirement/v1', snapshot,
    monitor: structuredClone(snapshot.prepared.monitor), namespaceInit: structuredClone(snapshot.prepared.namespaceInit),
    monitorState: snapshot.monitorState as StockOmxHostAttemptRetirementEvidence['monitorState'],
    namespaceInitState: snapshot.namespaceInitState as StockOmxHostAttemptRetirementEvidence['namespaceInitState'],
    monitorStop: 'already-terminal', namespaceInitTerminal: true,
  };
}

// hash one exact active receipt for transport without accepting caller pid mappings
export function stockOmxActiveContainmentDigest(active: StockOmxActiveContainment): string {
  return createHash('sha256').update(JSON.stringify(active)).digest('hex');
}

// bind one active durable attempt to independently captured wrapper and child mappings
async function captureActiveOwnerContainment(
  input: StockOmxActiveContainmentInput,
  wrapper: StockOmxProcessEvidence,
  child: StockOmxProcessEvidence,
): Promise<StockOmxOwnerContainment> {
  const snapshot = await captureStockOmxLaunchAttemptSnapshot(input.launchAttempt);
  // only the exact durable started phase can establish active containment
  if (snapshot.gate !== 'started' || snapshot.active === undefined
      || stockOmxActiveContainmentDigest(snapshot.active) !== input.activeReceiptSha256
      || snapshot.terminal !== undefined) {
    throw new Error('stock OMX active containment attempt is invalid');
  }
  const [wrapperMapping, childMapping] = await Promise.all([
    captureNamespaceProcess(wrapper), captureNamespaceProcess(child),
  ]);
  const evidence: StockOmxOwnerContainment = {
    schema: 'rac-stock-omx-owner-containment/v1', attempt: structuredClone(snapshot.attempt),
    active: structuredClone(snapshot.active), wrapper: wrapperMapping, child: childMapping,
  };
  // normalization proves every durable and kernel selector agrees
  return decodeOwnerContainment(evidence, wrapper, child);
}

// recapture one retained active mapping without trusting persisted namespace fields
async function recaptureOwnerContainment(
  retained: StockOmxOwnerContainment,
  wrapper: StockOmxProcessEvidence,
  child: StockOmxProcessEvidence,
): Promise<StockOmxOwnerContainment> {
  return await captureActiveOwnerContainment({
    launchAttempt: retained.attempt,
    activeReceiptSha256: stockOmxActiveContainmentDigest(retained.active),
  }, wrapper, child);
}

// validate one independent host retirement receipt against the current active attempt
function validHostAttemptRetirement(
  owner: StockOmxOwnerContainment,
  evidence: StockOmxHostAttemptRetirementEvidence | undefined,
): boolean {
  const snapshot = evidence?.snapshot;
  const prepared = snapshot?.prepared;
  // exact host terminal births must remain bound to the committed started attempt
  if (evidence === undefined || evidence.schema !== 'rac-stock-omx-host-attempt-retirement/v1'
      || snapshot === undefined || snapshot.gate !== 'started' || prepared === undefined
      || !isDeepStrictEqual(snapshot.attempt, owner.attempt) || !isDeepStrictEqual(snapshot.active, owner.active)
      || !isDeepStrictEqual(evidence.monitor, prepared.monitor)
      || !isDeepStrictEqual(evidence.namespaceInit, prepared.namespaceInit)
      || evidence.monitorState !== snapshot.monitorState || evidence.namespaceInitState !== snapshot.namespaceInitState
      || !['absent', 'reused'].includes(evidence.monitorState)
      || !['absent', 'reused'].includes(evidence.namespaceInitState)
      || !['pidfd-sigkill', 'already-terminal'].includes(evidence.monitorStop)
      || evidence.namespaceInitTerminal !== true) return false;
  return true;
}

// reduce one host attempt snapshot to exact same-boot terminal evidence
function containedExitEvidence(
  owner: StockOmxOwnerContainment,
  snapshot: StockOmxLaunchAttemptSnapshot,
  hostRetirement: StockOmxHostAttemptRetirementEvidence | undefined,
): StockOmxContainedExitEvidence | undefined {
  // incomplete, pre-start, live or cross-boot snapshots never authorize same-boot retirement
  if (snapshot.gate !== 'started' || snapshot.active === undefined
      || !isDeepStrictEqual(snapshot.attempt, owner.attempt) || !isDeepStrictEqual(snapshot.active, owner.active)
      || !['absent', 'reused'].includes(snapshot.monitorState ?? '')
      || !['absent', 'reused'].includes(snapshot.namespaceInitState ?? '')) return undefined;
  const hostTerminal = validHostAttemptRetirement(owner, hostRetirement);
  // hard-crash recovery needs either durable terminal evidence or the exact host retirement receipt
  if (snapshot.terminal === undefined && !hostTerminal) return undefined;
  return {
    attempt: structuredClone(snapshot.attempt), gate: 'started', active: structuredClone(snapshot.active),
    ...(snapshot.terminal === undefined ? {} : { terminal: structuredClone(snapshot.terminal) }),
    ...(hostTerminal ? { hostRetirement: structuredClone(hostRetirement) } : {}),
    monitorState: snapshot.monitorState as StockOmxContainedExitEvidence['monitorState'],
    namespaceInitState: snapshot.namespaceInitState as StockOmxContainedExitEvidence['namespaceInitState'],
  };
}

type StockOmxProcessBirthSample = Readonly<{
  pid: number;
  startTime: string;
  bootId: string;
  uid: number;
  processGroup: number;
  session: number;
}>;

// recognize only kernel absence errors while preserving permission and parse failures as ambiguity
function missingProcess(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ESRCH';
}

// read one exact pid birth without requiring its executable or cwd to remain accessible
async function captureProcessBirth(pid: number): Promise<StockOmxProcessBirthSample | undefined> {
  // only the two receipt-selected pids may reach procfs
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('stock OMX exit process selector is invalid');
  const directoryPath = `/proc/${pid}`;
  let directoryBefore: Awaited<ReturnType<typeof lstat>>;
  try {
    directoryBefore = await lstat(directoryPath);
  } catch (error) {
    // a missing exact pid is a terminal observation, not a generic procfs failure
    if (missingProcess(error)) return undefined;
    throw error;
  }
  let statHandle: Awaited<ReturnType<typeof open>> | undefined;
  let statusHandle: Awaited<ReturnType<typeof open>> | undefined;
  let bootHandle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    statHandle = await open(join(directoryPath, 'stat'), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    statusHandle = await open(join(directoryPath, 'status'), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    bootHandle = await open('/proc/sys/kernel/random/boot_id', fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const [statText, statusText, bootText] = await Promise.all([
      readBounded(statHandle), readBounded(statusHandle), readBounded(bootHandle),
    ]);
    const directoryAfter = await lstat(directoryPath);
    // a pid directory replacement during the read makes the outcome ambiguous
    if (directoryBefore.dev !== directoryAfter.dev || directoryBefore.ino !== directoryAfter.ino
        || directoryBefore.uid !== directoryAfter.uid || !directoryAfter.isDirectory()) {
      throw new Error('stock OMX exit process changed during capture');
    }
    const statValue = statText.toString('ascii');
    const openParen = statValue.indexOf('(');
    const closeParen = statValue.lastIndexOf(')');
    const fields = statValue.slice(closeParen + 2).trim().split(/\s+/u);
    const processGroup = Number(fields[2]);
    const session = Number(fields[3]);
    const startTime = fields[19];
    const uid = /^Uid:\s+(\d+)/mu.exec(statusText.toString('ascii'))?.[1];
    const bootId = bootText.toString('ascii').trim();
    // a complete boot-qualified process birth is mandatory even for a reused pid
    if (openParen < 0 || closeParen <= openParen || Number(statValue.slice(0, openParen).trim()) !== pid
        || startTime === undefined || !/^\d+$/u.test(startTime) || uid === undefined || !/^\d+$/u.test(uid)
        || !Number.isSafeInteger(processGroup) || processGroup <= 1
        || !Number.isSafeInteger(session) || session <= 1
        || !bootIdPattern.test(bootId) || directoryAfter.uid !== Number(uid)) {
      throw new Error('stock OMX exit process identity is unavailable');
    }
    return { pid, startTime, bootId, uid: Number(uid), processGroup, session };
  } catch (error) {
    // disappearance between directory and file reads remains an absent sample
    if (missingProcess(error)) return undefined;
    throw error;
  } finally {
    await Promise.all([statHandle?.close(), statusHandle?.close(), bootHandle?.close()]);
  }
}

// classify one persisted birth using two stable observations of only its exact pid
async function observeExitedProcess(
  expectedValue: StockOmxOwnerReceipt['wrapper'],
): Promise<StockOmxExitedProcessObservation> {
  const expected = decodeReceiptProcess(expectedValue);
  let first: StockOmxProcessBirthSample | undefined;
  let second: StockOmxProcessBirthSample | undefined;
  try {
    first = await captureProcessBirth(expected.pid);
    second = await captureProcessBirth(expected.pid);
  } catch {
    return { expected, state: 'ambiguous' };
  }
  // two absent snapshots prove that the selected numeric pid is currently vacant
  if (first === undefined && second === undefined) return { expected, state: 'absent' };
  // appearance, disappearance, or replacement inside the capture window is ambiguous
  if (first === undefined || second === undefined || !isDeepStrictEqual(first, second)) {
    return { expected, state: 'ambiguous', ...(second === undefined ? {} : { observed: {
      pid: second.pid, startTime: second.startTime, bootId: second.bootId, uid: second.uid,
    } }) };
  }
  const observed = { pid: first.pid, startTime: first.startTime, bootId: first.bootId, uid: first.uid };
  // the exact boot-qualified birth remains live even if it is a zombie awaiting reaping
  if (isDeepStrictEqual(observed, expected)) return { expected, state: 'alive', observed };
  // a uid-only difference could be a credential transition of the same process birth
  if (first.bootId === expected.bootId && first.startTime === expected.startTime) {
    return { expected, state: 'ambiguous', observed };
  }
  return { expected, state: 'reused', observed };
}

// read the current host boot identity through one bounded no-follow file handle
async function currentBootId(): Promise<string> {
  const handle = await open('/proc/sys/kernel/random/boot_id', fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const value = (await readBounded(handle)).toString('ascii').trim();
    // only the kernel UUID shape can fence a prior boot
    if (!bootIdPattern.test(value)) throw new Error('stock OMX host boot identity is invalid');
    return value;
  } finally {
    await handle.close();
  }
}

// census only births still attached to the exact old wrapper session or process group
async function captureWriterCensus(
  expectedBootId: string,
  selector: number,
): Promise<StockOmxWriterCensus> {
  // only the already verified session-leader pid can select a process census
  if (!bootIdPattern.test(expectedBootId) || !Number.isSafeInteger(selector) || selector <= 1) {
    return { state: 'ambiguous', expectedBootId, sessionId: selector, processGroupId: selector };
  }
  let beforeBoot: string;
  let afterBoot: string;
  try {
    beforeBoot = await currentBootId();
    afterBoot = await currentBootId();
  } catch {
    return { state: 'ambiguous', expectedBootId, sessionId: selector, processGroupId: selector };
  }
  // no process from the old boot can remain a writer after a stable boot change
  if (beforeBoot !== expectedBootId && beforeBoot === afterBoot) {
    return {
      state: 'boot-changed', expectedBootId, currentBootId: beforeBoot,
      sessionId: selector, processGroupId: selector,
    };
  }
  // a boot transition during capture cannot authorize retirement
  if (beforeBoot !== expectedBootId || afterBoot !== expectedBootId) {
    return { state: 'ambiguous', expectedBootId, currentBootId: afterBoot, sessionId: selector, processGroupId: selector };
  }
  const scan = async (): Promise<readonly StockOmxProcessBirthSample[]> => {
    const entries = (await readdir('/proc')).filter(name => /^\d+$/u.test(name));
    // a fixed ceiling prevents an unbounded host process-table walk
    if (entries.length > maxProcessCensusEntries) throw new Error('stock OMX writer census exceeded its bound');
    const matching: StockOmxProcessBirthSample[] = [];
    // read only public birth fields for each kernel process entry
    for (const name of entries) {
      const birth = await captureProcessBirth(Number(name));
      // vanished processes are irrelevant and unrelated births are never returned
      if (birth === undefined) continue;
      // all rows in one same-boot census must carry the frozen boot id
      if (birth.bootId !== expectedBootId) throw new Error('stock OMX writer census boot changed');
      // only the exact old session or process group can become evidence output
      if (birth.session === selector || birth.processGroup === selector) matching.push(birth);
    }
    return matching.sort((left, right) => left.pid - right.pid);
  };
  let first: readonly StockOmxProcessBirthSample[];
  let second: readonly StockOmxProcessBirthSample[];
  try {
    first = await scan();
    second = await scan();
    afterBoot = await currentBootId();
  } catch {
    return { state: 'ambiguous', expectedBootId, currentBootId: beforeBoot, sessionId: selector, processGroupId: selector };
  }
  // any same-session birth observed in either bounded pass remains a possible writer
  if (first.length > 0 || second.length > 0) {
    const unique = new Map<string, StockOmxProcessBirthSample>();
    // union both passes without emitting any unrelated process rows
    for (const birth of [...first, ...second]) unique.set(`${birth.pid}:${birth.startTime}:${birth.bootId}`, birth);
    return {
      state: 'remaining', expectedBootId, currentBootId: afterBoot,
      sessionId: selector, processGroupId: selector,
      remaining: [...unique.values()].sort((left, right) => left.pid - right.pid),
    };
  }
  // even a clear same-session census cannot exclude an escaped same-boot descendant
  return {
    state: afterBoot === expectedBootId ? 'clear' : 'ambiguous', expectedBootId,
    currentBootId: afterBoot, sessionId: selector, processGroupId: selector,
  };
}

// read all exact daily lifecycle files under one private root
async function readHistory(stateRoot: string, uid: number): Promise<readonly StockOmxHistoryEvent[]> {
  const logs = join(dirname(stateRoot), 'logs');
  const [canonical, metadata, entries] = await Promise.all([realpath(logs), lstat(logs), readdir(logs)]);
  // exact real log directory only
  if (canonical !== logs || !metadata.isDirectory() || metadata.isSymbolicLink() || metadata.uid !== uid
      || (metadata.mode & 0o022) !== 0) {
    throw new Error('stock OMX lifecycle directory is invalid');
  }
  const selected = entries.filter(name => historyNamePattern.test(name)).sort();
  const events: StockOmxHistoryEvent[] = [];
  // reject invalid utf-8 and preserve any bom for json validation
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let total = 0;
  // consume only exact daily log names
  for (const name of selected) {
    const evidence = await readFrozenFile(join(logs, name));
    // owned log files only
    if (evidence.final.uid !== uid || evidence.parent.uid !== uid || (evidence.parent.mode & 0o022) !== 0) {
      throw new Error('stock OMX lifecycle file identity is invalid');
    }
    total += evidence.raw.byteLength;
    // aggregate ceiling across all files
    if (total > maxEvidenceBytes) throw new Error('stock OMX lifecycle evidence exceeded its bound');
    let lines: string[];
    try {
      lines = decoder.decode(evidence.raw).split('\n');
    } catch {
      throw new Error('stock OMX lifecycle evidence is not JSONL');
    }
    // parse every complete json line
    for (const [index, raw] of lines.entries()) {
      // preserve the existing handling of empty lines
      if (raw === '') continue;
      let line = raw;
      // a crash can zero-fill the next record before later appends
      if (raw.startsWith('\0') && index > 0 && lines[index - 1] !== '') {
        line = raw.replace(/^\0+/u, '');
        // only the final zero-filled suffix can stand without a record
        if (line === '' && index === lines.length - 1) continue;
        // appended records must still begin and end at their normal boundaries
        if (!line.startsWith('{') || index === lines.length - 1) throw new Error('stock OMX lifecycle evidence is not JSONL');
      }
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        throw new Error('stock OMX lifecycle evidence is not JSONL');
      }
      // object records only
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('stock OMX lifecycle record is malformed');
      }
      const record = value as Partial<StockOmxHistoryEvent>;
      // retain only proof fields
      if (typeof record.event !== 'string') throw new Error('stock OMX lifecycle event is malformed');
      events.push({ event: record.event,
        ...(typeof record.session_id === 'string' ? { session_id: record.session_id } : {}),
        ...(typeof record.native_session_id === 'string' ? { native_session_id: record.native_session_id } : {}),
        ...(typeof record.pid === 'number' ? { pid: record.pid } : {}),
        ...(typeof record.timestamp === 'string' ? { timestamp: record.timestamp } : {}) });
    }
  }
  const [finalMetadata, finalEntries] = await Promise.all([lstat(logs), readdir(logs)]);
  // refuse directory replacement or entry races
  if (finalMetadata.dev !== metadata.dev || finalMetadata.ino !== metadata.ino
      || JSON.stringify(finalEntries.filter(name => historyNamePattern.test(name)).sort()) !== JSON.stringify(selected)) {
    throw new Error('stock OMX lifecycle directory changed during read');
  }
  return events;
}

// require one canonical owned directory
async function exactDirectory(path: string, uid: number): Promise<StockOmxFileIdentity> {
  const [canonical, metadata] = await Promise.all([realpath(path), lstat(path)]);
  // real owned directory only
  if (canonical !== path || !metadata.isDirectory() || metadata.isSymbolicLink() || metadata.uid !== uid
      || (metadata.mode & 0o022) !== 0) throw new Error('stock OMX directory identity is invalid');
  return fileIdentity(metadata);
}

// screen metadata workspaces without granting authority for a later launch
export async function captureStockOmxWorkspaceEligibility(workspace: string): Promise<{ eligible: boolean }> {
  const uid = process.getuid?.();
  // require an absolute selector under the actual host identity
  if (uid === undefined || typeof workspace !== 'string' || !isAbsolute(workspace)) return { eligible: false };
  try {
    await exactDirectory(workspace, uid);
    return { eligible: true };
  } catch {
    // expose no workspace path or filesystem details
    return { eligible: false };
  }
}

// capture pre-activation host owner evidence
export async function captureStockOmxOwnerBaseline(input: Readonly<{
  stateRoot: string;
  workspace: string;
  wrapperPid: number;
  childPid: number;
  uid?: number;
  containment?: StockOmxActiveContainmentInput;
}>): Promise<StockOmxOwnerHostBaseline> {
  const uid = input.uid ?? process.getuid?.();
  // explicit host uid only
  if (uid === undefined || !Number.isSafeInteger(uid) || uid < 0 || !isAbsolute(input.stateRoot)
      || !isAbsolute(input.workspace)) throw new Error('stock OMX host baseline is invalid');
  const [root, workspaceIdentity, before, wrapper, child, history] = await Promise.all([
    exactDirectory(input.stateRoot, uid), exactDirectory(input.workspace, uid),
    readOwnerFile(join(input.stateRoot, 'session.json')), captureProcess(input.wrapperPid),
    captureProcess(input.childPid), readHistory(input.stateRoot, uid),
  ]);
  // exact isolated wrapper session, direct child tree and workspace
  if (child.parentPid !== wrapper.pid || wrapper.pid === child.pid || !sameFile(wrapper.cwd, workspaceIdentity)
      || !sameFile(child.cwd, workspaceIdentity) || wrapper.processGroup !== wrapper.pid
      || wrapper.session !== wrapper.pid || child.session !== wrapper.session) {
    throw new Error('stock OMX process tree is invalid');
  }
  const containment = input.containment === undefined
    ? undefined
    : await captureActiveOwnerContainment(input.containment, wrapper, child);
  return { stateRoot: input.stateRoot, workspace: input.workspace, uid, root, workspaceIdentity,
    before, wrapper, child, ...(containment === undefined ? {} : { containment }), history };
}

// capture post-activation host owner evidence
export async function captureStockOmxOwnerObservation(
  baseline: StockOmxOwnerHostBaseline,
  threadId: string,
): Promise<StockOmxOwnerHostObservation> {
  // bounded exact native id only
  if (!nativeThreadIdPattern.test(threadId)) throw new Error('stock OMX native thread id is invalid');
  const [root, workspaceIdentity, after, sidecar, wrapper, child, history] = await Promise.all([
    exactDirectory(baseline.stateRoot, baseline.uid), exactDirectory(baseline.workspace, baseline.uid),
    readOwnerFile(join(baseline.stateRoot, 'session.json')),
    readOwnerFile(join(baseline.stateRoot, 'sessions', threadId, 'session-owner.json')),
    captureProcess(baseline.wrapper.pid), captureProcess(baseline.child.pid), readHistory(baseline.stateRoot, baseline.uid),
  ]);
  // directories and processes cannot change across the activation
  if (!sameFile(root, baseline.root) || !sameFile(workspaceIdentity, baseline.workspaceIdentity)
      || !sameProcess(wrapper, baseline.wrapper) || !sameProcess(child, baseline.child)) {
    throw new Error('stock OMX host evidence changed during activation');
  }
  const containment = baseline.containment === undefined
    ? undefined
    : await recaptureOwnerContainment(baseline.containment, wrapper, child);
  // a retained mapping cannot drift while its host births stay fixed
  if (containment !== undefined && !isDeepStrictEqual(containment, baseline.containment)) {
    throw new Error('stock OMX containment evidence changed during activation');
  }
  return { before: baseline.before, after, sidecar, wrapper, child,
    ...(containment === undefined ? {} : { containment }), history };
}

// capture current host evidence for one exact persisted owner without another bootstrap turn
export async function captureStockOmxRetainedOwnerObservation(
  expected: StockOmxRetainedOwnerExpectation,
): Promise<StockOmxRetainedOwnerObservation> {
  const receipt = decodeStockOmxOwnerReceipt(expected.receipt);
  // fixed absolute selectors and one exact persisted native thread only
  if (!isAbsolute(expected.stateRoot) || !isAbsolute(expected.workspace)
      || !Number.isSafeInteger(expected.uid) || expected.uid < 0
      || !nativeThreadIdPattern.test(receipt.threadId)) {
    throw new Error('stock OMX retained owner selector is invalid');
  }
  const [root, workspaceIdentity, pointer, sidecar, wrapper, child, history] = await Promise.all([
    exactDirectory(expected.stateRoot, expected.uid), exactDirectory(expected.workspace, expected.uid),
    readOwnerFile(join(expected.stateRoot, 'session.json')),
    readOwnerFile(join(expected.stateRoot, 'sessions', receipt.threadId, 'session-owner.json')),
    captureProcess(receipt.wrapper.pid), captureProcess(receipt.child.pid),
    readHistory(expected.stateRoot, expected.uid),
  ]);
  const containment = receipt.containment === undefined
    ? undefined
    : await recaptureOwnerContainment(receipt.containment, wrapper, child);
  return {
    stateRoot: expected.stateRoot, workspace: expected.workspace,
    root, workspaceIdentity, pointer, sidecar, wrapper, child,
    ...(containment === undefined ? {} : { containment }), history,
  };
}

// distinguish a removed pointer from a file that changed during capture
async function readExitedPointer(path: string): Promise<StockOmxFileEvidence<StockOmxSessionState> | null> {
  try {
    await lstat(path);
  } catch (error) {
    // only an absent directory entry can enter finalization recovery
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return await readOwnerFile(path);
}

// capture the wrapper's separate finalization history
async function readFinalizationHistory(path: string): Promise<StockOmxFileEvidence<string>> {
  const { raw, ...identity } = await readFrozenFile(path);
  return { ...identity, path, value: raw.toString('utf8') };
}

// capture stable owner evidence around exact old-birth exit observations
export async function captureStockOmxExitedOwnerObservation(
  expected: StockOmxExitedOwnerExpectation,
): Promise<StockOmxExitedOwnerObservation> {
  const receipt = decodeStockOmxOwnerReceipt(expected.receipt);
  // fixed generated-root selectors are mandatory before any procfs observation
  if (!isAbsolute(expected.rootPath) || !isAbsolute(expected.stateRoot) || !isAbsolute(expected.workspace)
      || expected.stateRoot !== join(expected.rootPath, '.omx', 'state')
      || !/^\d+$/u.test(expected.rootIdentity.device) || !/^\d+$/u.test(expected.rootIdentity.inode)
      || !Number.isSafeInteger(expected.rootIdentity.uid) || expected.rootIdentity.uid < 0
      || expected.uid !== expected.rootIdentity.uid || !nativeThreadIdPattern.test(receipt.threadId)) {
    throw new Error('stock OMX exited owner selector is invalid');
  }
  const sidecarPath = join(expected.stateRoot, 'sessions', receipt.threadId, 'session-owner.json');
  const pointerPath = join(expected.stateRoot, 'session.json');
  const finalizationPath = join(dirname(expected.stateRoot), 'logs', 'session-history.jsonl');
  const rootBefore = await exactDirectory(expected.rootPath, expected.uid);
  const stateRootBefore = await exactDirectory(expected.stateRoot, expected.uid);
  const workspaceBefore = await exactDirectory(expected.workspace, expected.uid);
  const pointerBefore = await readExitedPointer(pointerPath);
  const finalizationBefore = pointerBefore === null ? await readFinalizationHistory(finalizationPath) : undefined;
  const sidecarBefore = await readOwnerFile(sidecarPath);
  const historyBefore = await readHistory(expected.stateRoot, expected.uid);
  const wrapper = await observeExitedProcess(receipt.wrapper);
  const child = await observeExitedProcess(receipt.child);
  const census = await captureWriterCensus(receipt.wrapper.bootId, receipt.wrapper.pid);
  // a committed hard crash needs fresh host terminal evidence, never a new retirement signal
  const hostRetirement = expected.hostRetirement ?? (receipt.containment === undefined
    ? undefined : await observeStockOmxTerminalLaunchAttempt(receipt.containment.attempt).catch(() => undefined));
  const containment = receipt.containment === undefined
    ? undefined
    : containedExitEvidence(
      receipt.containment,
      await captureStockOmxLaunchAttemptSnapshot(receipt.containment.attempt),
      hostRetirement,
    );
  const historyAfter = await readHistory(expected.stateRoot, expected.uid);
  const sidecarAfter = await readOwnerFile(sidecarPath);
  const finalizationAfter = finalizationBefore === undefined ? undefined : await readFinalizationHistory(finalizationPath);
  const pointerAfter = await readExitedPointer(pointerPath);
  const workspaceAfter = await exactDirectory(expected.workspace, expected.uid);
  const stateRootAfter = await exactDirectory(expected.stateRoot, expected.uid);
  const rootAfter = await exactDirectory(expected.rootPath, expected.uid);
  return {
    rootBefore, rootAfter, stateRootBefore, stateRootAfter, workspaceBefore, workspaceAfter,
    pointerBefore, pointerAfter, sidecarBefore, sidecarAfter, historyBefore, historyAfter,
    wrapper, child, census, ...(containment === undefined ? {} : { containment }),
    ...(finalizationBefore === undefined || finalizationAfter === undefined ? {} : { finalizationBefore, finalizationAfter })
  };
}

// locate the current wrapper start after archived history
export function stockOmxHistoryBaseline(
  baseline: StockOmxOwnerHostBaseline,
): StockOmxOwnerExpectation['historyBaseline'] {
  const owner = baseline.before.value;
  const wrapperPid = baseline.containment?.wrapper.namespacePid ?? baseline.wrapper.pid;
  const matches = baseline.history.map((event, index) => ({ event, index })).filter(row =>
    row.event.event === 'session_start' && row.event.session_id === owner.session_id
    && row.event.pid === wrapperPid && row.event.timestamp === owner.started_at);
  // one current wrapper start only
  if (matches.length !== 1) throw new Error('stock OMX wrapper history start is missing or ambiguous');
  const length = matches[0]!.index;
  const prefix = baseline.history.slice(0, length);
  return {
    length,
    sessionStartCount: prefix.filter(event => event.event === 'session_start').length,
    reconciledCount: prefix.filter(event => event.event === 'session_start_reconciled').length,
    digest: createHash('sha256').update(JSON.stringify(prefix)).digest('hex'),
  };
}

// compare one frozen inode identity
function sameFile(left: StockOmxFileIdentity, right: StockOmxFileIdentity): boolean {
  return left.device === right.device && left.inode === right.inode && left.uid === right.uid
    && left.mode === right.mode && left.kind === right.kind;
}

// compare one immutable process birth and executable
function sameProcess(left: StockOmxProcessEvidence, right: StockOmxProcessEvidence): boolean {
  return left.pid === right.pid && left.startTime === right.startTime && left.bootId === right.bootId
    && left.uid === right.uid && left.parentPid === right.parentPid
    && left.processGroup === right.processGroup && left.session === right.session
    && sameFile(left.executable, right.executable) && sameFile(left.cwd, right.cwd);
}

// require a race-fenced owned regular file
function validFileEvidence<T>(evidence: StockOmxFileEvidence<T>, path: string, uid: number): boolean {
  // exact paths only
  if (!isAbsolute(path) || evidence.path !== path || evidence.canonicalPath !== path) return false;
  // one opened inode only
  if (!sameFile(evidence.frozen, evidence.opened) || !sameFile(evidence.opened, evidence.final)) return false;
  // owned regular file
  if (evidence.final.kind !== 'file' || evidence.final.uid !== uid || evidence.parent.kind !== 'directory'
      || evidence.parent.uid !== uid || (evidence.parent.mode & 0o022) !== 0) return false;
  return true;
}

// select the pid value written by stock hooks in the wrapper namespace
function wrapperEventPid(containment: StockOmxOwnerContainment | undefined, hostPid: number): number {
  return containment?.wrapper.namespacePid ?? hostPid;
}

// select the pid value written by stock native state in the child namespace
function childEventPid(containment: StockOmxOwnerContainment | undefined, hostPid: number): number {
  return containment?.child.namespacePid ?? hostPid;
}

// require one independently observed containment to bind the exact host process tree
function validOwnerContainment(
  expected: StockOmxOwnerContainment | undefined,
  observed: StockOmxOwnerContainment | undefined,
  wrapper: StockOmxProcessEvidence,
  child: StockOmxProcessEvidence,
  stateRoot: string,
): boolean {
  // legacy uncontained evidence remains valid only when neither side supplies a mapping
  if (expected === undefined || observed === undefined) return expected === undefined && observed === undefined;
  let normalized: StockOmxOwnerContainment;
  try {
    normalized = decodeOwnerContainment(expected, wrapper, child);
  } catch {
    return false;
  }
  const activeWrapper = normalized.active.wrapper;
  const init = normalized.active.prepared.namespaceInit;
  // durable containment, host births and namespace-local pids must form one exact topology
  return isDeepStrictEqual(normalized, observed)
    && normalized.active.prepared.gate.stateRoot === stateRoot
    && activeWrapper.pid === wrapper.pid && activeWrapper.startTime === wrapper.startTime
    && activeWrapper.bootId === wrapper.bootId && activeWrapper.uid === wrapper.uid
    && activeWrapper.parentPid === wrapper.parentPid
    && activeWrapper.processGroupId === wrapper.processGroup && activeWrapper.sessionId === wrapper.session
    && init.pid === wrapper.parentPid && init.bootId === wrapper.bootId && init.uid === wrapper.uid
    && child.parentPid === wrapper.pid
    && normalized.wrapper.namespacePid === 2 && normalized.child.namespacePid > 2;
}

// require one exact authoritative linux owner state
function validNativeState(state: StockOmxSessionState, expected: StockOmxOwnerExpectation): boolean {
  return state.session_id === expected.threadId && state.native_session_id === expected.threadId
    && state.owner_omx_session_id == null && state.launch_lineage_token == null
    && state.cwd === expected.workspace && state.state_root === join(expected.stateRoot, 'sessions', expected.threadId)
    && validNativeStartedAt(state.started_at)
    && state.pid === childEventPid(expected.containment, expected.child.pid)
    && state.platform === 'linux' && state.identity_schema_version === 2
    && state.process_identity.platform === 'linux' && state.process_identity.birth === expected.child.startTime;
}

// refuse evidence with one stable diagnostic code
function refusal(code: string): StockOmxOwnerVerification {
  return { ok: false, code };
}

// verify stock wrapper lineage, selected-thread owner, history and native stop receipts
export function verifyStockOmxOwnerEvidence(
  expected: StockOmxOwnerExpectation,
  observed: StockOmxOwnerObservation,
): StockOmxOwnerVerification {
  // bounded identifiers and paths
  if (![expected.ownerId, expected.turnId].every(value => sessionIdPattern.test(value) && value !== '.' && value !== '..')
      || !nativeThreadIdPattern.test(expected.threadId)
      || !isAbsolute(expected.workspace) || !isAbsolute(expected.stateRoot) || expected.uid < 0) return refusal('expectation_invalid');
  // wrapper and direct child remain the selected births
  if (!sameProcess(expected.wrapper, observed.wrapper) || !sameProcess(expected.child, observed.child)
      || expected.child.parentPid !== expected.wrapper.pid || expected.wrapper.pid === expected.child.pid
      || expected.wrapper.processGroup !== expected.wrapper.pid || expected.wrapper.session !== expected.wrapper.pid
      || expected.child.session !== expected.wrapper.session
      || expected.wrapper.uid !== expected.uid || expected.child.uid !== expected.uid
      || expected.wrapper.bootId !== expected.child.bootId
      || !sameFile(expected.wrapper.cwd, expected.child.cwd)) return refusal('process_identity_mismatch');
  // contained owners additionally require the exact independently recaptured namespace mapping
  if (!validOwnerContainment(expected.containment, observed.containment, expected.wrapper, expected.child, expected.stateRoot)) {
    return refusal('containment_identity_mismatch');
  }
  const wrapperPid = wrapperEventPid(expected.containment, expected.wrapper.pid);
  const childPid = childEventPid(expected.containment, expected.child.pid);
  const pointerPath = join(expected.stateRoot, 'session.json');
  const sidecarPath = join(expected.stateRoot, 'sessions', expected.threadId, 'session-owner.json');
  // race-fenced owner files only
  if (!validFileEvidence(observed.before, pointerPath, expected.uid)
      || !validFileEvidence(observed.after, pointerPath, expected.uid)
      || !validFileEvidence(observed.sidecar, sidecarPath, expected.uid)) return refusal('owner_file_identity_mismatch');
  const before = observed.before.value;
  const after = observed.after.value;
  const sidecar = observed.sidecar.value;
  const lineage = before.launch_lineage_token;
  // preserve wrapper canonical lineage across native reconciliation
  if (before.session_id !== expected.ownerId || before.native_session_id != null || before.owner_omx_session_id != null
      || typeof lineage !== 'string' || lineage.length === 0 || before.cwd !== expected.workspace
      || before.state_root !== expected.stateRoot || before.pid !== wrapperPid
      || before.platform !== 'linux' || before.identity_schema_version !== 2
      || before.process_identity.platform !== 'linux' || before.process_identity.birth !== expected.wrapper.startTime
      || after.session_id !== expected.ownerId || after.native_session_id !== expected.threadId
      || after.owner_omx_session_id != null || after.launch_lineage_token !== lineage
      || after.cwd !== expected.workspace || after.state_root !== expected.stateRoot
      || after.started_at !== before.started_at || after.pid !== childPid
      || after.platform !== 'linux' || after.identity_schema_version !== 2
      || after.process_identity.platform !== 'linux' || after.process_identity.birth !== expected.child.startTime) {
    return refusal('wrapper_lineage_mismatch');
  }
  // exact native sidecar only
  if (!validNativeState(sidecar, expected)) return refusal('native_sidecar_mismatch');
  const baseline = expected.historyBaseline;
  // append-only baseline only
  if (!Number.isSafeInteger(baseline.length) || baseline.length < 0 || observed.history.length < baseline.length) return refusal('history_baseline_invalid');
  const prefix = observed.history.slice(0, baseline.length);
  const appended = observed.history.slice(baseline.length);
  const previousStarts = prefix.filter(event => event.event === 'session_start').length;
  const previousReconciled = prefix.filter(event => event.event === 'session_start_reconciled').length;
  // exact archived baseline counts
  if (previousStarts !== baseline.sessionStartCount || previousReconciled !== baseline.reconciledCount
      || !/^[a-f0-9]{64}$/u.test(baseline.digest)
      || createHash('sha256').update(JSON.stringify(prefix)).digest('hex') !== baseline.digest) {
    return refusal('history_baseline_changed');
  }
  const startOffsets = appended.map((event, index) => ({ event, index })).filter(row => row.event.event === 'session_start');
  const reconciledOffsets = appended.map((event, index) => ({ event, index })).filter(row => row.event.event === 'session_start_reconciled');
  // one new owner transition only
  if (startOffsets.length !== 1 || reconciledOffsets.length !== 1) return refusal('history_transition_ambiguous');
  const start = startOffsets[0]!;
  const reconciled = reconciledOffsets[0]!;
  // exact ordered lifecycle pair
  if (start.index >= reconciled.index || start.event.session_id !== expected.ownerId
      || start.event.pid !== wrapperPid || start.event.timestamp !== before.started_at
      || reconciled.event.session_id !== expected.ownerId || reconciled.event.native_session_id !== expected.threadId
      || reconciled.event.pid !== childPid) return refusal('history_transition_mismatch');
  const activation = observed.activation;
  // native wire evidence is independent and mandatory
  if (activation.schema !== 'rac-stock-omx-activation/v1' || activation.threadId !== expected.threadId
      || activation.turnId !== expected.turnId || activation.sessionStartCompleted !== true
      || activation.stopperStopped !== true || activation.ordinaryPromptAdmissions !== 0
      || activation.operatorCallbacks !== 0 || typeof activation.restored !== 'boolean'
      || !Array.isArray(activation.compactionItemIds)
      || !['completed-empty', 'completed-native-compaction-only'].includes(activation.terminalTurn)
      || activation.compactionItemIds.some(value => !sessionIdPattern.test(value))
      || new Set(activation.compactionItemIds).size !== activation.compactionItemIds.length) {
    return refusal('activation_receipt_mismatch');
  }
  // restored histories alone may compact
  if ((!activation.restored && (activation.terminalTurn !== 'completed-empty' || activation.compactionItemIds.length !== 0))
      || (activation.terminalTurn === 'completed-native-compaction-only'
        && (!activation.restored || activation.compactionItemIds.length === 0))
      || (activation.terminalTurn === 'completed-empty' && activation.compactionItemIds.length !== 0)) {
    return refusal('activation_compaction_mismatch');
  }
  return { ok: true, receipt: {
    schema: 'rac-stock-omx-owner-evidence/v1', ownerId: expected.ownerId, threadId: expected.threadId,
    turnId: expected.turnId, nativeStartedAt: sidecar.started_at,
    wrapper: { pid: expected.wrapper.pid, startTime: expected.wrapper.startTime,
      bootId: expected.wrapper.bootId, uid: expected.wrapper.uid },
    child: { pid: expected.child.pid, startTime: expected.child.startTime,
      bootId: expected.child.bootId, uid: expected.child.uid },
    ...(expected.containment === undefined ? {} : { containment: structuredClone(expected.containment) }),
    lineageToken: lineage,
    history: { startIndex: baseline.length + start.index, reconciledIndex: baseline.length + reconciled.index },
  } };
}

// compare the persisted subset of one boot-qualified process identity
function sameRetainedProcess(
  retained: StockOmxOwnerReceipt['wrapper'],
  observed: StockOmxProcessEvidence,
): boolean {
  return retained.pid === observed.pid && retained.startTime === observed.startTime
    && retained.bootId === observed.bootId && retained.uid === observed.uid;
}

// keep the original activation pair and recognize later reconciliations of the same owner
function retainedHistoryReconciliationIndex(
  events: readonly StockOmxHistoryEvent[],
  receipt: StockOmxOwnerReceipt,
  startedAt: string,
  wrapperPid: number,
  childPid: number
): number | undefined {
  const { startIndex, reconciledIndex } = receipt.history;
  const start = events[startIndex];
  const original = events[reconciledIndex];
  // the persisted indices must still identify the exact wrapper start and native reconciliation
  if (start?.event !== 'session_start' || start.session_id !== receipt.ownerId
      || start.pid !== wrapperPid || start.timestamp !== startedAt
      || original?.event !== 'session_start_reconciled' || original.session_id !== receipt.ownerId
      || original.native_session_id !== receipt.threadId || original.pid !== childPid) return undefined;
  let latestIndex = reconciledIndex;
  let latestTimestamp = original.timestamp;
  // subsequent stock session starts may reconcile the existing owner without creating another owner
  for (const [index, event] of events.entries()) {
    // archived events from another wrapper may refer to the same native thread
    if (event.session_id !== receipt.ownerId || index === startIndex || index === reconciledIndex) continue;
    // a second wrapper start cannot belong to this activation
    if (event.event === 'session_start') return undefined;
    // other hook events do not change the owner
    if (event.event !== 'session_start_reconciled') continue;
    // reject a displaced activation, a conflicting thread or pid, and a replayed reconciliation
    if (index < reconciledIndex || event.native_session_id !== receipt.threadId || event.pid !== childPid
        || !validNativeStartedAt(latestTimestamp) || !validNativeStartedAt(event.timestamp)
        || event.timestamp <= latestTimestamp) return undefined;
    latestIndex = index;
    latestTimestamp = event.timestamp;
  }
  return latestIndex;
}

// refuse retained-owner evidence with one stable diagnostic code
function retainedRefusal(code: string): StockOmxRetainedOwnerVerification {
  return { ok: false, code };
}

// verify a persisted receipt against current files, processes, roots and indexed lifecycle events
export function verifyStockOmxRetainedOwnerEvidence(
  expected: StockOmxRetainedOwnerExpectation,
  observed: StockOmxRetainedOwnerObservation,
): StockOmxRetainedOwnerVerification {
  let receipt: StockOmxOwnerReceipt;
  try {
    receipt = decodeStockOmxOwnerReceipt(expected.receipt);
  } catch {
    return retainedRefusal('retained_expectation_invalid');
  }
  const history = receipt.history;
  // one exact persisted public receipt and fixed host selectors only
  if (!isAbsolute(expected.stateRoot) || !isAbsolute(expected.workspace)
      || !Number.isSafeInteger(expected.uid) || expected.uid < 0
      || observed.stateRoot !== expected.stateRoot || observed.workspace !== expected.workspace
      || !Number.isSafeInteger(history.startIndex) || history.startIndex < 0
      || !Number.isSafeInteger(history.reconciledIndex) || history.reconciledIndex < 0
      || history.startIndex >= history.reconciledIndex) {
    return retainedRefusal('retained_expectation_invalid');
  }
  // persisted process identities must be plausible linux births on one boot and uid
  if (!Number.isSafeInteger(receipt.wrapper.pid) || receipt.wrapper.pid <= 1
      || !Number.isSafeInteger(receipt.child.pid) || receipt.child.pid <= 1
      || receipt.wrapper.pid === receipt.child.pid
      || !/^\d+$/u.test(receipt.wrapper.startTime) || !/^\d+$/u.test(receipt.child.startTime)
      || !bootIdPattern.test(receipt.wrapper.bootId) || !bootIdPattern.test(receipt.child.bootId)
      || receipt.wrapper.bootId !== receipt.child.bootId
      || receipt.wrapper.uid !== expected.uid || receipt.child.uid !== expected.uid) {
    return retainedRefusal('retained_process_receipt_invalid');
  }
  // current wrapper and child must be those exact persisted births and direct process tree
  if (!sameRetainedProcess(receipt.wrapper, observed.wrapper)
      || !sameRetainedProcess(receipt.child, observed.child)
      || observed.child.parentPid !== observed.wrapper.pid
      || observed.wrapper.processGroup !== observed.wrapper.pid
      || observed.wrapper.session !== observed.wrapper.pid
      || observed.child.session !== observed.wrapper.session
      || !sameFile(observed.wrapper.cwd, observed.workspaceIdentity)
      || !sameFile(observed.child.cwd, observed.workspaceIdentity)) {
    return retainedRefusal('retained_process_identity_mismatch');
  }
  // retained containment must still be the same active durable attempt and kernel mapping
  if (!validOwnerContainment(receipt.containment, observed.containment, observed.wrapper, observed.child, expected.stateRoot)) {
    return retainedRefusal('retained_containment_identity_mismatch');
  }
  const wrapperPid = wrapperEventPid(receipt.containment, receipt.wrapper.pid);
  const childPid = childEventPid(receipt.containment, receipt.child.pid);
  // capture must have proven canonical owned root and workspace directories
  if (observed.root.kind !== 'directory' || observed.workspaceIdentity.kind !== 'directory'
      || observed.root.uid !== expected.uid || observed.workspaceIdentity.uid !== expected.uid
      || (observed.root.mode & 0o022) !== 0 || (observed.workspaceIdentity.mode & 0o022) !== 0) {
    return retainedRefusal('retained_directory_identity_mismatch');
  }
  const pointerPath = join(expected.stateRoot, 'session.json');
  const sidecarRoot = join(expected.stateRoot, 'sessions', receipt.threadId);
  const sidecarPath = join(sidecarRoot, 'session-owner.json');
  // current owner files must remain exact race-fenced paths
  if (!validFileEvidence(observed.pointer, pointerPath, expected.uid)
      || !validFileEvidence(observed.sidecar, sidecarPath, expected.uid)) {
    return retainedRefusal('retained_owner_file_identity_mismatch');
  }
  const pointer = observed.pointer.value;
  const sidecar = observed.sidecar.value;
  const nativeStartedAt = receipt.nativeStartedAt ?? pointer.started_at;
  // the current pointer must retain the persisted wrapper lineage and selected native owner
  if (pointer.session_id !== receipt.ownerId || pointer.native_session_id !== receipt.threadId
      || pointer.owner_omx_session_id != null || pointer.launch_lineage_token !== receipt.lineageToken
      || pointer.cwd !== expected.workspace || pointer.state_root !== expected.stateRoot
      || pointer.pid !== childPid || pointer.platform !== 'linux'
      || pointer.identity_schema_version !== 2 || pointer.process_identity.platform !== 'linux'
      || pointer.process_identity.birth !== receipt.child.startTime) {
    return retainedRefusal('retained_wrapper_lineage_mismatch');
  }
  // encode every fixed sidecar field mismatch without retaining any field value
  const sidecarMask = [
    sidecar.session_id !== receipt.threadId,
    sidecar.native_session_id !== receipt.threadId,
    sidecar.owner_omx_session_id != null,
    sidecar.launch_lineage_token != null,
    sidecar.cwd !== expected.workspace,
    sidecar.state_root !== sidecarRoot,
    sidecar.started_at !== nativeStartedAt,
    sidecar.pid !== childPid,
    sidecar.platform !== 'linux',
    sidecar.identity_schema_version !== 2,
    sidecar.process_identity.platform !== 'linux',
    sidecar.process_identity.birth !== receipt.child.startTime,
  ].reduce((mask, mismatch, index) => mask | (mismatch ? 1 << index : 0), 0);
  // the exact sidecar must identify the same current native thread and child birth
  if (sidecarMask !== 0) return retainedRefusal(`retained_native_sidecar_mask_${sidecarMask.toString(16)}`);
  // persisted lifecycle indices must still select the canonical ordered start and reconciliation
  if (history.reconciledIndex >= observed.history.length) return retainedRefusal('retained_history_index_invalid');
  // foreign or shifted lifecycle events cannot reattach a retained owner
  if (retainedHistoryReconciliationIndex(observed.history, receipt, pointer.started_at, wrapperPid, childPid) === undefined) {
    return retainedRefusal('retained_history_mismatch');
  }
  return { ok: true, receipt: structuredClone(receipt) };
}

// compare the public immutable portion of two boot-qualified process births
function sameReceiptProcess(
  left: StockOmxOwnerReceipt['wrapper'],
  right: StockOmxOwnerReceipt['wrapper'],
): boolean {
  return left.pid === right.pid && left.startTime === right.startTime
    && left.bootId === right.bootId && left.uid === right.uid;
}

// validate one old birth as absent or stably reused without promoting ambiguity
function verifiedExitState(
  expected: StockOmxOwnerReceipt['wrapper'],
  observed: StockOmxExitedProcessObservation,
): string | undefined {
  // the host response must carry the exact receipt-selected birth it inspected
  if (!sameReceiptProcess(expected, observed.expected)) return 'exit_process_selector_mismatch';
  // a live exact birth remains a possible writer and an ambiguous read proves nothing
  if (observed.state === 'alive') return 'exit_process_alive';
  if (observed.state === 'ambiguous') return 'exit_process_ambiguous';
  // a vacant pid has no replacement identity
  if (observed.state === 'absent') return observed.observed === undefined ? undefined : 'exit_process_ambiguous';
  const replacement = observed.observed;
  // pid reuse requires a complete stable replacement birth at the same numeric selector
  if (replacement === undefined || replacement.pid !== expected.pid
      || !/^\d+$/u.test(replacement.startTime) || !bootIdPattern.test(replacement.bootId)
      || !Number.isSafeInteger(replacement.uid) || replacement.uid < 0) return 'exit_process_ambiguous';
  // a uid transition alone does not prove that the old kernel birth exited
  if (replacement.bootId === expected.bootId && replacement.startTime === expected.startTime) {
    return 'exit_process_ambiguous';
  }
  return undefined;
}

// refuse exited-owner evidence with one stable diagnostic code
function exitedRefusal(code: string): StockOmxExitedOwnerVerification {
  return { ok: false, code };
}

// require one host-produced terminal snapshot to match the committed active attempt
function validContainedExitEvidence(
  owner: StockOmxOwnerContainment | undefined,
  evidence: StockOmxContainedExitEvidence | undefined,
): boolean {
  // uncontained owners have no namespace terminal evidence to validate
  if (owner === undefined || evidence === undefined) return owner === undefined && evidence === undefined;
  const row = evidence as Partial<StockOmxContainedExitEvidence>;
  const active = row.active as Partial<StockOmxActiveContainment> | undefined;
  const terminal = row.terminal as Partial<StockOmxContainmentExitProof> | undefined;
  const prepared = active?.prepared;
  // partial active evidence carries no retirement authority
  if (active === undefined || prepared === undefined) return false;
  const durableTerminal = terminal !== undefined
    && terminal.schema === 'rac-stock-omx-containment-exit/v1'
    && terminal.monitorExited === true && terminal.namespaceInitExited === true
    && terminal.remainingNamespaceProcesses === 0
    && isDeepStrictEqual(terminal.monitor, prepared.monitor)
    && isDeepStrictEqual(terminal.namespaceInit, prepared.namespaceInit);
  const hostTerminal = validHostAttemptRetirement(owner, row.hostRetirement);
  // only the exact started attempt and terminal namespace processes can exclude escaped descendants
  return row.gate === 'started'
    && isDeepStrictEqual(row.attempt, owner.attempt)
    && isDeepStrictEqual(active, owner.active)
    && (durableTerminal || hostTerminal)
    && (row.hostRetirement === undefined || hostTerminal)
    && ['absent', 'reused'].includes(row.monitorState ?? '')
    && ['absent', 'reused'].includes(row.namespaceInitState ?? '');
}

// match a stable wrapper history row to the exact lifecycle end
function finalizedHistoryIdentity(
  expected: StockOmxExitedOwnerExpectation,
  observed: StockOmxExitedOwnerObservation,
  receipt: StockOmxOwnerReceipt,
  startedAt: string,
  childPid: number,
  lastReconciliationIndex: number
): StockOmxFileIdentity | undefined {
  const { finalizationBefore: before, finalizationAfter: after, historyBefore } = observed;
  const path = join(dirname(expected.stateRoot), 'logs', 'session-history.jsonl');
  // require one unchanged private finalization file
  if (before === undefined || after === undefined || !validFileEvidence(before, path, expected.uid)
      || !validFileEvidence(after, path, expected.uid) || (before.final.mode & 0o022) !== 0
      || !sameFile(before.final, after.final) || !sameFile(before.parent, after.parent) || before.value !== after.value) return undefined;
  const ownerEvents = historyBefore.filter(event => event.session_id === receipt.ownerId);
  const ends = ownerEvents.filter(event => event.event === 'session_end');
  const end = ends[0];
  const endedAt = end?.timestamp;
  const terminalTime = Date.parse(endedAt ?? '');
  const startTime = Date.parse(startedAt);
  const lastReconciliationTime = Date.parse(historyBefore[lastReconciliationIndex]?.timestamp ?? '');
  // the unique end must follow the last exact reconciliation
  if (end === undefined || ends.length !== 1 || end.native_session_id !== receipt.threadId
      || historyBefore.indexOf(end) <= lastReconciliationIndex
      || !Number.isFinite(startTime) || !Number.isFinite(terminalTime) || terminalTime < startTime
      || Number.isFinite(lastReconciliationTime) && terminalTime < lastReconciliationTime
      || receipt.nativeStartedAt !== undefined && terminalTime < Date.parse(receipt.nativeStartedAt)) return undefined;
  let matches = 0;
  // validate each complete row and count only this owner
  for (const line of before.value.split('\n').filter(Boolean)) {
    let row: Record<string, unknown> | null;
    try { row = JSON.parse(line); } catch { return undefined; }
    // malformed history cannot authorize retirement
    if (row === null || typeof row !== 'object' || Array.isArray(row)) return undefined;
    // other finalized owners can remain in this history
    if (row.session_id !== receipt.ownerId) continue;
    // bind the finalization to the committed native child and unique end
    if (row.native_session_id !== receipt.threadId || row.cwd !== expected.workspace
        || row.pid !== childPid || row.started_at !== startedAt || row.ended_at !== endedAt) return undefined;
    matches += 1;
  }
  return matches === 1 ? before.final : undefined;
}

// verify the retained owner or the exact finalized exit
export function verifyStockOmxExitedOwnerEvidence(
  expected: StockOmxExitedOwnerExpectation,
  observed: StockOmxExitedOwnerObservation,
): StockOmxExitedOwnerVerification {
  let receipt: StockOmxOwnerReceipt;
  try {
    receipt = decodeStockOmxOwnerReceipt(expected.receipt);
  } catch {
    return exitedRefusal('exit_expectation_invalid');
  }
  // crash recovery is restricted to one exact store-generated root, state root and workspace
  if (!isAbsolute(expected.rootPath) || !isAbsolute(expected.stateRoot) || !isAbsolute(expected.workspace)
      || expected.stateRoot !== join(expected.rootPath, '.omx', 'state')
      || !/^\d+$/u.test(expected.rootIdentity.device) || !/^\d+$/u.test(expected.rootIdentity.inode)
      || !Number.isSafeInteger(expected.rootIdentity.uid) || expected.rootIdentity.uid < 0
      || expected.uid !== expected.rootIdentity.uid) return exitedRefusal('exit_expectation_invalid');
  const expectedRoot = expected.rootIdentity;
  // the persisted generated-root inode and all three directories must remain stable and private
  if (observed.rootBefore.device !== expectedRoot.device || observed.rootBefore.inode !== expectedRoot.inode
      || observed.rootBefore.uid !== expectedRoot.uid || observed.rootBefore.kind !== 'directory'
      || (observed.rootBefore.mode & 0o022) !== 0 || !sameFile(observed.rootBefore, observed.rootAfter)
      || observed.stateRootBefore.kind !== 'directory' || observed.stateRootBefore.uid !== expected.uid
      || (observed.stateRootBefore.mode & 0o022) !== 0
      || !sameFile(observed.stateRootBefore, observed.stateRootAfter)
      || observed.workspaceBefore.kind !== 'directory' || observed.workspaceBefore.uid !== expected.uid
      || (observed.workspaceBefore.mode & 0o022) !== 0
      || !sameFile(observed.workspaceBefore, observed.workspaceAfter)) {
    return exitedRefusal('exit_directory_identity_mismatch');
  }
  const pointerPath = join(expected.stateRoot, 'session.json');
  const sidecarRoot = join(expected.stateRoot, 'sessions', receipt.threadId);
  const sidecarPath = join(sidecarRoot, 'session-owner.json');
  const { pointerBefore, pointerAfter } = observed;
  // the retained native sidecar must remain unchanged around procfs capture
  if (!validFileEvidence(observed.sidecarBefore, sidecarPath, expected.uid)
      || !validFileEvidence(observed.sidecarAfter, sidecarPath, expected.uid)
      || !sameFile(observed.sidecarBefore.final, observed.sidecarAfter.final)
      || !isDeepStrictEqual(observed.sidecarBefore.value, observed.sidecarAfter.value)) {
    return exitedRefusal('exit_owner_files_changed');
  }
  // a pointer transition during capture provides neither form of evidence
  if (pointerBefore === null ? pointerAfter !== null
    : pointerAfter === null || !validFileEvidence(pointerBefore, pointerPath, expected.uid)
      || !validFileEvidence(pointerAfter, pointerPath, expected.uid)
      || !sameFile(pointerBefore.final, pointerAfter.final)
      || !isDeepStrictEqual(pointerBefore.value, pointerAfter.value)) {
    return exitedRefusal('exit_owner_files_changed');
  }
  const pointer = pointerBefore?.value;
  const sidecar = observed.sidecarBefore.value;
  const startedAt = pointer?.started_at ?? observed.historyBefore[receipt.history.startIndex]?.timestamp;
  const nativeStartedAt = receipt.nativeStartedAt ?? startedAt;
  const wrapperPid = wrapperEventPid(receipt.containment, receipt.wrapper.pid);
  const childPid = childEventPid(receipt.containment, receipt.child.pid);
  // the stale pointer must still be the exact committed wrapper lineage and selected native owner
  if (pointer !== undefined && (pointer.session_id !== receipt.ownerId || pointer.native_session_id !== receipt.threadId
      || pointer.owner_omx_session_id != null || pointer.launch_lineage_token !== receipt.lineageToken
      || pointer.cwd !== expected.workspace || pointer.state_root !== expected.stateRoot
      || pointer.pid !== childPid || pointer.platform !== 'linux'
      || pointer.identity_schema_version !== 2 || pointer.process_identity.platform !== 'linux'
      || pointer.process_identity.birth !== receipt.child.startTime)) {
    return exitedRefusal('exit_wrapper_lineage_mismatch');
  }
  // the retained sidecar must remain the same exact native owner and child birth
  if (sidecar.session_id !== receipt.threadId || sidecar.native_session_id !== receipt.threadId
      || sidecar.owner_omx_session_id != null || sidecar.launch_lineage_token != null
      || sidecar.cwd !== expected.workspace || sidecar.state_root !== sidecarRoot
      || sidecar.started_at !== nativeStartedAt || sidecar.pid !== childPid
      || sidecar.platform !== 'linux' || sidecar.identity_schema_version !== 2
      || sidecar.process_identity.platform !== 'linux'
      || sidecar.process_identity.birth !== receipt.child.startTime) {
    return exitedRefusal('exit_native_sidecar_mismatch');
  }
  // lifecycle history must remain byte-equivalent in meaning across both process observations
  if (!isDeepStrictEqual(observed.historyBefore, observed.historyAfter)
      || receipt.history.reconciledIndex >= observed.historyBefore.length) {
    return exitedRefusal('exit_history_changed');
  }
  const lastReconciliationIndex = startedAt === undefined ? undefined
    : retainedHistoryReconciliationIndex(observed.historyBefore, receipt, startedAt, wrapperPid, childPid);
  // the exact indexed activation pair remains required after the owner exits
  if (lastReconciliationIndex === undefined) {
    return exitedRefusal('exit_history_mismatch');
  }
  const wrapperExit = verifiedExitState(receipt.wrapper, observed.wrapper);
  const childExit = verifiedExitState(receipt.child, observed.child);
  // both formerly authoritative births must be independently absent or stably reused
  if (wrapperExit !== undefined) return exitedRefusal(`wrapper_${wrapperExit}`);
  if (childExit !== undefined) return exitedRefusal(`child_${childExit}`);
  const census = observed.census;
  // the census selector is the isolated wrapper session and process group proved at activation
  if (census === undefined || census.expectedBootId !== receipt.wrapper.bootId
      || census.sessionId !== receipt.wrapper.pid || census.processGroupId !== receipt.wrapper.pid) {
    return exitedRefusal('exit_writer_census_invalid');
  }
  const containedTerminal = receipt.containment !== undefined
    && validContainedExitEvidence(receipt.containment, observed.containment);
  // stale or foreign terminal evidence cannot accompany any successful retirement path
  if (observed.containment !== undefined && !containedTerminal) {
    return exitedRefusal('exit_containment_terminal_mismatch');
  }
  const finalizedHistory = pointerBefore === null && startedAt !== undefined && containedTerminal
    ? finalizedHistoryIdentity(expected, observed, receipt, startedAt, childPid, lastReconciliationIndex) : undefined;
  // a removed pointer requires independent finalization and contained terminal evidence
  if (pointerBefore === null && finalizedHistory === undefined) return exitedRefusal('exit_finalization_unproved');
  // any surviving same-session birth or census ambiguity leaves a possible writer
  if (census.state === 'remaining' && !containedTerminal) return exitedRefusal('exit_writer_census_remaining');
  if (census.state === 'ambiguous' && !containedTerminal) return exitedRefusal('exit_writer_census_ambiguous');
  // same-boot retirement additionally requires the exact terminal contained namespace
  if (census.state === 'clear' && !containedTerminal) {
    return exitedRefusal('exit_same_boot_writer_exclusion_unavailable');
  }
  // only a stable new boot rules out both attached and escaped descendants from the old boot
  if (!containedTerminal && census.state !== 'clear' && (census.state !== 'boot-changed' || census.currentBootId === undefined
      || !bootIdPattern.test(census.currentBootId) || census.currentBootId === receipt.wrapper.bootId
      || census.remaining !== undefined
      || observed.wrapper.state === 'reused' && observed.wrapper.observed?.bootId !== census.currentBootId
      || observed.child.state === 'reused' && observed.child.observed?.bootId !== census.currentBootId)) {
    return exitedRefusal('exit_writer_census_invalid');
  }
  return { ok: true, receipt: {
    schema: 'rac-stock-omx-verified-process-exit/v1', ownerId: receipt.ownerId,
    threadId: receipt.threadId, rootPath: expected.rootPath,
    rootIdentity: structuredClone(expected.rootIdentity),
    ...(pointerBefore === null
      ? { pointer: null, finalizedHistory: structuredClone(finalizedHistory!) }
      : { pointer: structuredClone(pointerBefore.final) }),
    sidecar: structuredClone(observed.sidecarBefore.final),
    wrapper: structuredClone(observed.wrapper), child: structuredClone(observed.child),
    census: structuredClone(census),
    ...(observed.containment === undefined ? {} : { containment: structuredClone(observed.containment) }),
    history: structuredClone(receipt.history),
  } };
}

// normalize one bounded file identity carried by a verified host receipt
function receiptFileIdentity(value: unknown, uid: number): StockOmxFileIdentity {
  const row = value as Partial<StockOmxFileIdentity> | null;
  // exit receipts retain only owned regular-file identities
  if (row === null || typeof row !== 'object' || typeof row.device !== 'string' || !/^\d+$/u.test(row.device)
      || typeof row.inode !== 'string' || !/^\d+$/u.test(row.inode)
      || row.uid !== uid || !Number.isSafeInteger(row.mode) || row.kind !== 'file') {
    throw new Error('stock OMX verified process-exit file identity is invalid');
  }
  return { device: row.device, inode: row.inode, uid, mode: row.mode as number, kind: row.kind };
}

// decode the detailed host receipt against the exact store and owner selectors
export function decodeStockOmxVerifiedProcessExitReceipt(
  value: unknown,
  expected: StockOmxExitedOwnerExpectation,
): StockOmxVerifiedProcessExitReceipt {
  const owner = decodeStockOmxOwnerReceipt(expected.receipt);
  const row = value as Partial<StockOmxVerifiedProcessExitReceipt> | null;
  // the receipt cannot redirect the owner, root inode, or indexed activation history
  if (row === null || typeof row !== 'object' || row.schema !== 'rac-stock-omx-verified-process-exit/v1'
      || row.ownerId !== owner.ownerId || row.threadId !== owner.threadId || row.rootPath !== expected.rootPath
      || !isDeepStrictEqual(row.rootIdentity, expected.rootIdentity)
      || !isDeepStrictEqual(row.history, owner.history) || row.wrapper === undefined || row.child === undefined
      || row.census === undefined) {
    throw new Error('stock OMX verified process-exit receipt is invalid');
  }
  const wrapperFailure = verifiedExitState(owner.wrapper, row.wrapper);
  const childFailure = verifiedExitState(owner.child, row.child);
  // both independent process results must be stable terminal observations
  if (wrapperFailure !== undefined || childFailure !== undefined) {
    throw new Error('stock OMX verified process-exit receipt is not terminal');
  }
  const census = row.census;
  const contained = row.containment;
  const commonCensus = census.expectedBootId === owner.wrapper.bootId
    && census.sessionId === owner.wrapper.pid && census.processGroupId === owner.wrapper.pid;
  const bootChanged = census.state === 'boot-changed' && census.currentBootId !== undefined
    && bootIdPattern.test(census.currentBootId) && census.currentBootId !== owner.wrapper.bootId
    && census.remaining === undefined
    && (row.wrapper.state !== 'reused' || row.wrapper.observed?.bootId === census.currentBootId)
    && (row.child.state !== 'reused' || row.child.observed?.bootId === census.currentBootId);
  const containedClear = census.state !== 'boot-changed' && owner.containment !== undefined
    && validContainedExitEvidence(owner.containment, contained);
  // transport accepts either the old boot fence or exact host-produced contained terminal proof
  if (!commonCensus || !bootChanged && !containedClear
      || contained !== undefined && !validContainedExitEvidence(owner.containment, contained)) {
    throw new Error('stock OMX verified process-exit writer census is invalid');
  }
  // only a contained terminal receipt can carry finalized history in place of a pointer
  if (row.pointer === null ? !containedClear || row.finalizedHistory === undefined : row.finalizedHistory !== undefined) {
    throw new Error('stock OMX verified process-exit finalization is invalid');
  }
  return {
    schema: row.schema, ownerId: row.ownerId, threadId: row.threadId, rootPath: row.rootPath,
    rootIdentity: structuredClone(expected.rootIdentity),
    ...(row.pointer === null
      ? { pointer: null, finalizedHistory: receiptFileIdentity(row.finalizedHistory, expected.uid) }
      : { pointer: receiptFileIdentity(row.pointer, expected.uid) }),
    sidecar: receiptFileIdentity(row.sidecar, expected.uid),
    wrapper: structuredClone(row.wrapper), child: structuredClone(row.child),
    census: structuredClone(census),
    ...(contained === undefined ? {} : { containment: structuredClone(contained) }),
    history: structuredClone(owner.history),
  };
}

// capture and reduce full host evidence before crossing the bounded host-runtime channel
export async function captureStockOmxVerifiedProcessExitReceipt(
  expected: StockOmxExitedOwnerExpectation,
): Promise<StockOmxVerifiedProcessExitReceipt> {
  const observed = await captureStockOmxExitedOwnerObservation(expected);
  const verified = verifyStockOmxExitedOwnerEvidence(expected, observed);
  // no refusal code is promoted into a success-shaped transport response
  if (!verified.ok) throw new Error('stock OMX verified process-exit capture was refused');
  return verified.receipt;
}
