import { spawn, type ChildProcess } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createStockOmxHolderEndpoint,
  createStockOmxRetirementProof,
  normalizeStockOmxContainedEnvironment,
  readStockOmxContainedHolderLaunchDescriptor,
  retireStockOmxForkCreator,
  stockOmxContainedHolderArguments,
  stockOmxHolderArguments,
  stockOmxHolderArgv,
  writeStockOmxContainedHolderLaunchDescriptor,
  type StockOmxHolderEndpoint,
} from '../src/transports/stock-omx-holder-control.js';
import type { StockOmxOwnerReceipt } from '../src/transports/stock-omx-owner.js';
import { connectHolder, type LineChannel } from '../src/transports/structured.js';
import { inspectStockOmxLaunchAttempt, persistStockOmxContainedHolderRoute, reserveStockOmxLaunchAttempt } from '../src/transports/stock-omx-launch-attempt.js';

const roots: string[] = [];
const processes: ChildProcess[] = [];
const channels: LineChannel[] = [];

// remove every bounded test fixture and process after each case
afterEach(async () => {
  // close connected holder clients before removing their sockets
  for (const channel of channels.splice(0)) channel.close();
  // terminate only test-owned holders that failed to settle naturally
  for (const child of processes.splice(0)) {
    // an already exited process needs no signal
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  }
  // remove only roots created by this test file
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

// wait for one deterministic local condition without hiding an unbounded test hang
async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  // poll only until the fixed deadline
  while (Date.now() < deadline) {
    // the first successful observation settles the wait
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('condition did not settle');
}

// read the public boot-qualified identity used by the real holder protocol
function processIdentity(pid: number): StockOmxOwnerReceipt['wrapper'] {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const close = stat.lastIndexOf(')');
  const fields = stat.slice(close + 2).trim().split(/\s+/u);
  const status = readFileSync(`/proc/${pid}/status`, 'utf8');
  const uid = Number(/^Uid:\s+(\d+)/mu.exec(status)?.[1]);
  return {
    pid, startTime: fields[19]!,
    bootId: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(), uid,
  };
}

// resolve when one child exits and retain its exact code and signal
async function exited(child: ChildProcess): Promise<Readonly<{ code: number | null; signal: NodeJS.Signals | null }>> {
  // an already settled child can be returned without another listener
  if (child.exitCode !== null || child.signalCode !== null) return { code: child.exitCode, signal: child.signalCode };
  return await new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
}

describe('stock OMX holder control', () => {
  it('keeps the generic holder argv separate from the typed stock lifecycle arguments', () => {
    const control: StockOmxHolderEndpoint = {
      schema: 'rac-stock-omx-holder-control/v1', socket: '/tmp/control.sock',
      stateRoot: '/tmp/root/.omx/state', generation: 'generation-1',
    };
    expect(stockOmxHolderArguments('/tmp/data.sock', control, ['omx', 'exec'])).toEqual([
      '/tmp/data.sock', '--stock-omx-holder', '/tmp/control.sock', '/tmp/root/.omx/state',
      'generation-1', '--', 'omx', 'exec',
    ]);
    expect(() => stockOmxHolderArguments('/tmp/data.sock', { ...control, socket: '/tmp/data.sock' }, ['omx'])).toThrow('launch is invalid');
    const generated = createStockOmxHolderEndpoint('/tmp/private-holders', '/tmp/root/.omx/state');
    expect(generated).toMatchObject({
      schema: 'rac-stock-omx-holder-control/v1', stateRoot: '/tmp/root/.omx/state',
      socket: expect.stringMatching(/^\/tmp\/private-holders\/c-[0-9a-f-]{36}\.sock$/u),
      generation: expect.stringMatching(/^[0-9a-f-]{36}$/u),
    });
  });

  it('persists only one bounded contained launch descriptor and passes its exact path', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-stock-holder-descriptor-'));
    roots.push(root);
    const attemptDirectory = join(root, 'attempt');
    const workingDirectory = join(root, 'work');
    const home = join(root, 'home');
    const codexHome = join(home, '.codex');
    const omxRoot = join(root, 'omx');
    // all explicit fixture coordinates remain private and canonical
    for (const path of [attemptDirectory, workingDirectory, home, codexHome, omxRoot]) await mkdir(path, { recursive: true, mode: 0o700 });
    const spec = {
      program: '/usr/bin/env',
      args: ['/usr/bin/omx', '--direct', 'app-server', '--listen', 'stdio://'],
      env: { PATH: '/fixture/bin:/usr/bin', HOME: home, CODEX_HOME: codexHome },
      stockOmx: {
        omxRoot, stateRoot: join(omxRoot, '.omx/state'), wrapperProgram: '/usr/bin/omx', codexProgram: '/usr/bin/codex',
        bootstrapStopper: {
          eventName: 'sessionStart' as const, source: 'sessionFlags' as const, sessionFlagGroupOrder: 0,
          matcher: 'startup|resume|clear' as const, command: '/usr/bin/false', async: false as const,
          onFailure: 'block' as const, timeoutSec: 10 as const,
        },
      },
    };
    const descriptor = await writeStockOmxContainedHolderLaunchDescriptor(attemptDirectory, workingDirectory, spec);
    expect(descriptor).toBe(join(attemptDirectory, 'holder-launch.json'));
    expect((await stat(descriptor)).mode & 0o777).toBe(0o600);
    await expect(readStockOmxContainedHolderLaunchDescriptor(descriptor)).resolves.toEqual({
      schema: 'rac-stock-omx-contained-holder-launch/v1', attemptDirectory, workingDirectory, spec,
    });
    expect(stockOmxContainedHolderArguments(join(root, 'holder.sock'), descriptor)).toEqual([
      join(root, 'holder.sock'), '--stock-omx-contained-holder', descriptor,
    ]);
    // an identical retry reuses the frozen descriptor, while changed bytes cannot replace it
    await expect(writeStockOmxContainedHolderLaunchDescriptor(attemptDirectory, workingDirectory, spec)).resolves.toBe(descriptor);
    await expect(writeStockOmxContainedHolderLaunchDescriptor(attemptDirectory, workingDirectory, {
      ...spec, env: { ...spec.env, HOME: join(root, 'other-home') },
    })).rejects.toThrow();
    expect((await readStockOmxContainedHolderLaunchDescriptor(descriptor)).spec.env).toEqual(spec.env);
    const refusedDirectory = join(root, 'refused-attempt');
    await mkdir(refusedDirectory, { mode: 0o700 });
    await expect(writeStockOmxContainedHolderLaunchDescriptor(refusedDirectory, workingDirectory, {
      ...spec, env: { ...spec.env, OPENAI_API_KEY: 'must-not-persist' },
    })).rejects.toThrow('environment is invalid');
    await expect(writeStockOmxContainedHolderLaunchDescriptor(refusedDirectory, workingDirectory, {
      ...spec, setup: 'echo must-not-persist',
    })).rejects.toThrow('setup is unsupported');
    expect(await readdir(refusedDirectory)).toEqual([]);
    const relay = 'http://127.0.0.1:43123';
    expect(normalizeStockOmxContainedEnvironment({
      ...spec.env, HTTP_PROXY: relay, HTTPS_PROXY: relay, ALL_PROXY: relay, NO_PROXY: '127.0.0.1,localhost',
    })).toMatchObject({ HTTP_PROXY: relay, HTTPS_PROXY: relay, ALL_PROXY: relay, NO_PROXY: '127.0.0.1,localhost' });
    expect(() => normalizeStockOmxContainedEnvironment({
      ...spec.env, HTTP_PROXY: 'http://example.com:80', HTTPS_PROXY: relay, ALL_PROXY: relay, NO_PROXY: '127.0.0.1,localhost',
    })).toThrow('relay environment is invalid');
    expect(() => normalizeStockOmxContainedEnvironment({ ...spec.env, HTTP_PROXY: relay })).toThrow('relay environment is invalid');
  });

  it('retires one exact wrapper and native child through EOF with new SessionEnd evidence', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-stock-holder-'));
    roots.push(root);
    const dataSocket = join(root, 'data.sock');
    const controlSocket = join(root, 'control.sock');
    const stateRoot = join(root, 'conversation', '.omx', 'state');
    const logs = join(root, 'conversation', '.omx', 'logs');
    const info = join(root, 'processes.json');
    await mkdir(stateRoot, { recursive: true, mode: 0o700 });
    await mkdir(logs, { recursive: true, mode: 0o700 });
    const ownerId = 'owner-session-1';
    const wrapperScript = [
      "const { spawn } = require('node:child_process')",
      "const { appendFileSync, rmSync, writeFileSync } = require('node:fs')",
      'const [info, stateRoot, logs, ownerId] = process.argv.slice(1)',
      "const native = spawn(process.execPath, ['-e', `process.stdin.resume(); process.stdin.once('end', () => process.exit(0))`], { stdio: ['pipe', 'ignore', 'ignore'] })",
      "writeFileSync(stateRoot + '/session.json', JSON.stringify({ session_id: ownerId, pid: process.pid }))",
      'writeFileSync(info, JSON.stringify({ wrapper: process.pid, child: native.pid }))',
      'process.stdin.resume()',
      "process.stdin.once('end', () => { native.stdin.end(); native.once('close', () => { appendFileSync(logs + '/omx-2026-12-08.jsonl', JSON.stringify({ event: 'session_end', session_id: ownerId }) + '\\n'); rmSync(stateRoot + '/session.json'); process.exit(0) }) })",
    ].join(';');
    const control: StockOmxHolderEndpoint = {
      schema: 'rac-stock-omx-holder-control/v1', socket: controlSocket,
      stateRoot, generation: 'generation-test-1',
    };
    const command = stockOmxHolderArgv(dataSocket, control, [process.execPath, '-e', wrapperScript, info, stateRoot, logs, ownerId]);
    const holder = spawn(command[0]!, command.slice(1), { stdio: ['ignore', 'ignore', 'pipe'] });
    processes.push(holder);
    await waitFor(() => {
      try { return JSON.parse(readFileSync(info, 'utf8')).child > 1; } catch { return false; }
    });
    const pids = JSON.parse(await readFile(info, 'utf8')) as { wrapper: number; child: number };
    const owner: StockOmxOwnerReceipt = {
      schema: 'rac-stock-omx-owner-evidence/v1', ownerId,
      threadId: '0190abcd-1234-7abc-8abc-1234567890ab', turnId: 'turn-1',
      wrapper: processIdentity(pids.wrapper), child: processIdentity(pids.child),
      lineageToken: 'lineage-1', history: { startIndex: 0, reconciledIndex: 1 },
    };

    // the child identity can appear before the holder binds its two listening endpoints
    await waitFor(() => {
      try { return lstatSync(controlSocket).isSocket() && lstatSync(dataSocket).isSocket(); } catch { return false; }
    });
    const untrustedClosed = await new Promise<boolean>(resolve => {
      const untrusted = connect(controlSocket);
      untrusted.once('connect', () => untrusted.write('{"schema":"rac-stock-omx-holder-retire/v1","action":"exec"}\n'));
      untrusted.once('close', () => resolve(true));
      untrusted.once('error', () => resolve(false));
    });
    expect(untrustedClosed).toBe(true);
    expect(processIdentity(pids.wrapper)).toEqual(owner.wrapper);
    expect(processIdentity(pids.child)).toEqual(owner.child);

    const first = await connectHolder(dataSocket, { attempts: 100, intervalMs: 10 });
    expect(first).toBeDefined();
    channels.push(first!.channel);
    let firstClosed = false;
    first!.channel.onClose(() => { firstClosed = true; });
    const competitorClosed = await new Promise<boolean>(resolve => {
      const competitor = connect(dataSocket);
      competitor.once('connect', () => competitor.write('{"from":0}\n'));
      competitor.once('close', () => resolve(true));
      competitor.once('error', () => resolve(false));
    });
    expect(competitorClosed).toBe(true);
    expect(firstClosed).toBe(false);

    const retirement = await retireStockOmxForkCreator(control, {
      stateRoot, ownerId, wrapper: owner.wrapper, child: owner.child,
    }, 10_000);
    expect(retirement).toEqual({
      schema: 'rac-stock-omx-fork-creator-retirement/v1', stateRoot, ownerId,
      wrapper: owner.wrapper, child: owner.child, shutdown: 'stdin-eof', returnCode: 0,
      sessionEndObserved: true, wrapperExited: true, childExited: true, remainingDescendants: 0,
    });
    await expect(exited(holder)).resolves.toEqual({ code: 0, signal: null });
    expect(() => readFileSync(`/proc/${pids.wrapper}/stat`)).toThrow();
    expect(() => readFileSync(`/proc/${pids.child}/stat`)).toThrow();
    expect(await readFile(join(logs, 'omx-2026-12-08.jsonl'), 'utf8')).toContain('"event":"session_end"');

    const proof = createStockOmxRetirementProof(retirement!, owner, {
      rootId: 'root-12345678-1234-4abc-8abc-1234567890ab', generation: 2,
    }, new Date('2026-12-08T12:00:00.000Z'));
    expect(proof).toMatchObject({
      schema: 'rac-stock-omx-retirement-proof/v1', threadId: owner.threadId,
      rootId: 'root-12345678-1234-4abc-8abc-1234567890ab', recordGeneration: 2,
      ownerId, wrapper: owner.wrapper, child: owner.child,
      basis: 'graceful-stop-receipt', retiredAt: '2026-12-08T12:00:00.000Z',
    });
    expect(proof.proofId).toMatch(/^retirement-[0-9a-f-]{36}$/u);
  }, 20_000);

  it('reports the contained wrapper and requires namespace terminal proof for graceful retirement', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-stock-contained-holder-'));
    roots.push(root);
    const dataSocket = join(root, 'holders', 'contained-holder-agent.sock');
    const holders = join(root, 'holders');
    const attempts = join(root, 'attempts');
    const work = join(root, 'work');
    const home = join(root, 'home');
    const codexHome = join(home, '.codex');
    const omxRoot = join(root, 'omx');
    const stateRoot = join(omxRoot, '.omx', 'state');
    const logs = join(omxRoot, '.omx', 'logs');
    const wrapper = join(root, 'fixture-omx.py');
    const receivedInput = join(work, 'received-input.jsonl');
    const sourceThreadId = '019b076d-8465-7d12-a941-88b706c9205f';
    const childThreadId = '019b076d-8465-7d12-b260-eec7a2c15fc5';
    const lastTurnId = 'turn-source';
    const forkRequest = {
      id: 'holder-fork-1', method: 'thread/fork',
      params: { threadId: sourceThreadId, lastTurnId },
    };
    // all containment-writable coordinates are explicit owner-private fixture paths
    for (const path of [holders, attempts, work, home, codexHome, omxRoot, stateRoot, logs]) await mkdir(path, { recursive: true, mode: 0o700 });
    const ownerId = 'contained-owner-1';
    const wrapperScript = `#!/usr/bin/python3
import json,os,subprocess,sys
native=subprocess.Popen(['/usr/bin/sleep','60'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
state_root=os.environ['OMX_STATE_ROOT']
open(state_root + '/session.json', 'x').write(json.dumps({'session_id':${JSON.stringify(ownerId)}}))
payload=b''
for line in sys.stdin.buffer:
 payload += line
 request=json.loads(line)
 if request.get('method') == 'thread/fork':
  child={'id':${JSON.stringify(childThreadId)},'sessionId':${JSON.stringify(childThreadId)},'forkedFromId':${JSON.stringify(sourceThreadId)},'parentThreadId':None,'ephemeral':False,'cwd':${JSON.stringify(work)},'turns':[{'id':${JSON.stringify(lastTurnId)},'status':'completed'}]}
  print(json.dumps({'id':request['id'],'result':{'thread':child}},separators=(',',':')),flush=True)
open(${JSON.stringify(receivedInput)}, 'xb').write(payload)
native.terminate()
native.wait()
logs=state_root.removesuffix('/state') + '/logs'
open(logs + '/omx-2026-12-08.jsonl', 'a').write(json.dumps({'event':'session_end','session_id':${JSON.stringify(ownerId)}}) + '\\n')
os.unlink(state_root + '/session.json')
`;
    await writeFile(wrapper, wrapperScript, { mode: 0o700, flag: 'wx' });
    await chmod(wrapper, 0o700);
    const attempt = await reserveStockOmxLaunchAttempt(attempts, { agentId: 'contained-holder-agent', holderDirectory: holders, stateRoot });
    await persistStockOmxContainedHolderRoute(attempt, {
      schema: 'rac-stock-omx-contained-holder-route/v1', attemptId: attempt.attemptId,
      claimId: attempt.claimId, agentId: attempt.agentId, dataSocket,
      controlSocket: attempt.endpoint.socket, pane: '%1', tmuxSocket: join(root, 'tmux.sock'),
      generationTag: attempt.gateGeneration,
    });
    const spec = {
      program: '/usr/bin/env', args: [wrapper, '--direct', 'app-server', '--listen', 'stdio://'],
      env: { PATH: '/fixture/bin:/usr/bin', HOME: home, CODEX_HOME: codexHome, OMX_STATE_ROOT: stateRoot },
      stockOmx: {
        omxRoot, stateRoot, wrapperProgram: wrapper, codexProgram: '/usr/bin/false',
        bootstrapStopper: {
          eventName: 'sessionStart' as const, source: 'sessionFlags' as const, sessionFlagGroupOrder: 0,
          matcher: 'startup|resume|clear' as const, command: '/usr/bin/false', async: false as const,
          onFailure: 'block' as const, timeoutSec: 10 as const,
        },
      },
    };
    const descriptor = await writeStockOmxContainedHolderLaunchDescriptor(attempt.attemptDirectory, work, spec);
    const holderEntry = new URL('../src/transports/holder.ts', import.meta.url).pathname;
    const tsxEntry = new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url).pathname;
    const holder = spawn(process.execPath, [tsxEntry, holderEntry, ...stockOmxContainedHolderArguments(dataSocket, descriptor)], {
      cwd: work, env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, stdio: ['ignore', 'ignore', 'pipe'],
    });
    let holderError = '';
    holder.stderr?.setEncoding('utf8');
    holder.stderr?.on('data', (chunk: string) => { holderError += chunk; });
    processes.push(holder);
    const connected = await connectHolder(dataSocket, { attempts: 500, intervalMs: 10 });
    const observedAttempt = await inspectStockOmxLaunchAttempt(attempt).catch(error => ({ error: String(error) }));
    expect(connected, `${holderError}\n${JSON.stringify(observedAttempt)}`).toBeDefined();
    channels.push(connected!.channel);
    const active = (await inspectStockOmxLaunchAttempt(attempt)).active;
    expect(active).toBeDefined();
    expect(connected!.hello).toMatchObject({ pid: active!.wrapper.pid, startTime: active!.wrapper.startTime });
    expect(connected!.hello.pid).not.toBe(holder.pid);
    await waitFor(() => {
      try { return readFileSync(`/proc/${active!.wrapper.pid}/task/${active!.wrapper.pid}/children`, 'utf8').trim() !== ''; } catch { return false; }
    });
    const nativePid = Number(readFileSync(`/proc/${active!.wrapper.pid}/task/${active!.wrapper.pid}/children`, 'utf8').trim());
    const delivered = new Promise<string>(resolve => connected!.channel.onLine(resolve));
    connected!.channel.send(JSON.stringify(forkRequest));
    const response = JSON.parse(await delivered) as { id: string; result: { thread: { id: string } } };
    expect(response).toMatchObject({ id: forkRequest.id, result: { thread: { id: childThreadId } } });
    const beforeRetirement = await inspectStockOmxLaunchAttempt(attempt);
    expect(beforeRetirement).toMatchObject({
      forkRequest: {
        attemptId: attempt.attemptId, claimId: attempt.claimId, requestId: forkRequest.id,
        sourceThreadId: forkRequest.params.threadId, lastTurnId: forkRequest.params.lastTurnId,
      },
      forkResult: { request: { requestId: forkRequest.id }, childThreadId },
    });
    const retirement = await retireStockOmxForkCreator(attempt.endpoint, {
      stateRoot, ownerId, wrapper: processIdentity(active!.wrapper.pid), child: processIdentity(nativePid),
    }, 25_000);
    const afterRetirement = await inspectStockOmxLaunchAttempt(attempt).catch(error => ({ error: String(error) }));
    const lifecycleLog = await readFile(join(logs, 'omx-2026-12-08.jsonl'), 'utf8').catch(() => 'absent');
    expect(retirement, `${holderError}\nlog=${lifecycleLog}\n${JSON.stringify(afterRetirement)}`).toMatchObject({
      schema: 'rac-stock-omx-fork-creator-retirement/v1', ownerId, shutdown: 'stdin-eof', returnCode: 0,
      sessionEndObserved: true, wrapperExited: true, childExited: true, remainingDescendants: 0,
    });
    await expect(exited(holder)).resolves.toEqual({ code: 0, signal: null });
    const terminal = await inspectStockOmxLaunchAttempt(attempt);
    expect(terminal).toMatchObject({
      gate: 'started', active: { wrapper: { pid: connected!.hello.pid } },
      forkRequest: { requestId: forkRequest.id }, forkResult: { childThreadId },
      terminal: { monitorExited: true, namespaceInitExited: true, remainingNamespaceProcesses: 0 },
    });
    expect(await readFile(receivedInput, 'utf8')).toBe(`${JSON.stringify(forkRequest)}\n`);
  }, 30_000);
});
