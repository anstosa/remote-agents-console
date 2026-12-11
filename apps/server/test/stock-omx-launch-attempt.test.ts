import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { NativeStockOmxProcessSpec } from '../src/adapters/native-codex-launch.js';
import { prepareStockOmxContainment } from '../src/transports/stock-omx-containment.js';
import {
  acquireStockOmxAttemptController,
  inspectStockOmxLaunchAttempt,
  observeRevokedStockOmxLaunchAttempt,
  openStockOmxLaunchAttempt,
  persistStockOmxContainedHolderRoute,
  persistStockOmxForkRequest,
  persistStockOmxForkResult,
  readStockOmxLaunchAttemptEvidence,
  reserveStockOmxLaunchAttempt,
  revokeStockOmxLaunchAttempt,
  transitionStockOmxLaunchAttempt,
  type StockOmxLaunchAttempt,
} from '../src/transports/stock-omx-launch-attempt.js';

const roots: string[] = [];

// remove only exact private fixtures allocated by this test file
afterEach(async () => {
  // every retained path is a test-owned temporary root
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

// create one private filesystem-preserving containment fixture
async function fixture(): Promise<Readonly<{
  root: string;
  work: string;
  attempts: string;
  attempt: StockOmxLaunchAttempt;
  spec: NativeStockOmxProcessSpec;
}>> {
  const root = await mkdtemp(join(tmpdir(), 'rac-stock-attempt-'));
  roots.push(root);
  await chmod(root, 0o700);
  const work = join(root, 'work');
  const home = join(root, 'home');
  const codex = join(home, '.codex');
  const omx = join(root, 'omx');
  const temp = join(root, 'tmp');
  const attempts = join(root, 'attempts');
  const holders = join(root, 'holders');
  // each path is explicit and remains writable under the unchanged host policy
  for (const path of [work, home, codex, omx, temp, attempts, holders]) await mkdir(path, { recursive: true, mode: 0o700 });
  const attempt = await reserveStockOmxLaunchAttempt(attempts, {
    agentId: 'agent-containment-test', holderDirectory: holders, stateRoot: join(omx, '.omx/state'),
  });
  return {
    root, work, attempts, attempt,
    spec: {
      program: '/usr/bin/env', args: ['/usr/bin/python3'],
      env: { HOME: home, CODEX_HOME: codex, TMPDIR: temp },
      stockOmx: {
        omxRoot: omx, stateRoot: join(omx, '.omx/state'), wrapperProgram: '/usr/bin/python3',
        codexProgram: '/usr/bin/false',
        bootstrapStopper: {
          eventName: 'sessionStart', source: 'sessionFlags', sessionFlagGroupOrder: 0,
          matcher: 'startup|resume|clear', command: 'fixed', async: false, onFailure: 'block', timeoutSec: 10,
        },
      },
    },
  };
}

// wait for one exact output file through a bounded local deadline
async function waitForFile(path: string): Promise<string> {
  const deadline = Date.now() + 5_000;
  // poll only the exact test path
  while (Date.now() < deadline) {
    try {
      return await readFile(path, 'utf8');
    } catch {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  throw new Error('test output was not observed');
}

// journal one exact synthetic pane route before direct containment fixtures cross the start gate
async function persistRoute(root: string, attempt: StockOmxLaunchAttempt): Promise<void> {
  await persistStockOmxContainedHolderRoute(attempt, {
    schema: 'rac-stock-omx-contained-holder-route/v1', attemptId: attempt.attemptId,
    claimId: attempt.claimId, agentId: attempt.agentId,
    dataSocket: join(attempt.baseDirectory, '..', 'holders', `${attempt.agentId}.sock`),
    controlSocket: attempt.endpoint.socket, pane: '%1', tmuxSocket: join(root, 'tmux.sock'),
    generationTag: attempt.gateGeneration,
  });
}

describe('stock OMX durable launch attempts', () => {
  // a delayed holder cannot be revoked by a second live RAC controller
  it('fences competing controllers and releases the lease on exact controller death', async () => {
    const { attempt } = await fixture();
    const lock = join(attempt.attemptDirectory, 'controller.lock');
    const process = spawn('/usr/bin/python3', ['-c', 'import fcntl,sys; f=open(sys.argv[1],"rb+"); fcntl.flock(f,fcntl.LOCK_EX); print("ready",flush=True); sys.stdin.buffer.read()', lock], { stdio: ['pipe', 'pipe', 'pipe'] });
    const exited = once(process, 'exit');
    try {
      const [ready] = await once(process.stdout, 'data');
      expect(String(ready).trim()).toBe('ready');
      await expect(acquireStockOmxAttemptController(attempt)).resolves.toBeUndefined();
      // terminate only the disposable child that owns this exact kernel lease
      expect(process.kill('SIGKILL')).toBe(true);
      await exited;
      const release = await acquireStockOmxAttemptController(attempt);
      expect(release).toBeTypeOf('function');
      await expect(acquireStockOmxAttemptController(attempt)).resolves.toBeUndefined();
      await release!();
      const replacement = await acquireStockOmxAttemptController(attempt);
      expect(replacement).toBeTypeOf('function');
      await replacement!();
    } finally {
      if (process.exitCode === null && process.signalCode === null) { process.kill('SIGKILL'); await exited; }
    }
  });
  it('revokes a crash-before-spawn reservation and refuses a delayed holder', async () => {
    const { work, attempt, spec } = await fixture();
    expect(attempt).toMatchObject({
      claimId: expect.stringMatching(/^claim-[0-9a-f-]{36}$/u),
      agentId: 'agent-containment-test',
      holderGeneration: attempt.endpoint.generation,
      endpoint: { schema: 'rac-stock-omx-holder-control/v1', stateRoot: spec.stockOmx.stateRoot },
    });
    const reopened = await openStockOmxLaunchAttempt(attempt.attemptDirectory);
    expect(reopened).toEqual(attempt);
    // no direct containment may start before LaunchService journals its exact tagged pane
    await expect(transitionStockOmxLaunchAttempt(reopened, 'started')).rejects.toThrow();
    const recovered = await revokeStockOmxLaunchAttempt(reopened);
    expect(recovered).toMatchObject({ gate: 'revoked' });
    expect(recovered.prepared).toBeUndefined();
    const output = join(work, 'delayed-holder-output');
    await expect(prepareStockOmxContainment(
      spec,
      async () => undefined,
      { workingDirectory: work, attempt: reopened, testCommand: ['/usr/bin/python3', '-c', 'open(__import__("sys").argv[1],"x").write("ran")', output] },
    )).rejects.toThrow('not armed');
    expect(() => readFileSync(output)).toThrow();
    expect((await readdir(attempt.attemptDirectory)).sort()).toEqual(['attempt.json', 'controller.lock', 'revoked']);
  });

  it('preserves and rejects a partial prepared receipt without running the command', async () => {
    const { work, attempt, spec } = await fixture();
    const output = join(work, 'partial-output');
    await writeFile(join(attempt.attemptDirectory, 'prepared.json'), '{', { mode: 0o600, flag: 'wx' });
    await expect(prepareStockOmxContainment(
      spec,
      async () => undefined,
      { workingDirectory: work, attempt, testCommand: ['/usr/bin/python3', '-c', 'open(__import__("sys").argv[1],"x").write("ran")', output] },
    )).rejects.toThrow();
    expect(() => readFileSync(output)).toThrow();
    expect(await readFile(join(attempt.attemptDirectory, 'prepared.json'), 'utf8')).toBe('{');
    expect((await readdir(attempt.attemptDirectory)).sort()).toEqual(['attempt.json', 'controller.lock', 'prepared.json', 'revoked']);
    await expect(inspectStockOmxLaunchAttempt(attempt)).rejects.toThrow('evidence identity is invalid');
    // the irreversible pre-start gate proves no writer despite the preserved partial receipt
    await expect(observeRevokedStockOmxLaunchAttempt(attempt)).resolves.toEqual({ attempt, gate: 'revoked' });
  }, 20_000);

  it('settles a blocked holder after recovery wins the revocation race', async () => {
    const { work, attempt, spec } = await fixture();
    const output = join(work, 'revocation-race-output');
    const containment = await prepareStockOmxContainment(
      spec,
      async prepared => expect(prepared.namespaceInit.namespacePid).toBe(1),
      { workingDirectory: work, attempt, testCommand: ['/usr/bin/python3', '-c', 'open(__import__("sys").argv[1],"x").write("ran")', output] },
    );
    const recovery = await revokeStockOmxLaunchAttempt(attempt);
    expect(recovery).toMatchObject({ gate: 'revoked', monitorState: 'alive', namespaceInitState: 'alive' });
    await expect(containment.release()).rejects.toThrow('is revoked');
    expect(() => readFileSync(output)).toThrow();
    const settled = await inspectStockOmxLaunchAttempt(attempt);
    expect(settled).toMatchObject({
      gate: 'revoked',
      monitorState: expect.stringMatching(/^(?:absent|reused)$/u),
      namespaceInitState: expect.stringMatching(/^(?:absent|reused)$/u),
      terminal: { monitorExited: true, namespaceInitExited: true, remainingNamespaceProcesses: 0 },
    });
  }, 20_000);

  it('retains active and same-boot terminal proof with host and inner pid mapping', async () => {
    const { work, attempt, spec } = await fixture();
    await persistRoute(dirname(attempt.baseDirectory), attempt);
    const output = join(work, 'pid-map.json');
    const script = [
      'import json,os,subprocess,sys,time',
      'child=subprocess.Popen(["/usr/bin/python3","-c","import time;time.sleep(0.4)"])',
      'open(sys.argv[1],"x").write(json.dumps({"wrapperInner":os.getpid(),"childInner":child.pid}))',
      'time.sleep(0.5)',
    ].join(';');
    const containment = await prepareStockOmxContainment(
      spec,
      async prepared => expect(prepared.gate.generation).toBe(attempt.gateGeneration),
      { workingDirectory: work, attempt, testCommand: ['/usr/bin/python3', '-c', script, output] },
    );
    const active = await containment.release();
    const emitted = JSON.parse(await waitForFile(output)) as { wrapperInner: number; childInner: number };
    expect(emitted).toEqual({ wrapperInner: 2, childInner: 3 });
    expect(active.wrapper.namespacePid).toBe(emitted.wrapperInner);
    expect(active.wrapper.pid).toBeGreaterThan(2);
    const nspid = /^NSpid:\s+([\d\s]+)/mu.exec(readFileSync(`/proc/${active.wrapper.pid}/status`, 'utf8'))?.[1]?.trim().split(/\s+/u).map(Number);
    expect(nspid?.at(-1)).toBe(active.wrapper.namespacePid);
    const hostChildren = readFileSync(`/proc/${active.wrapper.pid}/task/${active.wrapper.pid}/children`, 'utf8').trim().split(/\s+/u).filter(Boolean).map(Number);
    expect(hostChildren).toHaveLength(1);
    const childNspid = /^NSpid:\s+([\d\s]+)/mu.exec(readFileSync(`/proc/${hostChildren[0]!}/status`, 'utf8'))?.[1]?.trim().split(/\s+/u).map(Number);
    expect(childNspid?.at(-1)).toBe(emitted.childInner);
    await containment.waitForExit();
    const snapshot = await inspectStockOmxLaunchAttempt(attempt);
    expect(snapshot).toMatchObject({
      gate: 'started',
      monitorState: expect.stringMatching(/^(?:absent|reused)$/u),
      namespaceInitState: expect.stringMatching(/^(?:absent|reused)$/u),
      active: { wrapper: { pid: active.wrapper.pid, namespacePid: 2 } },
      terminal: { monitorExited: true, namespaceInitExited: true, remainingNamespaceProcesses: 0 },
    });
    expect((await readdir(attempt.attemptDirectory)).sort()).toEqual([
      'active.json', 'attempt.json', 'controller.lock', 'holder-route.json', 'prepared.json', 'started', 'terminal.json',
    ]);
  }, 20_000);

  it('persists one exact fork request before its matching result', async () => {
    const { work, attempt, spec } = await fixture();
    await persistRoute(dirname(attempt.baseDirectory), attempt);
    const containment = await prepareStockOmxContainment(
      spec,
      async prepared => expect(prepared.gate.claimId).toBe(attempt.claimId),
      { workingDirectory: work, attempt, testCommand: ['/usr/bin/python3', '-c', 'import time;time.sleep(1)'] },
    );
    await containment.release();
    const request = {
      schema: 'rac-stock-omx-fork-request/v1' as const,
      attemptId: attempt.attemptId,
      claimId: attempt.claimId,
      requestId: 'rac-1',
      sourceThreadId: '019b076d-8465-7d12-a941-88b706c9205f',
      lastTurnId: 'turn-source',
      requestSha256: 'a'.repeat(64),
    };
    await expect(persistStockOmxForkRequest(attempt, { ...request, surplus: true } as never)).rejects.toThrow('receipt is invalid');
    await persistStockOmxForkRequest(attempt, request);
    // exclusive request evidence forbids a second native effect writer
    await expect(persistStockOmxForkRequest(attempt, request)).rejects.toThrow('owner is inactive');
    const result = {
      schema: 'rac-stock-omx-fork-result/v1' as const,
      request,
      childThreadId: '019b076d-8465-7d12-b260-eec7a2c15fc5',
      responseSha256: 'b'.repeat(64),
    };
    await expect(persistStockOmxForkResult(attempt, {
      ...result, request: { ...request, requestId: 'foreign-request' },
    })).rejects.toThrow('request changed');
    await persistStockOmxForkResult(attempt, result);
    // exact immutable readback is the only result that recovery may consume
    await expect(readStockOmxLaunchAttemptEvidence(attempt)).resolves.toMatchObject({ forkRequest: request, forkResult: result });
    await expect(persistStockOmxForkResult(attempt, result)).rejects.toThrow('owner is inactive');
    await containment.waitForExit();
    expect((await readdir(attempt.attemptDirectory)).sort()).toEqual([
      'active.json', 'attempt.json', 'controller.lock', 'fork-request.json', 'fork-result.json',
      'holder-route.json', 'prepared.json', 'started', 'terminal.json',
    ]);
  }, 20_000);
});
