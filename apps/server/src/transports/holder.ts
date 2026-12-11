/**
 * The holder (ADR 0016): runs one stdio child in its own tmux window and serves the child's stdio
 * on a Unix socket, so the child outlives the console. It never parses the child's lines.
 *
 *   node holder.js <socket> -- <program> [args...]
 *
 * The child's output lines are numbered from 0, and the latest `replayBytes` of them are kept
 * (8 MiB, or `RAC_HOLDER_REPLAY_BYTES`). A line either way longer than `maxLine` characters (64 Mi,
 * or `RAC_HOLDER_MAX_LINE`) is cut there, the rest of it dropped.
 * A client's first line says how many it has read, `{"from":<n>}`; the holder answers
 * `{"holder":1,"pid":<child pid>,"startTime":<linux start time>,"from":<m>,"dropped":<m - n>}`, where `m` is the first line it
 * still has, replays every kept line from there, then passes the child's lines on as they come.
 * Every later line from the client goes whole to the child's stdin. One client at a time: a new
 * connection replaces the old. The child's stderr is the window's, so it stays readable there
 * after the child exits; the holder then exits with its status, and never restarts it. The generic
 * relay never parses child lines. The contained stock route recognizes only one fixed Fork request
 * and its matching response so it can fsync causal receipts before native write or client delivery.
 *
 * The generic route uses only `node:` imports. The contained stock route dynamically loads its
 * reviewed helper closure before it creates sockets. Its protocol stays stable across deploys.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, readSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type { StockOmxActiveContainment, StockOmxContainment, StockOmxContainmentExitProof } from './stock-omx-containment.js';
import type { StockOmxForkRequestReceipt, StockOmxForkResultReceipt, StockOmxLaunchAttempt } from './stock-omx-launch-attempt.js';

const replayBytes = Number(process.env.RAC_HOLDER_REPLAY_BYTES) > 0 ? Number(process.env.RAC_HOLDER_REPLAY_BYTES) : 8 * 1024 * 1024;
const maxLine = Number(process.env.RAC_HOLDER_MAX_LINE) > 0 ? Number(process.env.RAC_HOLDER_MAX_LINE) : 64 * 1024 * 1024;
const [socketPath, ...launchArgs] = process.argv.slice(2);
type StockOmxHolder = Readonly<{ controlSocket: string; stateRoot: string; generation: string }>;
let stockOmxHolder: StockOmxHolder | undefined;
let containedDescriptor: string | undefined;
let separator: string | undefined;
let program: string | undefined;
let args: string[] = [];
// the stock-only lifecycle is an explicit launch mode; legacy argv remains unchanged
if (launchArgs[0] === '--stock-omx-holder') {
  const [flag, controlSocket, stateRoot, generation, stockSeparator, stockProgram, ...stockArgs] = launchArgs;
  // accept only one fixed local control descriptor and one normal child command
  if (flag === '--stock-omx-holder' && controlSocket !== undefined && stateRoot !== undefined
      && generation !== undefined && stockSeparator === '--' && stockProgram !== undefined
      && isAbsolute(controlSocket) && resolve(controlSocket) === controlSocket && Buffer.byteLength(controlSocket) <= 107
      && isAbsolute(stateRoot) && resolve(stateRoot) === stateRoot
      && /^[A-Za-z0-9._:-]{1,160}$/u.test(generation) && generation !== '.' && generation !== '..') {
    stockOmxHolder = { controlSocket, stateRoot, generation };
    separator = stockSeparator;
    program = stockProgram;
    args = stockArgs;
  }
} else if (launchArgs[0] === '--stock-omx-contained-holder') {
  const [flag, descriptor, ...surplus] = launchArgs;
  // the contained path accepts only one exact private descriptor coordinate
  if (flag === '--stock-omx-contained-holder' && descriptor !== undefined && surplus.length === 0
      && isAbsolute(descriptor) && resolve(descriptor) === descriptor) {
    containedDescriptor = descriptor;
    separator = '--';
    program = '[contained stock OMX]';
  }
} else {
  [separator, program, ...args] = launchArgs;
}
// malformed opt-in arguments never fall back to the generic holder
if (socketPath === undefined || separator !== '--' || program === undefined || !isAbsolute(socketPath)
    || resolve(socketPath) !== socketPath || stockOmxHolder?.controlSocket === socketPath) {
  process.stderr.write('usage: holder <socket> [--stock-omx-holder <control-socket> <state-root> <generation>] -- <program> [args...] | holder <socket> --stock-omx-contained-holder <descriptor>\n');
  process.exit(2);
}

let child: ChildProcess;
let childStdin: Writable;
let childStdout: Readable;
let childStartTime: string | undefined;
let reportedPid = 0;
let contained: StockOmxContainment | undefined;
let containedActive: StockOmxActiveContainment | undefined;
let containedExit: Promise<StockOmxContainmentExitProof> | undefined;
let containedAttempt: StockOmxLaunchAttempt | undefined;
let containedWorkspace: string | undefined;
let persistForkRequest: ((attempt: StockOmxLaunchAttempt, receipt: StockOmxForkRequestReceipt) => Promise<void>) | undefined;
let persistForkResult: ((attempt: StockOmxLaunchAttempt, receipt: StockOmxForkResultReceipt) => Promise<void>) | undefined;
let wrapperRetirementDiagnostic: 'codex_exit_code' | 'codex_exit_signal' | 'finalization_denied'
  | 'finalization_binding_lease' | 'finalization_cwd_identity' | 'finalization_directory_identity'
  | 'finalization_pointer_changed' | 'pointer_abort' | 'errno_enoent' | 'errno_eacces'
  | 'errno_eacces_proc' | 'errno_eacces_pointer' | 'errno_eacces_lock' | 'errno_eacces_history' | 'errno_eacces_logs'
  | 'errno_eacces_state' | 'errno_eacces_open' | 'errno_eacces_scandir' | 'errno_eacces_mkdir'
  | 'errno_eacces_unlink' | 'errno_eacces_rmdir' | 'errno_eacces_rename' | 'errno_eacces_realpath'
  | 'errno_eperm' | 'errno_eexist' | 'errno_enotempty' | 'errno_ebusy' | 'errno_eio'
  | 'main_error' | 'stderr_other' | undefined;
let wrapperEaccesTarget: 'private_state' | 'private_home' | 'private_workspace' | 'private_attempt'
  | 'private_state_root' | 'private_state_pointer' | 'private_state_lock' | 'private_state_hud' | 'private_state_sidecar'
  | 'private_state_other' | 'private_temp' | 'stock_wrapper' | 'stock_codex' | 'stock_node'
  | 'readonly_stock' | 'proc' | 'unknown' = 'unknown';
let wrapperEaccesAccess: 'missing' | 'link' | 'foreign' | 'noread' | 'read' | 'rx' | 'na' = 'na';
let wrapperEaccesOperation: 'open' | 'fstat' | 'lstat' | 'stat' | 'scandir' | 'realpath' | 'unlink'
  | 'mkdir' | 'rmdir' | 'rename' | 'access' | 'cwd' | 'spawn' | 'other' = 'other';
let wrapperEaccesShape = 0;
let wrapperEaccesTiming: 'pre_eof' | 'post_eof' = 'pre_eof';
// initialize either the unchanged direct child or the exact blocked namespace path
if (containedDescriptor === undefined) {
  child = spawn(program, args, { stdio: ['pipe', 'pipe', 'inherit'], ...(stockOmxHolder === undefined ? {} : { detached: true }) });
  if (child.stdin === null || child.stdout === null) throw new Error('holder child pipes are unavailable');
  childStdin = child.stdin;
  childStdout = child.stdout;
  reportedPid = child.pid ?? 0;
  // capture one immutable linux process lifetime before any client attaches
  childStartTime = (() => {
    // a missing pid cannot establish a native process lifetime
    if (child.pid === undefined) return undefined;
    // read one exact live proc record
    const read = (): string | undefined => {
      let value: string;
      try { value = readFileSync(`/proc/${child.pid}/stat`, 'utf8'); } catch { return undefined; }
      const open = value.indexOf('(');
      const close = value.lastIndexOf(')');
      // reject malformed, replaced or exited process records
      if (open < 0 || close <= open || Number(value.slice(0, open).trim()) !== child.pid) return undefined;
      const fields = value.slice(close + 2).trim().split(/\s+/u);
      const startTime = fields[19];
      return startTime !== undefined && /^\d+$/u.test(startTime) && fields[0] !== 'Z' && fields[0] !== 'X' ? startTime : undefined;
    };
    const before = read();
    const after = read();
    return before !== undefined && before === after ? before : undefined;
  })();
} else {
  const { readStockOmxContainedHolderLaunchDescriptor } = await import('./stock-omx-holder-control.js');
  const attemptModule = await import('./stock-omx-launch-attempt.js');
  const { prepareStockOmxContainment } = await import('./stock-omx-containment.js');
  const descriptor = await readStockOmxContainedHolderLaunchDescriptor(containedDescriptor);
  const attempt = await attemptModule.openStockOmxLaunchAttempt(descriptor.attemptDirectory);
  // the descriptor and durable reservation must select one state root and holder endpoint
  if (descriptor.spec.stockOmx.stateRoot !== attempt.endpoint.stateRoot || attempt.endpoint.socket === socketPath) {
    throw new Error('stock OMX contained holder attempt differs');
  }
  stockOmxHolder = {
    controlSocket: attempt.endpoint.socket,
    stateRoot: attempt.endpoint.stateRoot,
    generation: attempt.endpoint.generation,
  };
  containedAttempt = attempt;
  containedWorkspace = descriptor.workingDirectory;
  persistForkRequest = attemptModule.persistStockOmxForkRequest;
  persistForkResult = attemptModule.persistStockOmxForkResult;
  program = descriptor.spec.stockOmx.wrapperProgram;
  contained = await prepareStockOmxContainment(descriptor.spec, async () => undefined, {
    workingDirectory: descriptor.workingDirectory, attempt,
  });
  containedActive = await contained.release();
  child = contained.process;
  childStdin = contained.stdin;
  childStdout = contained.stdout;
  let stderrTail = '';
  // classify only reviewed wrapper lifecycle failures while forwarding original stderr unchanged
  contained.stderr.on('data', (chunk: Buffer | string) => {
    stderrTail = `${stderrTail}${chunk.toString()}`.slice(-8_192);
    const errorIndex = stderrTail.lastIndexOf('Error:');
    const mainErrorTail = errorIndex < 0 ? '' : stderrTail.slice(errorIndex);
    // reduce an EACCES path to one configured coordinate class without retaining its bytes
    if (/\bEACCES\b/u.test(mainErrorTail)) {
      // the one-way retirement flag separates an activation error from an EOF-shutdown error
      wrapperEaccesTiming = retiring ? 'post_eof' : 'pre_eof';
      // Node's first error line owns the failed operation and path; later absolute stack paths are never targets
      const failureLine = mainErrorTail.split('\n', 1)[0] ?? '';
      const standard = /\bEACCES: permission denied, ([a-z_]+)(?: ['"]([^'"\n]+)['"])?/u.exec(failureLine);
      const spawn = /\bspawn(?:Sync)?\b.*\bEACCES\b/u.test(failureLine);
      const operation = spawn ? 'spawn' : standard?.[1] === 'uv_cwd' ? 'cwd' : standard?.[1]
        ?? (/\bfstat\b/u.test(failureLine) ? 'fstat' : /\blstat\b/u.test(failureLine) ? 'lstat'
          : /\brealpath\b/u.test(failureLine) ? 'realpath' : /\bscandir\b/u.test(failureLine) ? 'scandir'
            : /\bopen\b/u.test(failureLine) ? 'open' : /\bstat\b/u.test(failureLine) ? 'stat'
              : /\baccess\b/u.test(failureLine) ? 'access' : /\buv_cwd\b/u.test(failureLine) ? 'cwd'
                : undefined);
      if (operation !== undefined && ['open', 'fstat', 'lstat', 'stat', 'scandir', 'realpath', 'unlink', 'mkdir', 'rmdir', 'rename', 'access', 'cwd', 'spawn'].includes(operation)) {
        wrapperEaccesOperation = operation as typeof wrapperEaccesOperation;
      }
      const pointerPath = join(descriptor.spec.stockOmx.stateRoot, 'session.json');
      const environment = descriptor.spec.env;
      const knownTargets = [pointerPath, descriptor.spec.stockOmx.stateRoot, descriptor.spec.stockOmx.wrapperProgram,
        descriptor.spec.stockOmx.codexProgram, descriptor.spec.stockOmx.omxRoot, descriptor.workingDirectory,
        descriptor.attemptDirectory, environment.HOME, environment.CODEX_HOME, environment.XDG_CONFIG_HOME,
        environment.XDG_CACHE_HOME, environment.XDG_DATA_HOME, environment.XDG_STATE_HOME, environment.XDG_RUNTIME_DIR,
        environment.TMPDIR].filter((candidate): candidate is string => candidate !== undefined && isAbsolute(candidate));
      const procTarget = /\/proc\/\d+\/(?:stat|status|cmdline)\b/u.exec(failureLine)?.[0];
      const spawnTarget = /\bspawn(?:Sync)? ([^\s]+) EACCES\b/u.exec(failureLine)?.[1];
      const rawTarget = standard?.[2] ?? knownTargets.find(candidate => failureLine.includes(candidate)) ?? procTarget ?? spawnTarget;
      const target = rawTarget !== undefined && isAbsolute(rawTarget) && resolve(rawTarget) === rawTarget ? rawTarget : undefined;
      // the fixed syntax mask distinguishes unparsed errno forms without retaining message bytes
      wrapperEaccesShape = (/^Error:/u.test(failureLine) ? 1 : 0) | (/\bEACCES:/u.test(failureLine) ? 2 : 0)
        | (/permission denied/iu.test(failureLine) ? 4 : 0) | (failureLine.includes("'") ? 8 : 0)
        | (failureLine.includes('"') ? 16 : 0) | (failureLine.includes('/') ? 32 : 0)
        | (failureLine.includes(',') ? 64 : 0) | (/\b(?:spawnSync|uv_cwd)\b/u.test(failureLine) ? 128 : 0);
      const within = (candidate: string | undefined, root: string | undefined): boolean => candidate !== undefined
        && root !== undefined && isAbsolute(root) && (candidate === root || candidate.startsWith(`${root}/`));
      // writable roots are classified before stock binaries in case a staged executable is private
      if (within(target, descriptor.spec.stockOmx.stateRoot)) {
        const relativeTarget = target === undefined ? '' : target.slice(descriptor.spec.stockOmx.stateRoot.length).replace(/^\//u, '');
        // distinguish only reviewed state roles, never a generated id or filename
        if (relativeTarget === '') wrapperEaccesTarget = 'private_state_root';
        else if (relativeTarget === 'session.json') wrapperEaccesTarget = 'private_state_pointer';
        else if (relativeTarget.startsWith('session.json.lock')) wrapperEaccesTarget = 'private_state_lock';
        else if (relativeTarget === 'hud-state.json') wrapperEaccesTarget = 'private_state_hud';
        else if (relativeTarget.startsWith('sessions/')) wrapperEaccesTarget = 'private_state_sidecar';
        else wrapperEaccesTarget = 'private_state_other';
      }
      else if (within(target, descriptor.spec.stockOmx.omxRoot)) wrapperEaccesTarget = 'private_state';
      else if (target?.startsWith('/proc/')) wrapperEaccesTarget = 'proc';
      else if (within(target, environment.HOME) || within(target, environment.CODEX_HOME)
          || within(target, environment.XDG_CONFIG_HOME) || within(target, environment.XDG_CACHE_HOME)
          || within(target, environment.XDG_DATA_HOME) || within(target, environment.XDG_STATE_HOME)
          || within(target, environment.XDG_RUNTIME_DIR)) wrapperEaccesTarget = 'private_home';
      else if (within(target, descriptor.workingDirectory)) wrapperEaccesTarget = 'private_workspace';
      else if (within(target, descriptor.attemptDirectory)) wrapperEaccesTarget = 'private_attempt';
      else if (within(target, environment.TMPDIR)) wrapperEaccesTarget = 'private_temp';
      else if (target === descriptor.spec.stockOmx.wrapperProgram) wrapperEaccesTarget = 'stock_wrapper';
      else if (target === descriptor.spec.stockOmx.codexProgram) wrapperEaccesTarget = 'stock_codex';
      else if (target === join(dirname(descriptor.spec.stockOmx.codexProgram), 'node')) wrapperEaccesTarget = 'stock_node';
      else if (within(target, dirname(descriptor.spec.stockOmx.wrapperProgram))
          || within(target, dirname(descriptor.spec.stockOmx.codexProgram))) wrapperEaccesTarget = 'readonly_stock';
      else wrapperEaccesTarget = 'unknown';
      try {
        const metadata = target === undefined ? undefined : lstatSync(target);
        const owner = containedActive?.wrapper.uid ?? process.getuid?.();
        // retain only the access relationship needed to repair an RAC-owned private coordinate
        if (metadata === undefined) wrapperEaccesAccess = 'na';
        else if (metadata.isSymbolicLink()) wrapperEaccesAccess = 'link';
        else if (owner === undefined || metadata.uid !== owner) wrapperEaccesAccess = 'foreign';
        else if ((metadata.mode & 0o400) === 0) wrapperEaccesAccess = 'noread';
        else wrapperEaccesAccess = (metadata.mode & 0o100) === 0 ? 'read' : 'rx';
      } catch (error) {
        wrapperEaccesAccess = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'na';
      }
    }
    // finalization failures take precedence over the native process exit symptom
    if (/binding-lease-closed/u.test(stderrTail)) wrapperRetirementDiagnostic = 'finalization_binding_lease';
    else if (/cwd-identity-mismatch/u.test(stderrTail)) wrapperRetirementDiagnostic = 'finalization_cwd_identity';
    else if (/(?:retained-)?directory-identity-mismatch/u.test(stderrTail)) wrapperRetirementDiagnostic = 'finalization_directory_identity';
    else if (/pointer-changed-before-consume/u.test(stderrTail)) wrapperRetirementDiagnostic = 'finalization_pointer_changed';
    else if (/bound session finalization denied/u.test(stderrTail)) wrapperRetirementDiagnostic = 'finalization_denied';
    else if (/session[_ ]pointer/iu.test(stderrTail)) wrapperRetirementDiagnostic = 'pointer_abort';
    else if (/\bENOENT\b/u.test(mainErrorTail)) wrapperRetirementDiagnostic = 'errno_enoent';
    else if (/\bEACCES\b/u.test(mainErrorTail) && /\/proc\//u.test(mainErrorTail)) wrapperRetirementDiagnostic = 'errno_eacces_proc';
    else if (/\bEACCES\b/u.test(mainErrorTail) && /session\.json\.lock/u.test(mainErrorTail)) wrapperRetirementDiagnostic = 'errno_eacces_lock';
    else if (/\bEACCES\b/u.test(mainErrorTail) && /session-history\.jsonl/u.test(mainErrorTail)) wrapperRetirementDiagnostic = 'errno_eacces_history';
    else if (/\bEACCES\b/u.test(mainErrorTail) && /session\.json/u.test(mainErrorTail)) wrapperRetirementDiagnostic = 'errno_eacces_pointer';
    else if (/\bEACCES\b/u.test(mainErrorTail) && /\.omx\/logs/u.test(mainErrorTail)) wrapperRetirementDiagnostic = 'errno_eacces_logs';
    else if (/\bEACCES\b/u.test(mainErrorTail) && /\.omx\/state(?:['"\s]|$)/u.test(mainErrorTail)) wrapperRetirementDiagnostic = 'errno_eacces_state';
    else if (/\bEACCES\b[^\n]*permission denied, open\b/u.test(mainErrorTail)) wrapperRetirementDiagnostic = 'errno_eacces_open';
    else if (/\bEACCES\b[^\n]*permission denied, scandir\b/u.test(mainErrorTail)) wrapperRetirementDiagnostic = 'errno_eacces_scandir';
    else if (/\bEACCES\b[^\n]*permission denied, mkdir\b/u.test(mainErrorTail)) wrapperRetirementDiagnostic = 'errno_eacces_mkdir';
    else if (/\bEACCES\b[^\n]*permission denied, unlink\b/u.test(mainErrorTail)) wrapperRetirementDiagnostic = 'errno_eacces_unlink';
    else if (/\bEACCES\b[^\n]*permission denied, rmdir\b/u.test(mainErrorTail)) wrapperRetirementDiagnostic = 'errno_eacces_rmdir';
    else if (/\bEACCES\b[^\n]*permission denied, rename\b/u.test(mainErrorTail)) wrapperRetirementDiagnostic = 'errno_eacces_rename';
    else if (/\bEACCES\b[^\n]*permission denied, realpath\b/u.test(mainErrorTail)) wrapperRetirementDiagnostic = 'errno_eacces_realpath';
    else if (/\bEACCES\b/u.test(mainErrorTail)) wrapperRetirementDiagnostic = 'errno_eacces';
    else if (/\bEPERM\b/u.test(mainErrorTail)) wrapperRetirementDiagnostic = 'errno_eperm';
    else if (/\bEEXIST\b/u.test(mainErrorTail)) wrapperRetirementDiagnostic = 'errno_eexist';
    else if (/\bENOTEMPTY\b/u.test(mainErrorTail)) wrapperRetirementDiagnostic = 'errno_enotempty';
    else if (/\bEBUSY\b/u.test(mainErrorTail)) wrapperRetirementDiagnostic = 'errno_ebusy';
    else if (/\bEIO\b/u.test(mainErrorTail)) wrapperRetirementDiagnostic = 'errno_eio';
    else if (/Error:/u.test(stderrTail)) wrapperRetirementDiagnostic = 'main_error';
    else if ((wrapperRetirementDiagnostic === undefined || wrapperRetirementDiagnostic === 'stderr_other')
        && /\[omx\] codex exited due to signal/u.test(stderrTail)) wrapperRetirementDiagnostic = 'codex_exit_signal';
    else if ((wrapperRetirementDiagnostic === undefined || wrapperRetirementDiagnostic === 'stderr_other')
        && /\[omx\] codex exited with code/u.test(stderrTail)) wrapperRetirementDiagnostic = 'codex_exit_code';
    else if (wrapperRetirementDiagnostic === undefined) wrapperRetirementDiagnostic = 'stderr_other';
  });
  contained.stderr.pipe(process.stderr, { end: false });
  reportedPid = containedActive.wrapper.pid;
  childStartTime = containedActive.wrapper.startTime;
}
type PublicProcessIdentity = Readonly<{ pid: number; startTime: string; bootId: string; uid: number }>;
type ProcessBirth = Readonly<PublicProcessIdentity & { parentPid: number; processGroup: number; session: number }>;
type SocketIdentity = Readonly<{ device: bigint; inode: bigint }>;
type RetireRequest = Readonly<{
  schema: 'rac-stock-omx-holder-retire/v1';
  action: 'retire';
  generation: string;
  stateRoot: string;
  ownerId: string;
  wrapper: PublicProcessIdentity;
  child: PublicProcessIdentity;
}>;
const bootId = (() => {
  try { return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { return undefined; }
})();
const maximumLifecycleBytes = 1024 * 1024;
const retirementSettleMs = 15_000;

// read one exact live Linux birth with its current direct parent
const processBirth = (pid: number): ProcessBirth | undefined => {
  let stat: string;
  let status: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    status = readFileSync(`/proc/${pid}/status`, 'utf8');
  } catch { return undefined; }
  const open = stat.indexOf('(');
  const close = stat.lastIndexOf(')');
  // malformed, zombie, or replaced proc rows cannot identify a live owner
  if (bootId === undefined || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(bootId)
      || open < 0 || close <= open || Number(stat.slice(0, open).trim()) !== pid) return undefined;
  const fields = stat.slice(close + 2).trim().split(/\s+/u);
  const uid = /^Uid:\s+(\d+)/mu.exec(status)?.[1];
  // Linux stat fields after comm begin with state, ppid, pgrp, session and later starttime at index 19
  if ((fields[0] === 'Z' || fields[0] === 'X') || !/^\d+$/u.test(fields[1] ?? '')
      || !/^\d+$/u.test(fields[2] ?? '') || !/^\d+$/u.test(fields[3] ?? '')
      || !/^\d+$/u.test(fields[19] ?? '') || uid === undefined || !/^\d+$/u.test(uid)) return undefined;
  return {
    pid, startTime: fields[19]!, bootId, uid: Number(uid), parentPid: Number(fields[1]),
    processGroup: Number(fields[2]), session: Number(fields[3]),
  };
};

// compare one retained public identity to an observed immutable birth
const sameBirth = (expected: PublicProcessIdentity, observed: ProcessBirth | undefined): boolean => observed !== undefined
  && expected.pid === observed.pid && expected.startTime === observed.startTime
  && expected.bootId === observed.bootId && expected.uid === observed.uid;

// read the kernel's direct-child list for one exact process
const childPids = (pid: number): number[] => {
  let raw: string;
  try { raw = readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim(); } catch { return []; }
  // an empty child list is the common settled case
  if (raw === '') return [];
  return raw.split(/\s+/u).flatMap(value => /^\d+$/u.test(value) ? [Number(value)] : []);
};

// extend the observed owned tree while the wrapper still supplies parent authority
const observeDescendants = (root: ProcessBirth, observed: Map<string, ProcessBirth>): void => {
  const queue = [root];
  const visited = new Set<number>();
  // every accepted edge is rechecked against the child's live parent field
  while (queue.length > 0) {
    const parent = queue.shift()!;
    // process cycles and repeated kernel rows cannot expand the walk
    if (visited.has(parent.pid)) continue;
    visited.add(parent.pid);
    for (const pid of childPids(parent.pid)) {
      const birth = processBirth(pid);
      // only a stable direct edge belongs to this holder's observed tree
      if (birth === undefined || birth.parentPid !== parent.pid) continue;
      observed.set(`${birth.pid}:${birth.startTime}`, birth);
      queue.push(birth);
    }
  }
};

// capture every process still inside the stock wrapper's isolated kernel session
const observeSession = (session: number, wrapperPid: number, observed: Map<string, ProcessBirth>): void => {
  let names: string[];
  try { names = readdirSync('/proc'); } catch { return; }
  // the numeric proc entries are bounded by the host's live process table
  for (const name of names) {
    // non-process proc entries carry no birth identity
    if (!/^\d+$/u.test(name)) continue;
    const birth = processBirth(Number(name));
    // the wrapper itself is proved separately from its descendants
    if (birth === undefined || birth.pid === wrapperPid || birth.session !== session) continue;
    observed.set(`${birth.pid}:${birth.startTime}`, birth);
  }
};

// test whether one captured birth is still the same live process
const birthIsLive = (birth: ProcessBirth): boolean => sameBirth(birth, processBirth(birth.pid));

// capture a socket inode so cleanup cannot unlink a replacement path
const socketIdentity = (path: string): SocketIdentity | undefined => {
  try {
    const value = lstatSync(path, { bigint: true });
    return value.isSocket() && !value.isSymbolicLink() ? { device: value.dev, inode: value.ino } : undefined;
  } catch { return undefined; }
};

// remove only the Unix socket inode created by this holder generation
const removeOwnedSocket = (path: string, identity: SocketIdentity | undefined): void => {
  // an absent or replaced path is preserved
  if (identity === undefined) return;
  const current = socketIdentity(path);
  // only the frozen socket inode is owned by this holder
  if (current?.device !== identity.device || current.inode !== identity.inode) return;
  try { rmSync(path); } catch { /* another observer may have removed the exact socket */ }
};

// read one bounded no-follow lifecycle file without accepting a changing inode
const readLifecycleFile = (path: string, remaining: number): string | undefined => {
  let before: ReturnType<typeof lstatSync>;
  try { before = lstatSync(path); } catch { return undefined; }
  // lifecycle evidence is a regular owned file inside the fixed aggregate ceiling
  if (!before.isFile() || before.isSymbolicLink() || before.size < 0 || before.size > remaining
      || (process.getuid?.() !== undefined && before.uid !== process.getuid?.())) return undefined;
  let descriptor: number;
  try { descriptor = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW); } catch { return undefined; }
  try {
    const opened = fstatSync(descriptor);
    // the opened file must remain the selected frozen inode
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) return undefined;
    const output = Buffer.alloc(opened.size);
    let offset = 0;
    // fill exactly the frozen file length
    while (offset < output.length) {
      const count = readSync(descriptor, output, offset, output.length - offset, offset);
      // early EOF cannot prove the frozen snapshot
      if (count === 0) return undefined;
      offset += count;
    }
    const after = lstatSync(path);
    // an append, replacement, or metadata transition is retried by the settlement loop
    if (!after.isFile() || after.isSymbolicLink() || after.dev !== opened.dev || after.ino !== opened.ino
        || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) return undefined;
    return output.toString('utf8');
  } catch { return undefined; } finally { closeSync(descriptor); }
};

// count exact SessionEnd records under the launch-fixed private state root
const sessionEndCount = (stateRoot: string, ownerId?: string): number | undefined => {
  const logs = join(dirname(stateRoot), 'logs');
  let names: string[];
  try {
    const directory = lstatSync(logs);
    // a redirected or foreign lifecycle directory never supplies proof
    if (!directory.isDirectory() || directory.isSymbolicLink()
        || (process.getuid?.() !== undefined && directory.uid !== process.getuid?.())) return undefined;
    names = readdirSync(logs).filter(name => /^omx-\d{4}-\d{2}-\d{2}\.jsonl$/u.test(name)).sort();
  } catch (error) {
    // no log directory before the first event is a valid empty baseline
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : undefined;
  }
  // an unbounded file fanout cannot be treated as lifecycle evidence
  if (names.length > 64) return undefined;
  let totalBytes = 0;
  let count = 0;
  // every daily file participates in the exact private lifecycle history
  for (const name of names) {
    const raw = readLifecycleFile(join(logs, name), maximumLifecycleBytes - totalBytes);
    // a changing, malformed, or oversized file invalidates this observation
    if (raw === undefined) return undefined;
    totalBytes += Buffer.byteLength(raw);
    // every non-empty record must be one bounded JSON object
    for (const line of raw.split('\n')) {
      // a final newline produces one empty suffix only
      if (line === '') continue;
      let value: unknown;
      try { value = JSON.parse(line); } catch { return undefined; }
      // only the exact owner SessionEnd increments the proof count
      if (typeof value === 'object' && value !== null && !Array.isArray(value)
          && (value as { event?: unknown }).event === 'session_end'
          && (ownerId === undefined || (value as { session_id?: unknown }).session_id === ownerId)) count += 1;
    }
  }
  return count;
};

// classify only fixed pointer relationships after a failed graceful retirement
const retirementPointerMask = (stateRoot: string, request: RetireRequest): number => {
  const raw = readLifecycleFile(join(stateRoot, 'session.json'), 64 * 1024);
  if (raw === undefined) return 0;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return 0; }
  const row = value as Record<string, unknown> | null;
  // only a plain pointer object contributes fixed relationship bits
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return 0;
  return (row.session_id === request.ownerId ? 1 : 0)
    | (typeof row.native_session_id === 'string' ? 2 : 0)
    | (row.owner_omx_session_id == null ? 4 : 0)
    | (typeof row.launch_lineage_token === 'string' ? 8 : 0)
    | (row.pid === request.child.pid ? 16 : 0)
    | (row.pid === request.wrapper.pid ? 32 : 0)
    | (typeof row.started_at === 'string' ? 64 : 0);
};

// count complete wrapper history rows without interpreting their private fields
const wrapperHistoryCount = (stateRoot: string): number | undefined => {
  const path = join(dirname(stateRoot), 'logs', 'session-history.jsonl');
  let raw: string;
  try {
    raw = readLifecycleFile(path, maximumLifecycleBytes) ?? '';
    // an existing unreadable history file never becomes phase evidence
    if (raw === '' && lstatSync(path).size > 0) return undefined;
  } catch (error) {
    // no prior wrapper history is the normal fresh-session baseline
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : undefined;
  }
  let count = 0;
  // every non-empty history row must remain one JSON object
  for (const line of raw.split('\n')) {
    if (line === '') continue;
    try {
      const row = JSON.parse(line) as unknown;
      if (row === null || typeof row !== 'object' || Array.isArray(row)) return undefined;
    } catch { return undefined; }
    count += 1;
  }
  return count;
};

const nativeThreadIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const forkRpcIdPattern = /^[A-Za-z0-9._:-]{1,160}$/u;
let pendingForkRequest: StockOmxForkRequestReceipt | undefined;
let forkRequestPersisting = false;

// recognize only the fixed client-side root fork request in contained stock mode
const forkRequestReceipt = (line: string): StockOmxForkRequestReceipt | undefined => {
  // generic and uncontained holder traffic remains opaque
  if (containedAttempt === undefined) return undefined;
  let value: unknown;
  try { value = JSON.parse(line) as unknown; } catch { return undefined; }
  const row = value as { id?: unknown; method?: unknown; params?: unknown } | null;
  // every method except the reviewed fork remains on the unchanged opaque relay
  if (row === null || typeof row !== 'object' || Array.isArray(row) || row.method !== 'thread/fork') return undefined;
  const params = row.params as { threadId?: unknown; lastTurnId?: unknown } | null;
  // surplus fields or malformed source coordinates cannot bypass causal journaling
  if (Object.keys(row).sort().join('\0') !== ['id', 'method', 'params'].join('\0')
      || params === null || typeof params !== 'object' || Array.isArray(params)
      || Object.keys(params).sort().join('\0') !== ['lastTurnId', 'threadId'].join('\0')
      || typeof row.id !== 'string' || !forkRpcIdPattern.test(row.id)
      || typeof params.threadId !== 'string' || !nativeThreadIdPattern.test(params.threadId)
      || typeof params.lastTurnId !== 'string' || !forkRpcIdPattern.test(params.lastTurnId)) {
    throw new Error('contained stock OMX fork request is invalid');
  }
  return {
    schema: 'rac-stock-omx-fork-request/v1', attemptId: containedAttempt.attemptId,
    claimId: containedAttempt.claimId, requestId: row.id,
    sourceThreadId: params.threadId, lastTurnId: params.lastTurnId,
    requestSha256: createHash('sha256').update(line).digest('hex'),
  };
};

// validate the exact native response to the holder-journaled root fork request
const forkResultReceipt = (line: string): StockOmxForkResultReceipt | undefined => {
  const request = pendingForkRequest;
  // no unrelated native response is interpreted as fork evidence
  if (request === undefined || containedWorkspace === undefined) return undefined;
  let value: unknown;
  try { value = JSON.parse(line) as unknown; } catch { return undefined; }
  const row = value as { id?: unknown; result?: unknown; error?: unknown } | null;
  // responses for other in-flight methods remain opaque
  if (row === null || typeof row !== 'object' || Array.isArray(row) || row.id !== request.requestId) return undefined;
  const result = row.result as { thread?: unknown } | null;
  const thread = result?.thread as Record<string, unknown> | null;
  const turns = thread?.turns;
  // the matching response must be a successful exact root child at the requested frontier
  if ('error' in row || result === null || typeof result !== 'object' || Array.isArray(result)
      || thread === null || typeof thread !== 'object' || Array.isArray(thread)
      || typeof thread.id !== 'string' || !nativeThreadIdPattern.test(thread.id)
      || thread.id === request.sourceThreadId || thread.sessionId !== thread.id
      || thread.forkedFromId !== request.sourceThreadId || thread.parentThreadId !== null
      || thread.ephemeral !== false || thread.cwd !== containedWorkspace
      || !Array.isArray(turns) || turns.length === 0 || turns.length > 2_048) {
    throw new Error('contained stock OMX fork response is invalid');
  }
  const last = turns.at(-1) as Record<string, unknown> | null;
  // no later or in-progress frontier may be journaled as the requested child
  if (last === null || typeof last !== 'object' || Array.isArray(last)
      || last.id !== request.lastTurnId
      || !['completed', 'interrupted', 'failed'].includes(typeof last.status === 'string' ? last.status : '')) {
    throw new Error('contained stock OMX fork frontier changed');
  }
  return {
    schema: 'rac-stock-omx-fork-result/v1', request,
    childThreadId: thread.id, responseSha256: createHash('sha256').update(line).digest('hex'),
  };
};

let client: Socket | undefined;
// the kept lines are numbered `first` up to `first + kept.length - 1`
const kept: string[] = [];
let first = 0;
let keptBytes = 0;
let paused = false;

// split on LF only: the child's lines are opaque, and may hold U+2028 or U+2029. A line past
// `maxLine` is cut, and the rest of it dropped (`cut`), so neither memory nor a string outgrows it.
const splitter = (onLine: (line: string) => void) => {
  let partial = '';
  let cut = false;
  return {
    push(chunk: string) {
      let end = chunk.indexOf('\n');
      if (end !== -1) end += partial.length;
      partial += chunk;
      while (end !== -1) { if (cut) cut = false; else onLine(partial.slice(0, Math.min(end, maxLine))); partial = partial.slice(end + 1); end = partial.indexOf('\n'); }
      if (partial.length > maxLine) { if (!cut) onLine(partial.slice(0, maxLine)); cut = true; partial = ''; }
    },
    rest: () => partial
  };
};

const resume = (): void => { paused = false; childStdout.resume(); };
const send = (socket: Socket, line: string): void => {
  // hold the child while a slow client catches up
  if (!socket.write(`${line}\n`) && !paused) { paused = true; childStdout.pause(); socket.once('drain', resume); }
};
// retain and optionally deliver one child line only after any required causal receipt is durable
const retainOutput = (line: string): void => {
  kept.push(line);
  keptBytes += Buffer.byteLength(line) + 1;
  while (keptBytes > replayBytes && kept.length > 1) { keptBytes -= Buffer.byteLength(kept.shift()!) + 1; first += 1; }
  if (client !== undefined && !client.destroyed) send(client, line);
};
let forkResultPersisting = false;
let forkResultPersistence: Promise<void> | undefined;
let deferredForkOutput: string[] = [];
let deferredForkOutputBytes = 0;
const output = splitter(line => {
  // preserve bounded ordering while the exact response receipt fsyncs
  if (forkResultPersisting) {
    deferredForkOutputBytes += Buffer.byteLength(line) + 1;
    if (deferredForkOutput.length >= 256 || deferredForkOutputBytes > 1024 * 1024) { stopChild('SIGTERM'); return; }
    deferredForkOutput.push(line);
    return;
  }
  let receipt: StockOmxForkResultReceipt | undefined;
  try { receipt = forkResultReceipt(line); } catch { stopChild('SIGTERM'); return; }
  // ordinary output remains byte-equivalent to the generic relay
  if (receipt === undefined) { retainOutput(line); return; }
  const attempt = containedAttempt;
  const persist = persistForkResult;
  // contained response delivery is impossible without the fixed persistence helper
  if (attempt === undefined || persist === undefined) { stopChild('SIGTERM'); return; }
  forkResultPersisting = true;
  childStdout.pause();
  forkResultPersistence = persist(attempt, receipt).then(() => {
    retainOutput(line);
    // lines observed after the response retain native order after its durable receipt
    for (const deferred of deferredForkOutput) retainOutput(deferred);
    deferredForkOutput = [];
    deferredForkOutputBytes = 0;
    pendingForkRequest = undefined;
    forkResultPersisting = false;
    if (!paused) childStdout.resume();
  }, () => { stopChild('SIGTERM'); });
  // the child-close path awaits the same bounded filesystem publication before process exit
  void forkResultPersistence.catch(() => undefined);
});
childStdout.setEncoding('utf8');
childStdout.on('data', (chunk: string) => output.push(chunk));

rmSync(socketPath, { force: true });
let retiring = false;
let dataSocketIdentity: SocketIdentity | undefined;
let controlSocketIdentity: SocketIdentity | undefined;
let controlClient: Socket | undefined;
type RetirementState = {
  request: RetireRequest;
  wrapper: ProcessBirth;
  observed: Map<string, ProcessBirth>;
  baselineSessionEnds: number;
  baselineAnySessionEnds: number;
  baselineWrapperHistory: number;
  socket: Socket;
  sampler: NodeJS.Timeout;
  timeout: NodeJS.Timeout;
  expired: boolean;
};
let retirement: RetirementState | undefined;

// settle one contained namespace exactly once, either naturally or by its own monitor
const settleContained = (abort: boolean): Promise<StockOmxContainmentExitProof> | undefined => {
  // the generic path has no namespace proof to persist
  if (contained === undefined) return undefined;
  containedExit ??= abort ? contained.abort() : contained.waitForExit();
  return containedExit;
};

// stop only this holder's exact process authority
const stopChild = (signal: NodeJS.Signals): void => {
  // contained retirement signals only the exact retained bwrap monitor
  if (contained !== undefined) { void settleContained(true)?.catch(() => undefined); return; }
  child.kill(signal);
};

// decode the sole stock holder control action without accepting extra RPC surface
const decodeRetireRequest = (line: string): RetireRequest | undefined => {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return undefined; }
  // arrays and primitives cannot select a lifecycle action
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const row = value as Partial<RetireRequest>;
  const keys = Object.keys(row).sort();
  const expectedKeys = ['action', 'child', 'generation', 'ownerId', 'schema', 'stateRoot', 'wrapper'];
  // exact keys keep this socket from becoming a generic command or RPC endpoint
  if (keys.length !== expectedKeys.length || keys.some((key, index) => key !== expectedKeys[index])
      || row.schema !== 'rac-stock-omx-holder-retire/v1' || row.action !== 'retire'
      || typeof row.generation !== 'string' || typeof row.stateRoot !== 'string'
      || typeof row.ownerId !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/u.test(row.ownerId)
      || row.ownerId === '.' || row.ownerId === '..') return undefined;
  const process = (candidate: unknown): PublicProcessIdentity | undefined => {
    const identity = candidate as Partial<PublicProcessIdentity> | null;
    // every process selector is an exact boot-qualified birth
    if (identity === null || typeof identity !== 'object' || Object.keys(identity).sort().join(',') !== 'bootId,pid,startTime,uid'
        || !Number.isSafeInteger(identity.pid) || (identity.pid as number) <= 1
        || typeof identity.startTime !== 'string' || !/^\d+$/u.test(identity.startTime)
        || typeof identity.bootId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(identity.bootId)
        || !Number.isSafeInteger(identity.uid) || (identity.uid as number) < 0) return undefined;
    return { pid: identity.pid as number, startTime: identity.startTime, bootId: identity.bootId, uid: identity.uid as number };
  };
  const wrapper = process(row.wrapper);
  const nativeChild = process(row.child);
  // a wrapper and native child must be distinct live births
  if (wrapper === undefined || nativeChild === undefined || wrapper.pid === nativeChild.pid) return undefined;
  return {
    schema: row.schema, action: row.action, generation: row.generation,
    stateRoot: row.stateRoot, ownerId: row.ownerId, wrapper, child: nativeChild,
  };
};

// send one bounded terminal control response before the holder process exits
const sendControlResponse = async (socket: Socket, value: unknown): Promise<void> => {
  // a disconnected controller cannot receive a fabricated delivery receipt
  if (socket.destroyed) return;
  await new Promise<void>(resolveWrite => {
    let settled = false;
    // finish at most once across callback, timeout, and socket close
    const finish = (): void => {
      // later transport events cannot extend holder shutdown
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveWrite();
    };
    const timer = setTimeout(finish, 1_000);
    socket.once('close', finish);
    socket.end(`${JSON.stringify(value)}\n`, finish);
  });
};

// expose only a generic failure shape when exact retirement cannot be proved
const failRetirement = (state: RetirementState, diagnostic = 'settle_timeout', phaseDiagnostic?: string): void => {
  // the first failure settles the controller while the already-issued EOF remains final
  if (state.expired) return;
  state.expired = true;
  clearInterval(state.sampler);
  void sendControlResponse(state.socket, {
    schema: 'rac-stock-omx-holder-retirement-error/v1', code: 'retirement-unproved', diagnostic,
    ...(wrapperRetirementDiagnostic === undefined ? {} : { wrapperDiagnostic: wrapperRetirementDiagnostic }),
    ...(phaseDiagnostic === undefined ? {} : { phaseDiagnostic }),
  });
};

const server = createServer(socket => {
  // stock retirement closes admission before EOF and never permits a replacement writer
  if (retiring) { socket.destroy(); return; }
  socket.setEncoding('utf8');
  socket.on('error', () => {});
  let attached = false;
  const input = splitter(line => {
    // no child input is admitted once graceful retirement begins
    if (retiring) { socket.destroy(); return; }
    if (attached) {
      // no later frame may overtake a fork request whose durable receipt is still pending
      if (forkRequestPersisting) { socket.destroy(); stopChild('SIGTERM'); return; }
      let receipt: StockOmxForkRequestReceipt | undefined;
      try { receipt = forkRequestReceipt(line); } catch { socket.destroy(); stopChild('SIGTERM'); return; }
      // every method except the fixed fork remains on the original opaque relay
      if (receipt === undefined) { childStdin.write(`${line}\n`); return; }
      const attempt = containedAttempt;
      const persist = persistForkRequest;
      // a second fork or missing containment helper cannot become another effect writer
      if (pendingForkRequest !== undefined || attempt === undefined || persist === undefined) {
        socket.destroy();
        stopChild('SIGTERM');
        return;
      }
      forkRequestPersisting = true;
      socket.pause();
      void persist(attempt, receipt).then(() => {
        // native stdin receives the exact request only after its immutable receipt fsyncs
        pendingForkRequest = receipt;
        forkRequestPersisting = false;
        childStdin.write(`${line}\n`);
        socket.resume();
      }, () => {
        socket.destroy();
        stopChild('SIGTERM');
      });
      return;
    }
    let read = Number.NaN;
    try { read = (JSON.parse(line) as { from?: unknown }).from as number; } catch { /* not a hello */ }
    if (!Number.isInteger(read) || read < 0) { socket.destroy(); return; }
    // the stock mode refuses a competing writer instead of displacing the proven controller
    if (stockOmxHolder !== undefined && client !== undefined && client !== socket) { socket.destroy(); return; }
    attached = true;
    // legacy holders retain their existing reconnect-by-replacement behavior
    if (client !== undefined) { client.destroy(); client = undefined; resume(); }
    client = socket;
    const from = Math.min(Math.max(read, first), first + kept.length);
    socket.write(`${JSON.stringify({ holder: 1, pid: reportedPid, ...(childStartTime === undefined ? {} : { startTime: childStartTime }), from, dropped: Math.max(0, from - read) })}\n`);
    for (const line of kept.slice(from - first)) send(socket, line);
  });
  // only whole lines reach the child, so a client that drops mid-line corrupts nothing
  socket.on('data', (chunk: string) => input.push(chunk));
  // a client gone mid-backpressure no longer holds the child
  socket.on('close', () => { if (client === socket) { client = undefined; resume(); } });
});
server.on('error', error => { process.stderr.write(`holder: cannot serve ${socketPath}: ${error.message}\n`); stopChild('SIGTERM'); });
server.listen(socketPath, () => {
  chmodSync(socketPath, 0o600);
  dataSocketIdentity = socketIdentity(socketPath);
});

const controlServer = stockOmxHolder === undefined ? undefined : createServer(socket => {
  // exactly one live control connection may hold the one-shot retirement capability
  if (controlClient !== undefined || retirement !== undefined) { socket.destroy(); return; }
  controlClient = socket;
  socket.setEncoding('utf8');
  socket.on('error', () => {});
  let input = '';
  let submitted = false;
  const admissionTimeout = setTimeout(() => socket.destroy(), 5_000);
  socket.on('data', (chunk: string) => {
    // one accepted action consumes this connection permanently
    if (submitted) { socket.destroy(); return; }
    input += chunk;
    // oversized control input is rejected without parsing
    if (Buffer.byteLength(input) > 64 * 1024) { socket.destroy(); return; }
    const newline = input.indexOf('\n');
    // wait for exactly one complete request line
    if (newline === -1) return;
    // a second frame or trailing bytes are not part of the typed protocol
    if (input.slice(newline + 1) !== '') { socket.destroy(); return; }
    submitted = true;
    clearTimeout(admissionTimeout);
    const request = decodeRetireRequest(input.slice(0, newline));
    const wrapper = request === undefined ? undefined : processBirth(request.wrapper.pid);
    const nativeChild = request === undefined ? undefined : processBirth(request.child.pid);
    const baseline = request === undefined ? undefined : sessionEndCount(stockOmxHolder!.stateRoot, request.ownerId);
    const baselineAny = request === undefined ? undefined : sessionEndCount(stockOmxHolder!.stateRoot);
    const baselineHistory = request === undefined ? undefined : wrapperHistoryCount(stockOmxHolder!.stateRoot);
    const wrapperParent = containedActive === undefined ? process.pid : containedActive.prepared.namespaceInit.pid;
    const retainedWrapper = containedActive?.wrapper;
    // the launch generation, root, exact wrapper, native child edge, and births must all agree
    if (request === undefined || request.generation !== stockOmxHolder!.generation
        || request.stateRoot !== stockOmxHolder!.stateRoot || reportedPid !== request.wrapper.pid
        || childStartTime !== request.wrapper.startTime || !sameBirth(request.wrapper, wrapper)
        || wrapper?.parentPid !== wrapperParent || wrapper.processGroup !== wrapper.pid || wrapper.session !== wrapper.pid
        || retainedWrapper !== undefined && !sameBirth(retainedWrapper, wrapper)
        || !sameBirth(request.child, nativeChild)
        || nativeChild?.parentPid !== wrapper.pid || baseline === undefined || baselineAny === undefined
        || baselineHistory === undefined) {
      process.stderr.write('[native stock OMX retirement] control_identity\n');
      socket.destroy();
      return;
    }
    const observed = new Map<string, ProcessBirth>();
    observeDescendants(wrapper, observed);
    observeSession(wrapper.session, wrapper.pid, observed);
    // the independently captured native child must be present in the live owned tree
    if (![...observed.values()].some(birth => sameBirth(request.child, birth))) {
      process.stderr.write('[native stock OMX retirement] child_tree\n');
      socket.destroy();
      return;
    }
    retiring = true;
    // disconnect the sole data controller before closing the child's stdin
    if (client !== undefined) { client.destroy(); client = undefined; resume(); }
    server.close();
    controlServer?.close();
    const sampler = setInterval(() => {
      observeDescendants(wrapper, observed);
      observeSession(wrapper.session, wrapper.pid, observed);
    }, 25);
    const state: RetirementState = {
      request, wrapper, observed, baselineSessionEnds: baseline, baselineAnySessionEnds: baselineAny,
      baselineWrapperHistory: baselineHistory, socket, sampler,
      timeout: undefined as unknown as NodeJS.Timeout, expired: false,
    };
    state.timeout = setTimeout(() => failRetirement(state), retirementSettleMs);
    retirement = state;
    // stdin EOF is the only lifecycle action exposed by this protocol
    childStdin.end();
  });
  socket.on('close', () => {
    clearTimeout(admissionTimeout);
    // a request that never earned retirement authority releases the sole controller slot
    if (retirement === undefined && controlClient === socket) controlClient = undefined;
  });
});
// a stale or foreign control socket fails closed instead of being unlinked
controlServer?.on('error', error => { process.stderr.write(`holder: cannot serve ${stockOmxHolder!.controlSocket}: ${error.message}\n`); stopChild('SIGTERM'); });
controlServer?.listen(stockOmxHolder!.controlSocket, () => {
  chmodSync(stockOmxHolder!.controlSocket, 0o600);
  controlSocketIdentity = socketIdentity(stockOmxHolder!.controlSocket);
});

for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const) process.on(signal, () => { stopChild(signal); });
childStdin.on('error', () => {});
child.on('error', error => {
  process.stderr.write(`holder: ${error.message}\n`);
  // contained failures persist exact namespace settlement before the supervisor exits
  if (contained !== undefined) { void settleContained(true)?.then(() => process.exit(127), () => process.exit(127)); return; }
  process.exit(127);
});
child.on('close', async (code, signal) => {
  if (output.rest() !== '') output.push('\n');
  // a final native response cannot be truncated between receipt fsync and holder exit
  await forkResultPersistence?.catch(() => undefined);
  process.stderr.write(`\n[holder] ${program} exited ${signal === null ? `with status ${code}` : `on ${signal}`}\n`);
  server.close();
  controlServer?.close();
  const namespaceTerminal = await settleContained(false)?.catch(() => undefined);
  let receipt: unknown;
  const state = retirement;
  // a stock retirement receipt requires bounded post-exit process and SessionEnd settlement
  if (state !== undefined && !state.expired) {
    clearTimeout(state.timeout);
    clearInterval(state.sampler);
    const deadline = Date.now() + retirementSettleMs;
    let terminalMask = 0;
    // wait for the captured tree and wrapper lifecycle artifacts to reach one terminal state
    while (Date.now() < deadline) {
      observeSession(state.wrapper.session, state.wrapper.pid, state.observed);
      const wrapperExited = !birthIsLive(state.wrapper);
      const childBirth = [...state.observed.values()].find(birth => sameBirth(state.request.child, birth));
      const childExited = childBirth !== undefined && !birthIsLive(childBirth);
      const remaining = [...state.observed.values()].filter(birthIsLive);
      const ends = sessionEndCount(stockOmxHolder!.stateRoot, state.request.ownerId);
      let pointerAbsent = false;
      try { lstatSync(join(stockOmxHolder!.stateRoot, 'session.json')); } catch (error) { pointerAbsent = (error as NodeJS.ErrnoException).code === 'ENOENT'; }
      terminalMask = (code === 0 && signal === null ? 1 : 0)
        | (wrapperExited ? 2 : 0) | (childExited ? 4 : 0) | (remaining.length === 0 ? 8 : 0)
        | (contained === undefined || namespaceTerminal?.monitorExited === true
          && namespaceTerminal.namespaceInitExited === true && namespaceTerminal.remainingNamespaceProcesses === 0 ? 16 : 0)
        | (ends !== undefined && ends > state.baselineSessionEnds ? 32 : 0) | (pointerAbsent ? 64 : 0);
      // only an exact successful EOF shutdown with new SessionEnd and no owned birth earns a receipt
      if (terminalMask === 0x7f) {
        receipt = {
          schema: 'rac-stock-omx-fork-creator-retirement/v1', stateRoot: stockOmxHolder!.stateRoot,
          ownerId: state.request.ownerId, wrapper: state.request.wrapper, child: state.request.child,
          shutdown: 'stdin-eof', returnCode: 0, sessionEndObserved: true,
          wrapperExited: true, childExited: true, remainingDescendants: 0,
        };
        break;
      }
      await new Promise(resolveWait => setTimeout(resolveWait, 25));
    }
    // an incomplete postcondition returns no success-shaped fields
    if (receipt === undefined) {
      const exit = signal === null ? 'nonzero' : 'signal';
      const pointerMask = retirementPointerMask(stockOmxHolder!.stateRoot, state.request);
      const anyEnds = sessionEndCount(stockOmxHolder!.stateRoot);
      const anyEnd = anyEnds !== undefined && anyEnds > state.baselineAnySessionEnds ? 1 : 0;
      const finalHistory = wrapperHistoryCount(stockOmxHolder!.stateRoot);
      let lockPresent = false;
      try { lstatSync(join(stockOmxHolder!.stateRoot, 'session.json.lock')); lockPresent = true; } catch { /* absence is expected after a released transaction */ }
      const historyAdvanced = finalHistory !== undefined && finalHistory > state.baselineWrapperHistory;
      const finalizationPhase = !historyAdvanced && !lockPresent ? 'pretransaction'
        : !historyAdvanced ? 'transaction_pre_history'
          : pointerMask !== 0 ? 'transaction_post_history' : 'postfinalization';
      const diagnostic = `terminal_mask_${terminalMask.toString(16)}_exit_${exit}_pointer_${pointerMask.toString(16)}_any_end_${anyEnd}`;
      process.stderr.write(`[native stock OMX retirement] ${diagnostic}\n`);
      failRetirement(state, diagnostic, `phase_${finalizationPhase}_op_${wrapperEaccesOperation}_target_${wrapperEaccesTarget}_access_${wrapperEaccesAccess}_shape_${wrapperEaccesShape.toString(16)}_${wrapperEaccesTiming}`);
    }
    else await sendControlResponse(state.socket, receipt);
  }
  // stock sockets are removed only when their frozen inode still occupies the path
  if (stockOmxHolder === undefined) rmSync(socketPath, { force: true });
  else {
    removeOwnedSocket(socketPath, dataSocketIdentity);
    removeOwnedSocket(stockOmxHolder.controlSocket, controlSocketIdentity);
  }
  const done = () => process.exit(code ?? 1);
  if (client !== undefined && !client.destroyed) client.end(done); else done();
});
