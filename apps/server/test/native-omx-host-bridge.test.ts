import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough, type Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  runNativeOmxHostBridge,
  runNativeOmxHostReconnectBridge,
  readNativeOmxHostLaunchDescriptor,
  type NativeOmxHostBridgeConfig,
  type NativeOmxHostLaunchDescriptor,
  type NativeOmxHostReconnectConfig,
} from '../src/transports/native-omx-host-bridge.js';
import type { NativeOmxOwnerProof } from '../src/transports/native-omx-control.js';
import type { NativeOmxArtifacts } from '../src/transports/native-omx-artifacts.js';
import { NativeOmxDurableOwner } from '../src/transports/native-omx-durable-owner.js';
import { NativeOmxOwnerStore } from '../src/transports/native-omx-owner-store.js';

const digest = `sha256:${'a'.repeat(64)}`;
const capability = 'private_capability_0123456789abcdef';
const fixtureSupervisor = fileURLToPath(new URL('./fixtures/native-omx-supervisor.mjs', import.meta.url));
const artifacts: NativeOmxArtifacts = {
  launcher: { root: dirname(fixtureSupervisor), entrypoint: fixtureSupervisor, expectedDigest: `sha256:${'c'.repeat(64)}` },
  plugin: { root: '/fixture/plugin', expectedDigest: digest },
};
const roots: string[] = [];

/** collect exact output lines without imposing a second protocol parser */
function lineProbe(stream: Readable): Readonly<{ all: string[]; next(): Promise<unknown> }> {
  const all: string[] = [];
  const queued: string[] = [];
  const waiters: Array<(line: string) => void> = [];
  let pending = '';
  stream.setEncoding('utf8');
  stream.on('data', chunk => {
    pending += chunk as string;
    let newline = pending.indexOf('\n');
    // deliver every complete line in stream order
    while (newline >= 0) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      all.push(line);
      const waiter = waiters.shift();
      // retain output until a consumer asks for it
      if (waiter === undefined) queued.push(line); else waiter(line);
      newline = pending.indexOf('\n');
    }
  });
  return {
    all,
    next: async () => {
      const line = queued.shift() ?? await new Promise<string>(resolveLine => { waiters.push(resolveLine); });
      return JSON.parse(line) as unknown;
    },
  };
}

/** send one request over a fresh private control connection */
async function controlRequest(path: string, request: unknown): Promise<Record<string, unknown>> {
  return await new Promise<Record<string, unknown>>((resolveResponse, rejectResponse) => {
    const socket = connect(path);
    let pending = '';
    /** remove listeners after one exact response */
    const cleanup = () => {
      socket.removeAllListeners();
      socket.end();
    };
    socket.setEncoding('utf8');
    socket.once('connect', () => { socket.write(`${JSON.stringify(request)}\n`); });
    socket.on('data', chunk => {
      pending += chunk;
      const newline = pending.indexOf('\n');
      // wait for the one complete response line
      if (newline < 0) return;
      try {
        const value = JSON.parse(pending.slice(0, newline)) as Record<string, unknown>;
        cleanup();
        resolveResponse(value);
      } catch (error) {
        cleanup();
        rejectResponse(error);
      }
    });
    socket.once('error', error => { cleanup(); rejectResponse(error); });
  });
}

/** wait for the private control socket publication */
async function waitForSocket(path: string): Promise<void> {
  // the bridge performs proof capture before publishing its socket
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const socket = await lstat(path).catch(() => undefined);
    // only the actual socket satisfies readiness
    if (socket?.isSocket()) return;
    await new Promise(resolveWait => setTimeout(resolveWait, 10));
  }
  throw new Error('fixture control socket did not appear');
}

/** wait for one exact capability-redacted controller phase */
async function waitForControlPhase(path: string, phase: string): Promise<Record<string, unknown>> {
  // public JSON-RPC and private fd3 receipts can cross on separate pipes
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const status = await controlRequest(path, { version: 1, action: 'status' });
    const observed = ((status.status as { control?: { phase?: unknown } } | undefined)?.control)?.phase;
    // only the requested exact phase completes this bounded wait
    if (observed === phase) return status;
    await new Promise(resolveWait => setTimeout(resolveWait, 10));
  }
  throw new Error(`fixture control phase ${phase} did not appear`);
}

/** create one isolated fresh-launch bridge fixture */
async function bridgeFixture(verificationGate: Promise<void> = Promise.resolve()): Promise<Readonly<{
  root: string;
  input: PassThrough;
  output: PassThrough;
  diagnostics: PassThrough;
  probe: ReturnType<typeof lineProbe>;
  controlSocket: string;
  ownerDirectory: string;
  run: Promise<number>;
  verifyHostOwner: ReturnType<typeof vi.fn>;
  verifyArtifacts: ReturnType<typeof vi.fn>;
  killCount: () => number;
}>> {
  const root = await mkdtemp(join(tmpdir(), 'rac-native-omx-host-'));
  roots.push(root);
  await chmod(root, 0o700);
  const workspace = join(root, 'workspace');
  const codexHome = join(root, 'codex-home');
  await Promise.all([mkdir(workspace, { mode: 0o700 }), mkdir(codexHome, { mode: 0o700 })]);
  const ownerDirectory = join(root, 'owner');
  const controlSocket = join(ownerDirectory, 'control.sock');
  const descriptor: NativeOmxHostLaunchDescriptor = {
    version: 1,
    pluginDistributionDigest: digest,
    codexExecutableDigest: 'b'.repeat(64),
    artifacts,
    launch: {
      contract: 'omx.native-app-server/v1',
      launchId: 'launch-fixture',
      ownerInstanceId: 'rac-fixture',
      cwd: workspace,
      profile: { codexHome },
      codex: { program: process.execPath, args: ['app-server'], environment: { AUTH_TOKEN: 'launch-only-secret' } },
    },
  };
  const config: NativeOmxHostBridgeConfig = {
    descriptor,
    ownerDirectory,
    controlSocketPath: controlSocket,
    supervisorProgram: process.execPath,
    supervisorArgs: [fixtureSupervisor, 'native-app-server', '--control-fd', '3'],
  };
  const input = new PassThrough();
  const output = new PassThrough();
  const diagnostics = new PassThrough();
  const probe = lineProbe(output);
  const verifyHostOwner = vi.fn(async () => { await verificationGate; return true; });
  const verifyArtifacts = vi.fn(async () => true);
  let supervisorKillCount = 0;
  const run = runNativeOmxHostBridge(config, {
    spawnSupervisor: ((_program: string, args: readonly string[], options: SpawnOptions) => {
      const child = spawn(process.execPath, [...args], options);
      const kill = child.kill.bind(child);
      // retain exact signal attempts without changing child-process behavior
      child.kill = ((signal?: NodeJS.Signals | number) => {
        supervisorKillCount += 1;
        return kill(signal);
      }) as typeof child.kill;
      return child;
    }) as typeof spawn,
    captureSupervisor: async pid => ({ pid, startTime: 'supervisor-birth' }),
    verifyHostOwner,
    verifyArtifacts,
  }, {
    input,
    output,
    diagnostics,
    environment: {
      HOME: root,
      AUTH_TOKEN: 'ambient-auth',
      NODE_OPTIONS: '--require /tmp/hostile-loader.cjs',
      NODE_PATH: '/tmp/hostile-node-path',
      LD_PRELOAD: '/tmp/hostile-preload.so',
      OMX_ROOT: '/tmp/hostile-omx',
      CODEX_HOME: '/tmp/hostile-codex-home',
      PATH: '/tmp/hostile-path',
      SHELL: '/tmp/hostile-shell',
    },
  });
  await waitForSocket(controlSocket);
  return {
    root, input, output, diagnostics, probe, controlSocket, ownerDirectory, run, verifyHostOwner, verifyArtifacts,
    killCount: () => supervisorKillCount,
  };
}

/** create one retained pending pair and reconnect through two exact adapter attempts */
async function reconnectBridgeFixture(): Promise<Readonly<{
  root: string;
  input: PassThrough;
  probe: ReturnType<typeof lineProbe>;
  controlSocket: string;
  run: Promise<number>;
  spawnCount: () => number;
}>> {
  const root = await mkdtemp(join(tmpdir(), 'rac-native-omx-reconnect-'));
  roots.push(root);
  await chmod(root, 0o700);
  const workspace = join(root, 'workspace');
  const codexHome = join(root, 'codex-home');
  await Promise.all([mkdir(workspace, { mode: 0o700 }), mkdir(codexHome, { mode: 0o700 })]);
  const ownerDirectory = join(root, 'owner');
  const store = await NativeOmxOwnerStore.create(ownerDirectory);
  const durable = NativeOmxDurableOwner.fresh(store);
  const retainedProof: NativeOmxOwnerProof = {
    contract: 'omx.native-app-server/v1', bindingId: 'binding-fixture', bindingGeneration: 1, rootId: 'root-fixture',
    ownerInstanceId: 'rac-fixture', canonicalCwd: workspace, canonicalCodexHome: codexHome,
    launcher: { pid: 101, startTime: 'original-supervisor-birth' },
    appServer: { pid: 102, startTime: 'original-app-server-birth', executableDigest: 'b'.repeat(64) },
    pluginDistributionDigest: digest, reconnectCapability: 'retained_capability_0123456789abcdef',
    rendezvousPath: join(root, 'original-rendezvous.sock'),
  };
  await durable.persist(retainedProof, undefined, 1);
  await durable.persist(retainedProof, 'thread-fixture', 2);
  await durable.stage({
    retainedProof,
    retainedLastSequence: 2,
    provisionalProof: { ...retainedProof, reconnectCapability: 'provisional_capability_0123456789abcdef' },
    provisionalSequence: 3,
    selectedThreadId: 'thread-fixture',
    controllerActivation: 'staged_activation_0123456789abcdef',
  });
  const controlSocket = join(ownerDirectory, 'control.sock');
  const config: NativeOmxHostReconnectConfig = {
    launchId: 'launch-fixture', ownerInstanceId: 'rac-fixture', ownerDirectory,
    ownerDirectoryIdentity: store.identity(), controlSocketPath: controlSocket,
    cwd: workspace, codexHome, codexProgram: process.execPath, pluginDistributionDigest: digest,
    codexExecutableDigest: 'b'.repeat(64),
    artifacts,
    adapterProgram: process.execPath, adapterArgs: [fixtureSupervisor, 'native-app-server', '--control-fd', '3'],
  };
  const input = new PassThrough();
  const output = new PassThrough();
  const probe = lineProbe(output);
  let attempts = 0;
  const run = runNativeOmxHostReconnectBridge(config, {
    spawnSupervisor: ((_program: string, args: readonly string[], options: SpawnOptions) => {
      attempts += 1;
      return spawn(process.execPath, [...args], options);
    }) as typeof spawn,
    captureSupervisor: async pid => ({ pid, startTime: `adapter-birth-${pid}` }),
    verifyHostOwner: async () => true,
    verifyArtifacts: async () => true,
  }, {
    input,
    output,
    diagnostics: new PassThrough(),
    environment: { HOME: root, FIXTURE_RECONNECT_CWD: workspace, FIXTURE_RECONNECT_CODEX_HOME: codexHome },
  });
  await waitForSocket(controlSocket);
  return { root, input, probe, controlSocket, run, spawnCount: () => attempts };
}

/** send one exact JSON-RPC request through holder-facing stdin */
function send(input: PassThrough, value: unknown): void {
  input.write(`${JSON.stringify(value)}\n`);
}

afterEach(async () => {
  // every fake supervisor is terminal before its root is removed
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

// exercise the real process, pipe, control and owner-store composition
describe('native OMX standalone host bridge', () => {
  // fixed launch paths are consumed exactly once before any supervisor spawn
  it('atomically consumes the exact private launch descriptor after reading it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-omx-descriptor-'));
    roots.push(root);
    await chmod(root, 0o700);
    const path = join(root, 'launch.json');
    const descriptor: NativeOmxHostLaunchDescriptor = {
      version: 1,
      pluginDistributionDigest: digest,
      codexExecutableDigest: 'b'.repeat(64),
      artifacts,
      launch: {
        contract: 'omx.native-app-server/v1', launchId: 'launch-once', ownerInstanceId: 'rac-once', cwd: root,
        profile: { codexHome: root }, codex: { program: process.execPath, args: ['app-server'], environment: {} },
      },
    };
    await writeFile(path, `${JSON.stringify(descriptor)}\n`, { mode: 0o600, flag: 'wx' });

    await expect(readNativeOmxHostLaunchDescriptor(path)).resolves.toEqual(descriptor);
    await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // an unproved process birth is abandoned through owned pipes without signal authority
  it('does not signal a supervisor whose birth cannot be proved', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-omx-unproved-'));
    roots.push(root);
    await chmod(root, 0o700);
    const workspace = join(root, 'workspace');
    const codexHome = join(root, 'codex-home');
    await Promise.all([mkdir(workspace, { mode: 0o700 }), mkdir(codexHome, { mode: 0o700 })]);
    const ownerDirectory = join(root, 'owner');
    const descriptor: NativeOmxHostLaunchDescriptor = {
      version: 1,
      pluginDistributionDigest: digest,
      codexExecutableDigest: 'b'.repeat(64),
      artifacts,
      launch: {
        contract: 'omx.native-app-server/v1', launchId: 'launch-unproved', ownerInstanceId: 'rac-unproved', cwd: workspace,
        profile: { codexHome }, codex: { program: process.execPath, args: ['app-server'], environment: {} },
      },
    };
    let child: ChildProcess | undefined;
    let kill: ReturnType<typeof vi.spyOn> | undefined;
    const run = runNativeOmxHostBridge({
      descriptor,
      ownerDirectory,
      controlSocketPath: join(ownerDirectory, 'control.sock'),
      supervisorProgram: process.execPath,
      supervisorArgs: [fixtureSupervisor, 'native-app-server', '--control-fd', '3'],
    }, {
      spawnSupervisor: ((_program: string, args: readonly string[], options: SpawnOptions) => {
        child = spawn(process.execPath, [...args], options);
        kill = vi.spyOn(child, 'kill');
        return child;
      }) as typeof spawn,
      captureSupervisor: async () => { throw new Error('fixture birth unavailable'); },
      verifyArtifacts: async () => true,
    }, { input: new PassThrough(), output: new PassThrough(), diagnostics: new PassThrough() });

    await expect(run).rejects.toMatchObject({ code: 'supervisor_birth_unproved' });
    expect(child?.pid).toBeTypeOf('number');
    expect(kill).not.toHaveBeenCalled();
  });

  // the real supervisor may produce a prepared receipt while verification is still hashing artifacts
  it('does not forward initialization before durable owner preparation', async () => {
    let release!: () => void;
    const verificationGate = new Promise<void>(resolve => { release = resolve; });
    const fixture = await bridgeFixture(verificationGate);
    try {
      send(fixture.input, { id: 1, method: 'initialize', params: {} });
      await vi.waitFor(() => expect(fixture.verifyHostOwner).toHaveBeenCalledOnce());
      expect(fixture.probe.all).toEqual([]);
      release();
      await expect(fixture.probe.next()).resolves.toEqual({ id: 1, result: { userAgent: 'fixture' } });
      const status = await waitForControlPhase(fixture.controlSocket, 'initialized');
      const selected = status.status as { supervisor: { pid: number; startTime: string }; control: { proof: Record<string, unknown> } };
      const proof = selected.control.proof;
      const terminated = await controlRequest(fixture.controlSocket, { version: 1, action: 'terminate', selector: {
        launchId: 'launch-fixture', ownerInstanceId: proof.ownerInstanceId, bindingId: proof.bindingId,
        bindingGeneration: proof.bindingGeneration, rootId: proof.rootId, launcher: selected.supervisor,
      } });
      expect(terminated).toMatchObject({ ok: true, close: { appServer: 'exited', binding: 'finalized', stateFlushed: true } });
      await expect(fixture.run).resolves.toBe(0);
    } finally {
      release();
      fixture.input.end();
    }
  });

  // prove gating, redaction, environment scrub and authoritative termination
  it('holds lifecycle responses for exact control proof and closes only after finalized termination', async () => {
    const fixture = await bridgeFixture();
    send(fixture.input, { id: 1, method: 'initialize', params: {} });
    await expect(fixture.probe.next()).resolves.toEqual({ id: 1, result: { userAgent: 'fixture' } });

    send(fixture.input, { id: 2, method: 'test/environment', params: {} });
    const environment = await fixture.probe.next() as { result: Record<string, string> };
    expect(environment.result).toMatchObject({ AUTH_TOKEN: 'ambient-auth', HOME: fixture.root, PATH: '/usr/local/bin:/usr/bin:/bin', SHELL: '/bin/sh' });
    expect(environment.result).not.toHaveProperty('NODE_OPTIONS');
    expect(environment.result).not.toHaveProperty('NODE_PATH');
    expect(environment.result).not.toHaveProperty('LD_PRELOAD');
    expect(environment.result).not.toHaveProperty('OMX_ROOT');
    expect(environment.result).not.toHaveProperty('CODEX_HOME');

    send(fixture.input, { id: 3, method: 'thread/start', params: { cwd: join(fixture.root, 'workspace') } });
    await expect(fixture.probe.next()).resolves.toEqual({ method: 'fixture/notification', params: { retained: true } });
    await expect(fixture.probe.next()).resolves.toEqual({ id: 3, result: { thread: { id: 'thread-fixture' } } });

    send(fixture.input, { id: 'resume', method: 'thread/resume', params: { threadId: 'thread-fixture' } });
    await expect(fixture.probe.next()).resolves.toEqual({
      id: 'resume',
      result: { thread: { id: 'thread-fixture' }, cwd: join(fixture.root, 'workspace') },
    });

    const status = await waitForControlPhase(fixture.controlSocket, 'ready');
    expect(status).toMatchObject({
      version: 1,
      ok: true,
      status: {
        version: 1,
        launchId: 'launch-fixture',
        supervisor: { startTime: 'supervisor-birth' },
        control: { phase: 'ready', selectedThreadId: 'thread-fixture', proof: { bindingId: 'binding-fixture' } },
      },
    });
    expect(JSON.stringify(status)).not.toContain(capability);
    expect(fixture.verifyHostOwner).toHaveBeenCalledOnce();
    expect(fixture.verifyArtifacts).toHaveBeenCalledTimes(2);
    expect(fixture.verifyHostOwner.mock.calls[0]?.[1]).toMatchObject({
      codexProgram: process.execPath,
      pluginDistributionDigest: digest,
      supervisor: { startTime: 'supervisor-birth' },
    });

    const ownerPath = join(fixture.ownerDirectory, 'owner.json');
    expect((await lstat(fixture.controlSocket)).mode & 0o777).toBe(0o600);
    expect((await lstat(ownerPath)).mode & 0o777).toBe(0o600);
    expect(await readFile(ownerPath, 'utf8')).toContain(capability);

    send(fixture.input, { id: 4, method: 'turn/start', params: {
      threadId: 'thread-fixture', clientUserMessageId: 'client-success', input: [],
    } });
    await expect(fixture.probe.next()).resolves.toEqual({ id: 4, result: { turn: { id: 'turn-fixture' } } });
    send(fixture.input, { id: 5, method: 'turn/start', params: {
      threadId: 'thread-fixture', clientUserMessageId: 'client-refused', input: [],
    } });
    await expect(fixture.probe.next()).resolves.toEqual({ id: 5, error: { code: -32000, message: 'fixture refusal' } });

    const bridgeStatus = status.status as { supervisor: { pid: number; startTime: string }; control: { proof: Record<string, unknown> } };
    const proof = bridgeStatus.control.proof;
    const refused = await controlRequest(fixture.controlSocket, {
      version: 1,
      action: 'terminate',
      selector: {
        launchId: 'launch-other', ownerInstanceId: proof.ownerInstanceId, bindingId: proof.bindingId,
        bindingGeneration: proof.bindingGeneration, rootId: proof.rootId, launcher: bridgeStatus.supervisor,
      },
    });
    expect(refused).toEqual({ version: 1, ok: false, error: 'owner_mismatch' });
    const terminated = await controlRequest(fixture.controlSocket, {
      version: 1,
      action: 'terminate',
      selector: {
        launchId: 'launch-fixture', ownerInstanceId: proof.ownerInstanceId, bindingId: proof.bindingId,
        bindingGeneration: proof.bindingGeneration, rootId: proof.rootId, launcher: bridgeStatus.supervisor,
      },
    });
    expect(terminated).toMatchObject({
      version: 1,
      ok: true,
      close: { mode: 'terminate', appServer: 'exited', binding: 'finalized', stateFlushed: true },
    });
    const terminalOwner = await readFile(ownerPath, 'utf8');
    expect(terminalOwner).toContain('"state":"terminal"');
    expect(terminalOwner).not.toContain(capability);
    await expect(fixture.run).resolves.toBe(0);
  });

  // a proved initialized binding can be authoritatively cleaned before SessionStart
  it('serves exact pre-ready termination without signalling a broad process target', async () => {
    const fixture = await bridgeFixture();
    send(fixture.input, { id: 1, method: 'initialize', params: {} });
    await expect(fixture.probe.next()).resolves.toEqual({ id: 1, result: { userAgent: 'fixture' } });
    const status = await waitForControlPhase(fixture.controlSocket, 'initialized');
    expect(status).toMatchObject({ ok: true, status: { control: { phase: 'initialized', lastSequence: 2 } } });
    const bridgeStatus = status.status as { supervisor: { pid: number; startTime: string }; control: { proof: Record<string, unknown> } };
    const proof = bridgeStatus.control.proof;
    const terminated = await controlRequest(fixture.controlSocket, {
      version: 1,
      action: 'terminate',
      selector: {
        launchId: 'launch-fixture', ownerInstanceId: proof.ownerInstanceId, bindingId: proof.bindingId,
        bindingGeneration: proof.bindingGeneration, rootId: proof.rootId, launcher: bridgeStatus.supervisor,
      },
    });
    expect(terminated).toMatchObject({ ok: true, close: { mode: 'terminate', binding: 'finalized', stateFlushed: true } });
    const terminalOwner = await readFile(join(fixture.ownerDirectory, 'owner.json'), 'utf8');
    expect(terminalOwner).toContain('"state":"terminal"');
    expect(terminalOwner).not.toContain(capability);
    await expect(fixture.run).resolves.toBe(0);
  });

  // a typed upstream cleanup failure remains failure evidence and closes the private listener
  it('does not signal an already exited failed supervisor or invent a terminal receipt', async () => {
    const fixture = await bridgeFixture();
    send(fixture.input, { id: 1, method: 'initialize', params: {} });
    await expect(fixture.probe.next()).resolves.toEqual({ id: 1, result: { userAgent: 'fixture' } });
    await waitForControlPhase(fixture.controlSocket, 'initialized');

    send(fixture.input, { id: 2, method: 'thread/start', params: { fixtureFailure: 'session-start' } });
    await expect(fixture.run).resolves.toBe(1);
    expect(fixture.killCount()).toBe(0);
    await expect(lstat(fixture.controlSocket)).rejects.toMatchObject({ code: 'ENOENT' });
    const owner = await readFile(join(fixture.ownerDirectory, 'owner.json'), 'utf8');
    expect(owner).toContain('"state":"retained"');
    expect(owner).not.toContain('"state":"terminal"');
  });

  // prove a public error cannot erase an already observed activation
  it('fails closed without forwarding a postactivation prompt error', async () => {
    const fixture = await bridgeFixture();
    send(fixture.input, { id: 1, method: 'initialize', params: {} });
    await fixture.probe.next();
    send(fixture.input, { id: 2, method: 'thread/start', params: {} });
    await fixture.probe.next();
    await fixture.probe.next();
    send(fixture.input, { id: 3, method: 'turn/start', params: {
      threadId: 'thread-fixture', clientUserMessageId: 'client-contradicted', input: [],
    } });

    await expect(fixture.run).resolves.toBe(1);
    expect(fixture.probe.all.join('\n')).not.toContain('late refusal');
  });

  // preserve upstream detach semantics after holder-facing EOF
  it('detaches a ready holder instead of terminating its retained app-server', async () => {
    const fixture = await bridgeFixture();
    send(fixture.input, { id: 1, method: 'initialize', params: {} });
    await fixture.probe.next();
    send(fixture.input, { id: 2, method: 'thread/start', params: {} });
    await fixture.probe.next();
    await fixture.probe.next();

    fixture.input.end();
    await expect(fixture.run).resolves.toBe(0);
    const owner = await readFile(join(fixture.ownerDirectory, 'owner.json'), 'utf8');
    expect(owner).toContain(capability);
  });

  // recover a pending pair only after exact broker fallback and durable activation commit
  it('reconnects the retained owner with ordered replay and exact same-thread resume', async () => {
    const fixture = await reconnectBridgeFixture();
    expect(fixture.spawnCount()).toBe(2);
    await expect(fixture.probe.next()).resolves.toEqual({ method: 'fixture/replayed', params: { order: 1 } });

    send(fixture.input, { id: 'resume', method: 'thread/resume', params: { threadId: 'thread-fixture' } });
    await expect(fixture.probe.next()).resolves.toEqual({
      id: 'resume', result: { thread: { id: 'thread-fixture' }, cwd: join(fixture.root, 'workspace') },
    });
    const status = await controlRequest(fixture.controlSocket, { version: 1, action: 'status' });
    expect(status).toMatchObject({
      ok: true,
      status: {
        launchId: 'launch-fixture', supervisor: { pid: 101, startTime: 'original-supervisor-birth' },
        control: { phase: 'ready', lastSequence: 102, selectedThreadId: 'thread-fixture' },
      },
    });
    const bridgeStatus = status.status as { supervisor: { pid: number; startTime: string }; control: { proof: Record<string, unknown> } };
    const proof = bridgeStatus.control.proof;
    const terminated = await controlRequest(fixture.controlSocket, {
      version: 1,
      action: 'terminate',
      selector: {
        launchId: 'launch-fixture', ownerInstanceId: proof.ownerInstanceId, bindingId: proof.bindingId,
        bindingGeneration: proof.bindingGeneration, rootId: proof.rootId, launcher: bridgeStatus.supervisor,
      },
    });
    expect(terminated).toMatchObject({ ok: true, close: { mode: 'terminate', binding: 'finalized', stateFlushed: true } });
    await expect(fixture.run).resolves.toBe(0);
  });
});
