import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { NativeStockOmxProcessSpec } from '../src/adapters/native-codex-launch.js';
import { prepareStockOmxContainment } from '../src/transports/stock-omx-containment.js';
import { pinManagedStockOmx } from '../src/transports/stock-omx-holder-control.js';
import { persistStockOmxContainedHolderRoute, reserveStockOmxLaunchAttempt, type StockOmxLaunchAttempt } from '../src/transports/stock-omx-launch-attempt.js';

const roots: string[] = [];

// remove only private roots allocated by this test file
afterEach(async () => {
  // each recorded root is an exact disposable test allocation
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

// a retained launch keeps its exact program and native cache across a selector change
it('pins an enrolled stock launch to one physical release and refuses aliased cache or executable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rac-pinned-omx-'));
  roots.push(root);
  const node = join(root, 'node');
  const entry = 'lib/node_modules/oh-my-codex/dist/cli/omx.js';
  const generations = ['a'.repeat(24), 'b'.repeat(24)];
  await writeFile(node, 'node fixture', { mode: 0o700 });
  for (const generation of generations) {
    const release = join(root, 'releases', generation);
    await mkdir(join(release, 'lib/node_modules/oh-my-codex/dist/cli'), { recursive: true, mode: 0o700 });
    await mkdir(join(release, 'cache'), { mode: 0o700 });
    await writeFile(join(release, entry), 'cli fixture', { mode: 0o700 });
  }
  const current = join(root, 'current');
  const pin = () => pinManagedStockOmx(root, node, join(current, entry), join(current, 'cache'), {
    uid: process.getuid!(), realpath: path => realpathSync(path), readlink: path => readlinkSync(path), lstat: path => lstatSync(path)
  });
  await symlink('releases/' + generations[0], current);
  const earlier = pin();
  await unlink(current);
  await symlink('releases/' + generations[1], current);
  const later = pin();
  expect(earlier).toEqual({ node, program: join(root, 'releases', generations[0]!, entry), cache: join(root, 'releases', generations[0]!, 'cache') });
  expect(later).toEqual({ node, program: join(root, 'releases', generations[1]!, entry), cache: join(root, 'releases', generations[1]!, 'cache') });
  await rm(later.cache, { recursive: true });
  await symlink(earlier.cache, later.cache);
  expect(pin).toThrow('managed directory');
});

// create one fully explicit stock-shaped spec without any credential environment
async function fixture(): Promise<Readonly<{ root: string; work: string; attempt: StockOmxLaunchAttempt; spec: NativeStockOmxProcessSpec }>> {
  const root = await mkdtemp(join(tmpdir(), 'rac-stock-containment-'));
  roots.push(root);
  await chmod(root, 0o700);
  const work = join(root, 'work');
  const home = join(root, 'home');
  const codex = join(home, '.codex');
  const omx = join(root, 'omx');
  const temp = join(root, 'tmp');
  const attempts = join(root, 'attempts');
  const holders = join(root, 'holders');
  // every writable mount is an exact owned directory
  for (const path of [work, home, codex, omx, temp, attempts, holders]) await mkdir(path, { recursive: true, mode: 0o700 });
  const attempt = await reserveStockOmxLaunchAttempt(attempts, {
    agentId: 'agent-containment-test', holderDirectory: holders, stateRoot: join(omx, '.omx/state'),
  });
  await persistStockOmxContainedHolderRoute(attempt, {
    schema: 'rac-stock-omx-contained-holder-route/v1', attemptId: attempt.attemptId,
    claimId: attempt.claimId, agentId: attempt.agentId, dataSocket: join(holders, `${attempt.agentId}.sock`),
    controlSocket: attempt.endpoint.socket, pane: '%1', tmuxSocket: join(root, 'tmux.sock'),
    generationTag: attempt.gateGeneration,
  });
  return {
    root,
    work,
    attempt,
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

// wait for one exact test-owned file without hiding an unbounded hang
async function waitForFile(path: string): Promise<string> {
  const deadline = Date.now() + 5_000;
  // poll only through the fixed test deadline
  while (Date.now() < deadline) {
    try {
      return await readFile(path, 'utf8');
    } catch {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  throw new Error('test output was not observed');
}

describe('stock OMX PID namespace containment', () => {
  // native pipe children need a working null device before exec
  it('supports null stdin and a normal native command inside the holder', async () => {
    const { work, attempt, spec } = await fixture();
    const output = join(work, 'stdio.json');
    const script = [
      'import json,os,pty,subprocess,sys,time',
      'result={}',
      'try:',
      '    fd=os.open("/dev/null",os.O_RDWR)',
      '    os.close(fd)',
      '    master,slave=pty.openpty()',
      '    os.close(master)',
      '    os.close(slave)',
      '    child=subprocess.run(["/usr/bin/pwd"],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE)',
      '    result={"nullDevice":True,"pty":True,"expectedOutput":child.returncode==0 and child.stdout==os.getcwd().encode()+b"\\n" and child.stderr==b""}',
      'except OSError as error:',
      '    result={"errno":error.errno}',
      'open(sys.argv[1],"x").write(json.dumps(result))',
      'time.sleep(0.5)'
    ].join('\n');
    const containment = await prepareStockOmxContainment(spec, async () => undefined,
      { workingDirectory: work, attempt, testCommand: ['/usr/bin/python3', '-c', script, output] });
    await containment.release();
    try {
      expect(JSON.parse(await waitForFile(output))).toEqual({ nullDevice: true, pty: true, expectedOutput: true });
      expect(await containment.waitForExit()).toMatchObject({ remainingNamespaceProcesses: 0 });
    } catch (error) {
      await containment.abort();
      throw error;
    }
  });

  it('persists PID one before release and clears ambient credentials', async () => {
    const { root, work, attempt, spec } = await fixture();
    const output = join(work, 'result.json');
    const script = [
      'import json,os,sys',
      'open(sys.argv[1],"x").write(json.dumps({"keys":sorted(os.environ),"sentinel":os.environ.get("AMBIENT_SECRET")}))',
      'import time;time.sleep(0.5)',
    ].join(';');
    const previous = process.env.AMBIENT_SECRET;
    process.env.AMBIENT_SECRET = 'must-not-cross';
    try {
      await expect(prepareStockOmxContainment(
        { ...spec, env: { ...spec.env, OPENAI_API_KEY: 'explicit-secret' } },
        async () => undefined,
        { workingDirectory: work, attempt, testCommand: ['/usr/bin/true'] },
      )).rejects.toThrow('environment is invalid');
      expect((await readdir(attempt.attemptDirectory)).sort()).toEqual(['armed', 'attempt.json', 'controller.lock', 'holder-route.json']);
      const containment = await prepareStockOmxContainment(spec, async prepared => {
        expect(prepared.namespaceInit.namespacePid).toBe(1);
        expect(prepared.namespaceInit.pidNamespace).toBe(prepared.pidNamespace);
        expect(prepared.monitor.pid).not.toBe(prepared.namespaceInit.pid);
        expect(prepared.gate).toMatchObject({ generation: attempt.gateGeneration, attemptDirectory: attempt.attemptDirectory });
        expect((await readdir(attempt.attemptDirectory)).sort()).toEqual(['armed', 'attempt.json', 'controller.lock', 'holder-route.json', 'prepared.json']);
        expect(() => readFileSync(output)).toThrow();
      }, { workingDirectory: work, attempt, testCommand: ['/usr/bin/python3', '-c', script, output] });
      expect(() => readFileSync(output)).toThrow();
      const active = await containment.release();
      expect((await readdir(attempt.attemptDirectory)).sort()).toEqual(['active.json', 'attempt.json', 'controller.lock', 'holder-route.json', 'prepared.json', 'started']);
      expect(active.wrapper.namespacePid).toBe(2);
      expect(active.wrapper.parentPid).toBe(active.prepared.namespaceInit.pid);
      expect(active.wrapper.processGroupId).toBe(active.wrapper.pid);
      expect(active.wrapper.sessionId).toBe(active.wrapper.pid);
      const observed = JSON.parse(await waitForFile(output)) as { keys: string[]; sentinel?: string };
      expect(observed.sentinel).toBeNull();
      expect(observed.keys).toEqual(['CODEX_HOME', 'HOME', 'LANG', 'PATH', 'PWD', 'TMPDIR']);
      const proof = await containment.waitForExit();
      expect(proof).toMatchObject({ monitorExited: true, namespaceInitExited: true, remainingNamespaceProcesses: 0, monitorExit: { code: 0, signal: null } });
    } finally {
      // restore only the test's ambient sentinel
      if (previous === undefined) delete process.env.AMBIENT_SECRET;
      else process.env.AMBIENT_SECRET = previous;
    }
  }, 20_000);

  it('kills one exact monitor and retires a session-escaped descendant', async () => {
    const { root, work, attempt, spec } = await fixture();
    const output = join(work, 'pids.json');
    const script = [
      'import json,os,subprocess,sys,time',
      'child=subprocess.Popen(["/usr/bin/setsid","/usr/bin/python3","-c","import time;time.sleep(60)"])',
      'open(sys.argv[1],"x").write(json.dumps({"wrapper":os.getpid(),"child":child.pid}))',
      'time.sleep(60)',
    ].join(';');
    const containment = await prepareStockOmxContainment(spec, async prepared => {
      expect(prepared.namespaceInit.namespacePid).toBe(1);
      expect(() => readFileSync(output)).toThrow();
    }, { workingDirectory: work, attempt, testCommand: ['/usr/bin/python3', '-c', script, output] });
    const active = await containment.release();
    const pids = JSON.parse(await waitForFile(output)) as { wrapper: number; child: number };
    expect(pids).toEqual({ wrapper: 2, child: 3 });
    expect(active.wrapper.namespacePid).toBe(pids.wrapper);
    const proof = await containment.abort();
    expect((await readdir(attempt.attemptDirectory)).sort()).toEqual(['active.json', 'attempt.json', 'controller.lock', 'holder-route.json', 'prepared.json', 'started', 'terminal.json']);
    expect(proof).toMatchObject({ monitorExited: true, namespaceInitExited: true, remainingNamespaceProcesses: 0, monitorExit: { signal: 'SIGKILL' } });
  }, 20_000);

  it('never releases the command when durable prepared persistence fails', async () => {
    const { work, attempt, spec } = await fixture();
    const output = join(work, 'must-not-exist');
    await expect(prepareStockOmxContainment(
      spec,
      async prepared => {
        expect(prepared.namespaceInit.namespacePid).toBe(1);
        throw new Error('injected persistence refusal');
      },
      { workingDirectory: work, attempt, testCommand: ['/usr/bin/python3', '-c', 'open(__import__("sys").argv[1],"x").write("ran")', output] },
    )).rejects.toThrow('injected persistence refusal');
    expect(() => readFileSync(output)).toThrow();
    expect((await readdir(attempt.attemptDirectory)).sort()).toEqual(['attempt.json', 'controller.lock', 'holder-route.json', 'prepared.json', 'revoked', 'terminal.json']);
  }, 20_000);

  it('revokes a blocked attempt before exact monitor retirement', async () => {
    const { work, attempt, spec } = await fixture();
    const output = join(work, 'must-not-run-after-abort');
    const containment = await prepareStockOmxContainment(
      spec,
      async prepared => {
        expect(prepared.gate.generation).toBe(attempt.gateGeneration);
        expect((await readdir(attempt.attemptDirectory)).sort()).toEqual(['armed', 'attempt.json', 'controller.lock', 'holder-route.json', 'prepared.json']);
      },
      { workingDirectory: work, attempt, testCommand: ['/usr/bin/python3', '-c', 'open(__import__("sys").argv[1],"x").write("ran")', output] },
    );
    const proof = await containment.abort();
    expect(proof).toMatchObject({ monitorExited: true, namespaceInitExited: true, remainingNamespaceProcesses: 0 });
    expect((await readdir(attempt.attemptDirectory)).sort()).toEqual(['attempt.json', 'controller.lock', 'holder-route.json', 'prepared.json', 'revoked', 'terminal.json']);
    expect(() => readFileSync(output)).toThrow();
  }, 20_000);

  it('preserves host filesystem permissions without adding or removing write authority', async () => {
    const { root, work, attempt, spec } = await fixture();
    const writable = join(root, 'custom-writable');
    const readonly = join(root, 'custom-readonly');
    const output = join(work, 'policy.json');
    await writeFile(readonly, 'retained', { mode: 0o400, flag: 'wx' });
    const script = [
      'import json,sys,time',
      'open(sys.argv[1],"x").write("written")',
      'denied=False',
      'try:',
      ' open(sys.argv[2],"w").write("changed")',
      'except PermissionError:',
      ' denied=True',
      'open(sys.argv[3],"x").write(json.dumps({"denied":denied}))',
      'time.sleep(0.5)',
    ].join('\n');
    try {
      const containment = await prepareStockOmxContainment(
        spec,
        async prepared => expect(prepared.namespaceInit.namespacePid).toBe(1),
        { workingDirectory: work, attempt, testCommand: ['/usr/bin/python3', '-c', script, writable, readonly, output] },
      );
      await containment.release();
      expect(JSON.parse(await waitForFile(output))).toEqual({ denied: true });
      expect(await readFile(writable, 'utf8')).toBe('written');
      expect(await readFile(readonly, 'utf8')).toBe('retained');
      await containment.waitForExit();
    } finally {
      // restore only the test-owned file so fixture cleanup remains deterministic
      await chmod(readonly, 0o600);
    }
  }, 20_000);
});
