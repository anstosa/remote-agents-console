import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { NativeStockOmxProcessSpec } from '../adapters/native-codex-launch.js';
import { managedStockOmxCommand, pinManagedStockOmx, stockOmxExecutionEnvironment } from './stock-omx-holder-control.js';
import {
  persistStockOmxActiveContainment,
  persistStockOmxPreparedContainment,
  persistStockOmxTerminalContainment,
  transitionStockOmxLaunchAttempt,
  validateStockOmxLaunchAttempt,
  type StockOmxLaunchAttempt,
} from './stock-omx-launch-attempt.js';

const bwrapProgram = '/usr/bin/bwrap';
const setsidProgram = '/usr/bin/setsid';
const statusFd = 3;
const blockFd = 4;
const defaultTimeoutMs = 10_000;
const gateProgram = [
  'import os,stat,sys',
  'root=sys.argv[1]',
  'expected=(int(sys.argv[2]),int(sys.argv[3]))',
  'command=sys.argv[4:]',
  'started=os.path.join(root,"started")',
  'armed=os.path.join(root,"armed")',
  'revoked=os.path.join(root,"revoked")',
  'value=os.lstat(started) if os.path.lexists(started) else None',
  'ok=value is not None and stat.S_ISDIR(value.st_mode) and not stat.S_ISLNK(value.st_mode) and (value.st_dev,value.st_ino)==expected and value.st_uid==os.getuid() and stat.S_IMODE(value.st_mode)==0o700 and not os.listdir(started) and not os.path.lexists(armed) and not os.path.lexists(revoked)',
  'sys.exit(75) if not ok else os.execv(command[0],command)',
].join(';');

export type StockOmxContainmentProcess = Readonly<{
  pid: number;
  startTime: string;
  bootId: string;
  uid: number;
  parentPid: number;
  processGroupId: number;
  sessionId: number;
  namespacePid: number;
  pidNamespace: string;
  executable: string;
  argvSha256: string;
}>;

export type StockOmxPreparedContainment = Readonly<{
  schema: 'rac-stock-omx-prepared-containment/v1';
  invocationSha256: string;
  environmentSha256: string;
  monitor: StockOmxContainmentProcess;
  namespaceInit: StockOmxContainmentProcess;
  pidNamespace: string;
  gate: Readonly<{
    generation: string;
    claimId: string;
    agentId: string;
    holderGeneration: string;
    controlSocket: string;
    stateRoot: string;
    attemptDirectory: string;
    attemptDevice: string;
    attemptInode: string;
    armedDevice: string;
    armedInode: string;
  }>;
}>;

export type StockOmxActiveContainment = Readonly<{
  schema: 'rac-stock-omx-active-containment/v1';
  prepared: StockOmxPreparedContainment;
  wrapper: StockOmxContainmentProcess;
}>;

export type StockOmxContainmentExitProof = Readonly<{
  schema: 'rac-stock-omx-containment-exit/v1';
  monitor: StockOmxPreparedContainment['monitor'];
  namespaceInit: StockOmxPreparedContainment['namespaceInit'];
  monitorExit: Readonly<{ code: number | null; signal: NodeJS.Signals | null }>;
  monitorExited: true;
  namespaceInitExited: true;
  remainingNamespaceProcesses: 0;
}>;

export type StockOmxContainment = Readonly<{
  process: ChildProcess;
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  prepared: StockOmxPreparedContainment;
  release(): Promise<StockOmxActiveContainment>;
  abort(): Promise<StockOmxContainmentExitProof>;
  waitForExit(): Promise<StockOmxContainmentExitProof>;
}>;

export type StockOmxContainmentOptions = Readonly<{
  workingDirectory: string;
  attempt: StockOmxLaunchAttempt;
  timeoutMs?: number;
  /** test-only fixed command which never accepts production input */
  testCommand?: readonly string[];
}>;

type StatusStart = Readonly<{ 'child-pid': number; 'pid-namespace': number }>;

// hash one bounded structured value without retaining private command or environment bytes
function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// freeze one linux process birth and its pid-namespace identity
function processBirth(pid: number): StockOmxContainmentProcess {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const close = stat.lastIndexOf(')');
  // proc stat must retain every field used for exact retirement
  if (close < 1) throw new Error('stock OMX containment process stat is invalid');
  const fields = stat.slice(close + 2).trim().split(/\s+/u);
  const status = readFileSync(`/proc/${pid}/status`, 'utf8');
  const uid = Number(/^Uid:\s+(\d+)/mu.exec(status)?.[1]);
  const namespacePids = /^NSpid:\s+([\d\s]+)/mu.exec(status)?.[1]?.trim().split(/\s+/u).map(Number);
  const executable = realpathSync(`/proc/${pid}/exe`);
  const argv = readFileSync(`/proc/${pid}/cmdline`);
  // every numeric selector must be stable and positive
  if (fields.length < 20 || ![fields[1], fields[2], fields[3], fields[19]].every(value => /^\d+$/u.test(value ?? ''))
      || !Number.isSafeInteger(uid) || uid < 0 || namespacePids === undefined || namespacePids.length < 1
      || namespacePids.some(value => !Number.isSafeInteger(value) || value < 1)) {
    throw new Error('stock OMX containment process identity is invalid');
  }
  return {
    pid,
    startTime: fields[19]!,
    bootId: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
    uid,
    parentPid: Number(fields[1]),
    processGroupId: Number(fields[2]),
    sessionId: Number(fields[3]),
    namespacePid: namespacePids.at(-1)!,
    pidNamespace: readlinkSync(`/proc/${pid}/ns/pid`),
    executable,
    argvSha256: createHash('sha256').update(argv).digest('hex'),
  };
}

// compare one retained birth without treating a reused numeric pid as the old process
function processMatches(expected: StockOmxContainmentProcess): boolean {
  try {
    const current = processBirth(expected.pid);
    return current.startTime === expected.startTime && current.bootId === expected.bootId && current.uid === expected.uid;
  } catch {
    return false;
  }
}

// read one startup status document while leaving the exit document available
async function readStartupStatus(stream: Readable, timeoutMs: number): Promise<StatusStart> {
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      new Promise<StatusStart>((resolve, reject) => {
        // accept only the first complete bounded status line
        lines.once('line', line => {
          try {
            if (Buffer.byteLength(line) > 4_096) throw new Error('stock OMX containment status is oversized');
            const value = JSON.parse(line) as Partial<StatusStart>;
            // startup status must identify one host-visible namespace init and namespace inode
            if (!Number.isSafeInteger(value['child-pid']) || (value['child-pid'] as number) <= 1
                || !Number.isSafeInteger(value['pid-namespace']) || (value['pid-namespace'] as number) <= 0) {
              throw new Error('stock OMX containment startup status is invalid');
            }
            resolve(value as StatusStart);
          } catch (error) {
            reject(error);
          }
        });
        lines.once('close', () => reject(new Error('stock OMX containment status closed before startup')));
        lines.once('error', reject);
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('stock OMX containment startup timed out')), timeoutMs);
      }),
    ]);
  } finally {
    // stop only the line parser; the underlying status fd remains owned by the child process
    if (timer !== undefined) clearTimeout(timer);
    lines.close();
  }
}

// return only direct children of one exact namespace init
function directChildren(parentPid: number): number[] {
  const children: number[] = [];
  // proc enumeration observes identities but never signals unrelated processes
  for (const name of readFileSync(`/proc/${parentPid}/task/${parentPid}/children`, 'utf8').trim().split(/\s+/u)) {
    // an empty kernel list contains no child selector
    if (name === '') continue;
    const pid = Number(name);
    // malformed kernel selectors fail closed
    if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('stock OMX containment child selector is invalid');
    children.push(pid);
  }
  return children;
}

// wait for the unique stable wrapper created below the already persisted namespace init
async function waitForWrapper(prepared: StockOmxPreparedContainment, expectedArg: string, timeoutMs: number): Promise<StockOmxContainmentProcess> {
  const deadline = Date.now() + timeoutMs;
  // poll only the exact init's child list through the bounded startup deadline
  while (Date.now() < deadline) {
    // an exited init can never authorize a replacement wrapper
    if (!processMatches(prepared.namespaceInit)) throw new Error('stock OMX containment init exited before wrapper proof');
    const children = directChildren(prepared.namespaceInit.pid);
    // only one direct wrapper is supported by the fixed setsid topology
    if (children.length > 1) throw new Error('stock OMX containment has multiple wrapper candidates');
    if (children.length === 1) {
      try {
        const wrapper = processBirth(children[0]!);
        const argv = readFileSync(`/proc/${wrapper.pid}/cmdline`).toString('utf8').split('\0').filter(Boolean);
        // wrapper pid two must remain in the retained namespace and lead its session and group
        if (wrapper.parentPid === prepared.namespaceInit.pid && wrapper.namespacePid === 2
            && wrapper.pidNamespace === prepared.pidNamespace && wrapper.processGroupId === wrapper.pid
            && wrapper.sessionId === wrapper.pid && argv.includes(expectedArg) && !argv.includes(gateProgram)) return wrapper;
      } catch {
        // an exec transition is retried without adopting a changed process birth
      }
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('stock OMX containment wrapper proof timed out');
}

// capture one settled monitor outcome without losing an already emitted exit
async function monitorExit(process: ChildProcess): Promise<Readonly<{ code: number | null; signal: NodeJS.Signals | null }>> {
  // an already settled child needs no new event subscription
  if (process.exitCode !== null || process.signalCode !== null) return { code: process.exitCode, signal: process.signalCode };
  return await new Promise(resolve => process.once('exit', (code, signal) => resolve({ code, signal })));
}

// enumerate only members of the exact retained pid namespace for terminal proof
function namespaceMembers(pidNamespace: string): number[] {
  const members: number[] = [];
  // scanning proc observes namespace links and never grants signal authority
  for (const entry of readdirSync('/proc', { withFileTypes: true })) {
    // only numeric process directories can be namespace members
    if (!entry.isDirectory() || !/^\d+$/u.test(entry.name)) continue;
    try {
      // equality to the exact retained namespace is the only membership test
      if (readlinkSync(`/proc/${entry.name}/ns/pid`) === pidNamespace) members.push(Number(entry.name));
    } catch {
      // a process that exits during observation is already absent
    }
  }
  return members;
}

// wait for kernel-owned namespace teardown after the exact monitor settles
async function proveExit(process: ChildProcess, prepared: StockOmxPreparedContainment, timeoutMs: number): Promise<StockOmxContainmentExitProof> {
  const exit = await monitorExit(process);
  const deadline = Date.now() + timeoutMs;
  // namespace teardown may trail monitor exit briefly
  while (Date.now() < deadline) {
    const remaining = namespaceMembers(prepared.pidNamespace);
    // no process birth in the exact namespace may survive retirement
    if (!processMatches(prepared.namespaceInit) && remaining.length === 0) {
      return {
        schema: 'rac-stock-omx-containment-exit/v1', monitor: prepared.monitor,
        namespaceInit: prepared.namespaceInit, monitorExit: exit, monitorExited: true,
        namespaceInitExited: true, remainingNamespaceProcesses: 0,
      };
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('stock OMX containment namespace did not settle');
}

// require an existing same-uid canonical directory before making it writable in the sandbox
async function writableDirectory(path: string): Promise<string> {
  const uid = process.getuid?.();
  // caller-selected aliases and foreign directories never enter the mount profile
  if (uid === undefined || !isAbsolute(path) || await realpath(path) !== path) throw new Error('stock OMX containment writable path is invalid');
  const metadata = await lstat(path);
  // only one real directory owned by the server uid is admitted
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || metadata.uid !== uid) throw new Error('stock OMX containment writable path is not owned');
  return path;
}

// normalize the explicit nonsecret environment and reject ambient credential channels
function fixedEnvironment(spec: NativeStockOmxProcessSpec): Record<string, string> {
  return stockOmxExecutionEnvironment(spec.env);
}

// verify the typed process spec still has the exact stock wrapper structure
function stockCommand(spec: NativeStockOmxProcessSpec, testCommand: readonly string[] | undefined): readonly string[] {
  // harmless test commands are unavailable outside the test runner
  if (testCommand !== undefined) {
    if (process.env.NODE_ENV !== 'test' || testCommand.length < 1 || !isAbsolute(testCommand[0]!) || testCommand.some(value => /\0/u.test(value))) {
      throw new Error('stock OMX containment test command is invalid');
    }
    return testCommand;
  }
  // production accepts only the native builder's env-led direct omx wrapper
  const wrapperIndex = spec.args.indexOf(spec.stockOmx.wrapperProgram);
  if (spec.program !== '/usr/bin/env' || !isAbsolute(spec.stockOmx.wrapperProgram) || !isAbsolute(spec.stockOmx.codexProgram)
      || spec.stockOmx.stateRoot !== join(spec.stockOmx.omxRoot, '.omx', 'state')
      || spec.args.filter(value => value === spec.stockOmx.wrapperProgram).length !== 1 || wrapperIndex < 0
      || spec.args.slice(wrapperIndex, wrapperIndex + 5).join('\0') !== [spec.stockOmx.wrapperProgram, '--direct', 'app-server', '--listen', 'stdio://'].join('\0')
      || spec.stockOmx.bootstrapStopper.eventName !== 'sessionStart' || spec.stockOmx.bootstrapStopper.source !== 'sessionFlags'
      || spec.stockOmx.bootstrapStopper.matcher !== 'startup|resume|clear' || spec.stockOmx.bootstrapStopper.async !== false
      || spec.stockOmx.bootstrapStopper.onFailure !== 'block' || spec.stockOmx.bootstrapStopper.timeoutSec !== 10) {
    throw new Error('stock OMX containment process spec is invalid');
  }
  return [spec.program, ...spec.args];
}

// launch one blocked pid namespace and persist its init identity before wrapper execution
export async function prepareStockOmxContainment(
  spec: NativeStockOmxProcessSpec,
  persistPrepared: (receipt: StockOmxPreparedContainment) => Promise<void>,
  options: StockOmxContainmentOptions,
): Promise<StockOmxContainment> {
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  // finite startup and retirement bounds are mandatory
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60_000) throw new Error('stock OMX containment timeout is invalid');
  let command = stockCommand(spec, options.testCommand);
  const environment = fixedEnvironment(spec);
  const managed = spec.stockOmx.managed;
  // live workers must never lazily resolve native code through the moving current cache
  if (managed !== undefined) {
    const uid = globalThis.process.getuid?.();
    if (uid === undefined || environment.XDG_CACHE_HOME === undefined || options.testCommand !== undefined) throw new Error('stock OMX managed launch is unavailable');
    const pin = pinManagedStockOmx(managed.root, managed.node, spec.stockOmx.wrapperProgram, environment.XDG_CACHE_HOME, {
      uid, realpath: path => realpathSync(path), readlink: path => readlinkSync(path), lstat: path => lstatSync(path)
    });
    command = managedStockOmxCommand(spec, pin);
    environment.XDG_CACHE_HOME = pin.cache;
  }
  await writableDirectory(spec.stockOmx.omxRoot);
  await writableDirectory(options.workingDirectory);
  await writableDirectory(options.attempt.attemptDirectory);
  // a holder consumes only one pre-spawn armed reservation
  if (await validateStockOmxLaunchAttempt(options.attempt) !== 'armed') throw new Error('stock OMX launch attempt is not armed');
  // a private device mount keeps null stdin and ptys usable without exposing host devices
  const args = ['--bind', '/', '/', '--proc', '/proc', '--dev', '/dev', '--unshare-pid', '--die-with-parent', '--new-session', '--clearenv'];
  // only the exact normalized environment crosses the sandbox boundary
  for (const [name, value] of Object.entries(environment).sort(([left], [right]) => left.localeCompare(right))) args.push('--setenv', name, value);
  args.push('--chdir', await writableDirectory(options.workingDirectory), '--json-status-fd', String(statusFd), '--block-fd', String(blockFd), '--', setsidProgram,
    '/usr/bin/python3', '-c', gateProgram, options.attempt.attemptDirectory,
    options.attempt.armedIdentity.device, options.attempt.armedIdentity.inode, ...command);
  const process = spawn(bwrapProgram, args, {
    cwd: options.workingDirectory,
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
    stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
  });
  const stdin = process.stdin;
  const stdout = process.stdout;
  const stderr = process.stderr;
  const status = process.stdio[statusFd] as Readable | null;
  const block = process.stdio[blockFd] as Writable | null;
  let rejectLaunch!: (error: Error) => void;
  const launchFailure = new Promise<never>((_, reject) => { rejectLaunch = reject; });
  // retain one error listener so a failed fixed spawn becomes a bounded refusal
  process.once('error', rejectLaunch);
  // all fixed protocol channels are required before status can grant authority
  if (stdin === null || stdout === null || stderr === null || status === null || block === null || process.pid === undefined) {
    await transitionStockOmxLaunchAttempt(options.attempt, 'revoked');
    process.kill('SIGKILL');
    block?.destroy();
    throw new Error('stock OMX containment pipes are unavailable');
  }
  let prepared: StockOmxPreparedContainment | undefined;
  let state: 'blocked' | 'released' | 'settled' = 'blocked';
  try {
    const start = await Promise.race([readStartupStatus(status, timeoutMs), launchFailure]);
    const monitor = processBirth(process.pid);
    const namespaceInit = processBirth(start['child-pid']);
    const expectedNamespace = `pid:[${start['pid-namespace']}]`;
    // the status child must be private pid one below this exact bwrap monitor
    if (monitor.executable !== bwrapProgram || namespaceInit.parentPid !== monitor.pid || namespaceInit.namespacePid !== 1
        || namespaceInit.pidNamespace !== expectedNamespace || directChildren(namespaceInit.pid).length !== 0) {
      throw new Error('stock OMX containment startup topology is invalid');
    }
    prepared = {
      schema: 'rac-stock-omx-prepared-containment/v1',
      invocationSha256: digest({ argv: [bwrapProgram, ...args], setup: spec.setup ?? null }), environmentSha256: digest(environment),
      monitor, namespaceInit, pidNamespace: expectedNamespace,
      gate: {
        generation: options.attempt.gateGeneration,
        claimId: options.attempt.claimId,
        agentId: options.attempt.agentId,
        holderGeneration: options.attempt.holderGeneration,
        controlSocket: options.attempt.endpoint.socket,
        stateRoot: options.attempt.endpoint.stateRoot,
        attemptDirectory: options.attempt.attemptDirectory,
        attemptDevice: options.attempt.attemptIdentity.device, attemptInode: options.attempt.attemptIdentity.inode,
        armedDevice: options.attempt.armedIdentity.device, armedInode: options.attempt.armedIdentity.inode,
      },
    };
    await persistStockOmxPreparedContainment(options.attempt, prepared);
    await persistPrepared(prepared);
    // persistence must finish while command execution remains blocked
    if (!processMatches(namespaceInit) || directChildren(namespaceInit.pid).length !== 0) throw new Error('stock OMX containment released before persistence');
  } catch (error) {
    // revocation wins before any blocked command can observe fd release
    await transitionStockOmxLaunchAttempt(options.attempt, 'revoked');
    // kill only the exact spawned monitor before closing the block fd
    if (process.exitCode === null && process.signalCode === null) process.kill('SIGKILL');
    await monitorExit(process).catch(() => undefined);
    // after monitor exit, block-fd closure makes the unreleased init retire without executing
    block.destroy();
    // a persisted prepared identity must also prove exact namespace settlement on failure
    if (prepared !== undefined) {
      const proof = await proveExit(process, prepared, timeoutMs).catch(() => undefined);
      // partial evidence never prevents the original bounded failure from returning
      if (proof !== undefined) await persistStockOmxTerminalContainment(options.attempt, proof).catch(() => undefined);
    }
    throw error;
  }
  const retained = prepared;
  // release exactly once and bind the post-exec wrapper birth
  const release = async (): Promise<StockOmxActiveContainment> => {
    // release cannot be replayed or follow retirement
    if (state !== 'blocked') throw new Error('stock OMX containment is not blocked');
    try {
      await transitionStockOmxLaunchAttempt(options.attempt, 'started');
      state = 'released';
      await new Promise<void>((resolve, reject) => {
        // one byte releases bwrap without relying on an ambiguous fd-close event
        // reject only this exact block channel failure
        const failed = (error: Error): void => reject(error);
        block.once('error', failed);
        block.end(Buffer.from([1]), () => {
          block.off('error', failed);
          resolve();
        });
      });
      const wrapper = await waitForWrapper(retained, options.testCommand?.[0] ?? spec.stockOmx.wrapperProgram, timeoutMs);
      const active = { schema: 'rac-stock-omx-active-containment/v1' as const, prepared: retained, wrapper };
      await persistStockOmxActiveContainment(options.attempt, active);
      return active;
    } catch (error) {
      // a failed wrapper proof retires only this exact bwrap monitor
      if (process.exitCode === null && process.signalCode === null) process.kill('SIGKILL');
      // a recovery-won revocation closes block-fd only after the monitor is terminal
      if (state === 'blocked') {
        await monitorExit(process).catch(() => undefined);
        block.destroy();
      }
      const proof = await proveExit(process, retained, timeoutMs).catch(() => undefined);
      // a failed active launch still retains exact terminal evidence when available
      if (proof !== undefined) await persistStockOmxTerminalContainment(options.attempt, proof).catch(() => undefined);
      state = 'settled';
      throw error;
    }
  };
  // abort one blocked or active namespace through its exact monitor
  const abort = async (): Promise<StockOmxContainmentExitProof> => {
    // one containment generation can settle only once
    if (state === 'settled') throw new Error('stock OMX containment is already settled');
    // revocation settles an unreleased gate before any fd closure can start the wrapper
    if (state === 'blocked') await transitionStockOmxLaunchAttempt(options.attempt, 'revoked');
    // an exact monitor signal lets die-with-parent retire every namespace descendant
    if (process.exitCode === null && process.signalCode === null) process.kill('SIGKILL');
    await monitorExit(process);
    // a blocked init observes fd closure only after its monitor is terminal
    if (state === 'blocked') block.destroy();
    const proof = await proveExit(process, retained, timeoutMs);
    await persistStockOmxTerminalContainment(options.attempt, proof);
    state = 'settled';
    return proof;
  };
  // observe natural settlement without sending any signal
  const waitForExit = async (): Promise<StockOmxContainmentExitProof> => {
    // an unreleased command cannot settle naturally under the supported protocol
    if (state === 'blocked') throw new Error('stock OMX containment is still blocked');
    // one containment generation can settle only once
    if (state === 'settled') throw new Error('stock OMX containment is already settled');
    const proof = await proveExit(process, retained, timeoutMs);
    await persistStockOmxTerminalContainment(options.attempt, proof);
    state = 'settled';
    return proof;
  };
  return { process, stdin, stdout, stderr, prepared: retained, release, abort, waitForExit };
}
