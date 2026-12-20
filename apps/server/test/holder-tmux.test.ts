import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { link, mkdir, mkdtemp, open, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// allow one proc read to stop between its real open and read
const { hostPiRuntime, procRead } = vi.hoisted(() => ({
  hostPiRuntime: vi.fn(),
  procRead: {} as { duringCensus?: (path: unknown) => Promise<string> | undefined },
}));
vi.mock('../src/adapters/pi-runtime.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/adapters/pi-runtime.js')>()), hostPiRuntime }));
// keep all filesystem operations except the selected census read real
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    // let the fixture select only its own unrelated process
    readFile: (...args: Parameters<typeof fs.readFile>) => procRead.duringCensus?.(args[0]) ?? fs.readFile(...args),
  };
});
import { DiscoveryService } from '../src/discovery/service.js';
import { LaunchService } from '../src/launch/service.js';
import { TmuxAdapter } from '../src/tmux/adapter.js';
import { run } from '../src/tmux/command.js';
import { interactiveShellName } from '../src/tmux/interactive-shell.js';
import { holderAgentOption } from '../src/tmux/stack-sessions.js';
import { connectHolder, type LineChannel } from '../src/transports/structured.js';
import { holderProcesses, StructuredAgents, type HolderRef, type StructuredLaunch, type StructuredProcesses } from '../src/transports/structured-agents.js';
import type { SocketRef } from '../src/domain/models.js';
import { adhocScratchPlace } from '../src/places/places.js';
import { processInspector, socketFinder } from './helpers/discovery-stubs.js';
import { testConfig } from './helpers/config.js';

// The holder (ADR 0016) under a throwaway tmux server on a private socket: a launch opens its
// tagged window in the Place's Workspace session, lines pass through it both ways, unread lines
// are replayed to the next connection, and discovery never lists the held process as a Terminal
// or an Agent. Unix sockets are blocked in the build sandbox, so this is skipped there and runs
// on the host and in CI.

const tmux = execFileSync('/bin/sh', ['-c', 'command -v tmux || true'], { encoding: 'utf8' }).trim();
// the window's login shell, as the console-shell suite resolves it (the default /usr/bin/zsh may not exist)
const loginShell = [process.env.RAC_INTERACTIVE_SHELL?.trim(), process.env.SHELL?.trim(), '/usr/bin/zsh', '/bin/bash'].find((path): path is string => path !== undefined && ['zsh', 'bash', 'fish'].includes(interactiveShellName(path)) && existsSync(path));
const tmuxSocketsWork = (() => {
  if (tmux === '' || process.platform !== 'linux') return false;
  let dir = '';
  try {
    dir = mkdtempSync(join(tmpdir(), 'rac-holder-probe-'));
    const socket = join(dir, 'sock');
    const started = spawnSync(tmux, ['-f', '/dev/null', '-S', socket, 'new-session', '-d', '-s', 'probe', 'sleep 1'], { encoding: 'utf8' });
    spawnSync(tmux, ['-S', socket, 'kill-server']);
    return started.status === 0;
  } catch {
    return false;
  } finally {
    if (dir !== '') rmSync(dir, { recursive: true, force: true });
  }
})();

const roots: Array<{ root: string; socket: string }> = [];
const channels: LineChannel[] = [];
const hostTmuxDirectory = process.env.RAC_HOST_TMUX_DIR;
const hostTmuxSource = process.env.RAC_HOST_TMUX_SOURCE;
const hostProc = process.env.RAC_HOST_PROC;
const hostRepository = process.env.RAC_HOST_REPOSITORY;
const hostInteractiveShell = process.env.RAC_HOST_INTERACTIVE_SHELL;
const hostPath = process.env.RAC_HOST_PATH;
afterEach(async () => {
  hostPiRuntime.mockReset();
  if (hostTmuxDirectory === undefined) delete process.env.RAC_HOST_TMUX_DIR; else process.env.RAC_HOST_TMUX_DIR = hostTmuxDirectory;
  // restore the original host alias coordinates after testing the bridge
  if (hostTmuxSource === undefined) delete process.env.RAC_HOST_TMUX_SOURCE; else process.env.RAC_HOST_TMUX_SOURCE = hostTmuxSource;
  // keep the synthetic proc selector inside its test
  if (hostProc === undefined) delete process.env.RAC_HOST_PROC; else process.env.RAC_HOST_PROC = hostProc;
  if (hostRepository === undefined) delete process.env.RAC_HOST_REPOSITORY; else process.env.RAC_HOST_REPOSITORY = hostRepository;
  if (hostInteractiveShell === undefined) delete process.env.RAC_HOST_INTERACTIVE_SHELL; else process.env.RAC_HOST_INTERACTIVE_SHELL = hostInteractiveShell;
  if (hostPath === undefined) delete process.env.RAC_HOST_PATH; else process.env.RAC_HOST_PATH = hostPath;
  for (const channel of channels.splice(0)) channel.close();
  for (const { root, socket } of roots.splice(0)) {
    await run(tmux, ['-S', socket, 'kill-server']).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

// a child that echoes each line back after `delayMs`, and exits on `exit`
const echo = (delayMs: number) => ({ program: process.execPath, env: {}, args: ['-e', `let rest = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', chunk => { rest += chunk; let end; while ((end = rest.indexOf('\\n')) !== -1) { const line = rest.slice(0, end); rest = rest.slice(end + 1); if (line === 'exit') { console.error('echo: bye'); process.exit(3); } setTimeout(() => process.stdout.write(line + '\\n'), ${delayMs}); } });`] });

// a tmux server with one session marked as an ad-hoc Scratch Place's Workspace, and a launch
// service that joins it
async function workspace() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-holder-')));
  const socketPath = join(root, 'tmux');
  roots.push({ root, socket: socketPath });
  const place = adhocScratchPlace(root);
  expect((await run(tmux, ['-f', '/dev/null', '-S', socketPath, 'new-session', '-d', '-s', 'work', '-x', '80', '-y', '24', '-c', root, 'cat', '-'])).code).toBe(0);
  expect((await run(tmux, ['-S', socketPath, 'set-option', '-t', 'work', '@rac_place', place.id])).code).toBe(0);
  const socket: SocketRef = { fingerprint: 'work', path: socketPath, device: 0, inode: 0 };
  const panes = new TmuxAdapter();
  const launch = new LaunchService(testConfig(), socketFinder([socket]), panes, undefined, undefined, () => [], () => new Set(), async () => ({ socket, session: 'work' }), join(root, 'private'));
  return { root, place, socket, socketPath, launch, panes };
}

// a host-bridge holder uses the same throwaway tmux server and shared path on both sides
async function bridgedWorkspace() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-holder-bridge-')));
  const socketPath = join(root, 'default');
  roots.push({ root, socket: socketPath });
  process.env.RAC_HOST_TMUX_DIR = root;
  process.env.RAC_HOST_REPOSITORY = root;
  process.env.RAC_HOST_INTERACTIVE_SHELL = loginShell!;
  process.env.RAC_HOST_PATH = process.env.PATH ?? '/usr/bin:/bin';
  const holder = fileURLToPath(new URL('../src/transports/holder.ts', import.meta.url));
  hostPiRuntime.mockReturnValue({ node: process.execPath, cli: '/unused/pi.js', extension: '/unused/extension.js', holder, command: '/unused/command.js', fingerprint: 'a'.repeat(64) });
  const place = adhocScratchPlace(root);
  expect((await run(tmux, ['-f', '/dev/null', '-S', socketPath, 'new-session', '-d', '-s', 'work', '-x', '80', '-y', '24', '-c', root, 'cat', '-'])).code).toBe(0);
  expect((await run(tmux, ['-S', socketPath, 'set-option', '-t', 'work', '@rac_place', place.id])).code).toBe(0);
  const socket: SocketRef = { fingerprint: 'host-work', path: socketPath, device: 0, inode: 0 };
  const panes = new TmuxAdapter();
  const launch = new LaunchService(testConfig(), socketFinder([socket]), panes, undefined, undefined, () => [], () => new Set(), async () => ({ socket, session: 'work' }), join(root, 'container-private'));
  return { root, place, socketPath, launch };
}

const nextLine = (lines: string[], channel: LineChannel) => new Promise<string>((resolve, reject) => {
  if (lines.length > 0) { resolve(lines.shift()!); return; }
  const timer = setTimeout(() => reject(new Error('no line within 5 s')), 5_000);
  const poll = setInterval(() => { if (lines.length > 0) { clearTimeout(timer); clearInterval(poll); resolve(lines.shift()!); } }, 20);
  channel.onClose(() => { clearTimeout(timer); clearInterval(poll); reject(new Error('closed')); });
});
async function connect(socket: string, from = 0): Promise<{ channel: LineChannel; lines: string[]; dropped: number; startTime?: string; closed: Promise<void> }> {
  const connected = await connectHolder(socket, { from });
  expect(connected).toBeDefined();
  const lines: string[] = [];
  connected!.channel.onLine(line => lines.push(line));
  const closed = new Promise<void>(resolve => connected!.channel.onClose(resolve));
  channels.push(connected!.channel);
  return { channel: connected!.channel, lines, dropped: connected!.hello.dropped, startTime: connected!.hello.startTime, closed };
}

// retain a genuine holder birth in the same durable record that production cutover closes
async function predecessor(fixture: Awaited<ReturnType<typeof workspace>>, spec = echo(0)) {
  const { place, launch, root, socketPath } = fixture;
  const socket = join(root, 'predecessor.sock');
  const script = fileURLToPath(new URL('../src/transports/holder.ts', import.meta.url));
  const result = await run(tmux, ['-S', socketPath, 'new-window', '-d', '-t', 'work', '-P', '-F', '#{pane_id}',
    process.execPath, script, socket, '--', spec.program, ...spec.args]);
  expect(result.code).toBe(0);
  const pane = result.stdout.trim();
  expect((await run(tmux, ['-S', socketPath, 'set-option', '-w', '-t', pane, 'remain-on-exit', 'on',
    ';', 'set-option', '-p', '-t', pane, '@rac_role', 'holder',
    ';', 'set-option', '-p', '-t', pane, holderAgentOption, 'old-role'])).code).toBe(0);
  const connected = await connectHolder(socket, { attempts: 20 });
  expect(connected?.hello.startTime).toMatch(/^\d+$/u);
  channels.push(connected!.channel);
  const holder: HolderRef = { agentId: 'old-role', pane, socket, tmuxSocket: socketPath,
    pid: connected!.hello.pid, startTime: connected!.hello.startTime };
  const token = 'synthetic legacy role token';
  const row = { id: 'old-role', kind: 'pi', role: 'conductor', placeId: place.id, home: place.home, sandboxed: true,
    origin: 'operator', lifecycle: 'live', launchedAt: 1, holder, access: createHash('sha256').update(token).digest('base64url') };
  const file = join(root, 'agents.json');
  await writeFile(file, JSON.stringify([row]), { mode: 0o600 });
  const processes = holderProcesses(launch, {});
  return { row, file, holder, token, processes, agents: new StructuredAgents(processes, { file }) };
}

// persist a clean exit from the genuine tmux pane and holder socket
async function exitedPredecessor(fixture: Awaited<ReturnType<typeof workspace>>, kind: 'pi' | 'claude', sandboxed = true) {
  const exit = join(fixture.root, 'exit');
  // request a clean exit without replacing the console's sole holder connection
  const f = await predecessor(fixture, { program: process.execPath, env: {}, args: ['-e',
    "const fs = require('node:fs'); setInterval(() => { if (fs.existsSync(process.argv[1])) process.exit(0); }, 10)", exit] });
  const conversationId = '11111111-2222-4333-8444-555555555555';
  await writeFile(f.file, JSON.stringify([{ ...f.row, kind, sandboxed, conversationId, processGeneration: 1, turnState: 'idle', access: undefined }]));
  const console = new StructuredAgents(f.processes, { file: f.file });
  await console.reattach();
  expect(await console.agent(f.holder.agentId)).toMatchObject({ conversationId, structured: { lifecycle: 'live' } });
  await writeFile(exit, '');
  // observe the real pane, not an injected lifecycle label
  const pane = async () => (await run(tmux, ['-S', fixture.socketPath, 'display-message', '-p', '-t', f.holder.pane, '#{pane_id} #{pane_dead}'])).stdout.trim();
  await vi.waitFor(async () => expect(await pane()).toBe(`${f.holder.pane} 1`));
  await vi.waitFor(async () => expect(await console.agent(f.holder.agentId)).toMatchObject({ structured: { lifecycle: 'exited' } }));
  await console.saved();
  const [stored] = JSON.parse(await readFile(f.file, 'utf8'));
  return { ...f, pane, stored, conversationId };
}

describe.skipIf(!tmuxSocketsWork || loginShell === undefined)('the holder in a Workspace session', () => {
  beforeAll(() => { vi.stubEnv('RAC_TMUX_BIN', tmux); vi.stubEnv('RAC_INTERACTIVE_SHELL', loginShell!); });
  afterAll(() => { vi.unstubAllEnvs(); });

  // real tagged-pane drift must not be turned into the predecessor's absence
  it('retains the Conductor and refuses to kill a pane with changed ownership', async () => {
    const fixture = await workspace();
    const f = await predecessor(fixture);
    const args = ['-S', fixture.socketPath];
    expect(await fixture.launch.prepareConductorRetirement({ ...f.holder, startTime: '0' })).toBeUndefined();
    expect((await run(tmux, [...args, 'set-option', '-p', '-t', f.holder.pane, '@rac_role', 'foreign'])).code).toBe(0);
    expect(await f.agents.close(f.holder.agentId, { retired: true, requireConductorRetirement: true })).toBe(false);
    expect(JSON.parse(await readFile(f.file, 'utf8'))).toEqual([f.row]);
    expect((await run(tmux, [...args, 'display-message', '-p', '-t', f.holder.pane, '#{pane_id} #{pane_dead}'])).stdout.trim()).toBe(`${f.holder.pane} 0`);
    // restoring the exact pane makes its real kernel ancestry eligible, not just its role tag
    expect((await run(tmux, [...args, 'set-option', '-p', '-t', f.holder.pane, '@rac_role', 'holder'])).code).toBe(0);
    expect(await f.agents.close(f.holder.agentId, { retired: true, requireConductorRetirement: true })).toBe(true);
    expect(JSON.parse(await readFile(f.file, 'utf8'))).toEqual([]);
    expect((await run(tmux, [...args, 'list-panes', '-a', '-F', '#{pane_id}'])).stdout.trim()).toBe('%0');
  });

  // a clean exit cannot erase the live provenance needed by a later adapter cutover
  it.each(['pi', 'claude'] as const)('retires an exited %s Conductor after reloading its retained pane', async kind => {
    const fixture = await workspace();
    const f = await exitedPredecessor(fixture, kind);
    const { conversationId, stored } = f;
    expect(stored).toMatchObject({ conversationId, turnState: 'idle', legacyConductorOwnership: {
      conversationId, proof: { paneSession: expect.any(Number) },
    } });
    expect(await fixture.launch.verifyExitedConductor(f.holder, stored.legacyConductorOwnership.proof)).toBe(true);
    // private receipt drift or unknown effects must hold the dead pane without revoking by a new marker
    const corrupted = [
      { ...stored, legacyConductorOwnership: undefined },
      { ...stored, conversationId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' },
      { ...stored, turnUncertain: true },
      { ...stored, holder: { ...stored.holder, startTime: '0' } },
    ];
    // test distinct stored copies without making any assertion depend on a previous failed attempt
    for (const [index, row] of corrupted.entries()) {
      const file = join(fixture.root, `refused-${index}.json`);
      await writeFile(file, JSON.stringify([row]));
      const refused = new StructuredAgents(f.processes, { file });
      expect(await refused.close(f.holder.agentId, { retired: true, requireConductorRetirement: true })).toBe(false);
      expect(JSON.parse(await readFile(file, 'utf8'))[0]).not.toHaveProperty('conductorRetirement');
    }
    // a dead pane's changed tag does not become positive absence
    expect((await run(tmux, ['-S', fixture.socketPath, 'set-option', '-p', '-t', f.holder.pane, holderAgentOption, 'foreign'])).code).toBe(0);
    const drifted = new StructuredAgents(f.processes, { file: f.file });
    expect(await drifted.close(f.holder.agentId, { retired: true, requireConductorRetirement: true })).toBe(false);
    expect(await f.pane()).toBe(`${f.holder.pane} 1`);
    expect((await run(tmux, ['-S', fixture.socketPath, 'set-option', '-p', '-t', f.holder.pane, holderAgentOption, f.holder.agentId])).code).toBe(0);

    // the dead pane retains no access but still has an exact actor to retire
    const restarted = new StructuredAgents(f.processes, { file: f.file });
    expect(await restarted.close(f.holder.agentId, { retired: true, requireConductorRetirement: true })).toBe(true);
    expect(JSON.parse(await readFile(f.file, 'utf8'))).toEqual([]);
    expect((await run(tmux, ['-S', fixture.socketPath, 'list-panes', '-a', '-F', '#{pane_id}'])).stdout.trim()).toBe('%0');
  });

  // a mode change uses the same real predecessor retirement and preserves the native conversation
  it.each([{ kind: 'pi', from: true }, { kind: 'claude', from: false }] as const)(
    'resumes the exited $kind Conductor in the opposite sandbox mode (previously $from)', async ({ kind, from }) => {
      const fixture = await workspace();
      const f = await exitedPredecessor(fixture, kind, from);
      const profile = join(fixture.root, 'profile');
      const directory = kind === 'pi' ? join(profile, 'sessions', `--${fixture.root.slice(1).replaceAll('/', '-')}--`)
        : join(profile, 'projects', fixture.root.replace(/[^a-zA-Z0-9]/gu, '-'));
      const transcript = join(directory, kind === 'pi' ? `timestamp_${f.conversationId}.jsonl` : `${f.conversationId}.jsonl`);
      const source = JSON.stringify({ type: 'session', id: f.conversationId }) + '\n';
      await mkdir(directory, { recursive: true });
      await writeFile(transcript, source);
      const launched: StructuredLaunch[] = [];
      const processes: StructuredProcesses = { ...f.processes,
        // only the successor adapter report is faked; its old pane must already be gone
        async start(launch, emit) {
          const panes = await run(tmux, ['-S', fixture.socketPath, 'list-panes', '-a', '-F', '#{pane_id}']);
          expect(panes.stdout.trim()).toBe('%0');
          launched.push(launch);
          emit({ type: 'conversation', id: f.conversationId });
          emit({ type: 'report', report: { loaded: true, sandbox: { engaged: !from }, nonce: launch.nonce, version: '1.0.0' } });
          return { holder: { agentId: launch.id, pane: '%2', socket: join(fixture.root, 'successor.sock') }, connection: {
            deliver: async () => 'started', newConversation: async () => false, renameConversation: async () => false,
            compact: async () => undefined, models: async () => [], setModel: async () => false, steer: async () => false,
            cancel: async () => [], answer: async () => false, consoleAccess: async () => true, close: () => {},
          } };
        }, conversationEnvironment: () => ({ PI_CODING_AGENT_DIR: profile, RAC_CLAUDE_CONFIG_DIR: profile }),
      };
      const restarted = new StructuredAgents(processes, { file: f.file });
      restarted.usePlaces(async () => fixture.place);
      restarted.useConductor({ endpoint: 'http://console.test/mcp', model: { model: 'fixture' }, scriptDeadlineMs: 1_000 });
      expect(await restarted.setConductorSandbox(f.holder.agentId, !from)).toBe(true);
      expect(launched).toMatchObject([{ id: f.holder.agentId, kind, role: 'conductor', sandboxed: !from, resume: f.conversationId }]);
      expect(await restarted.agent(f.holder.agentId)).toMatchObject({ conversationId: f.conversationId, structured: { lifecycle: 'live' } });
      expect(await readFile(transcript, 'utf8')).toBe(source);
    });

  // verify the alias and tolerate a task that exits during the complete census
  it('retires a bridged Conductor only through the independently verified mounted alias', async () => {
    const fixture = await workspace();
    const other = await workspace();
    const f = await predecessor(fixture);
    const mount = join(fixture.root, 'mounted');
    await mkdir(mount, { mode: 0o700 });
    const client = join(mount, 'tmux');
    // a hard link presents the same kernel socket with two literal names
    await link(fixture.socketPath, client);
    process.env.RAC_HOST_TMUX_DIR = mount;
    process.env.RAC_HOST_TMUX_SOURCE = fixture.root;
    process.env.RAC_HOST_PROC = '/proc';
    const bridge = new LaunchService(testConfig());
    const holder: HolderRef = { ...f.holder, host: true, tmuxSocket: client };
    const proof = await bridge.prepareConductorRetirement(holder);
    expect(proof).toMatchObject({ socket: client, hostSocket: { path: fixture.socketPath, device: proof?.device, inode: proof?.inode } });
    expect(fixture.socketPath).not.toBe(client);

    // a same-basename source is not authority for the socket through which we connected
    process.env.RAC_HOST_TMUX_SOURCE = other.root;
    expect(await bridge.prepareConductorRetirement(holder)).toBeUndefined();
    expect(await bridge.retireConductor(holder, proof!)).toBe(false);
    process.env.RAC_HOST_TMUX_SOURCE = fixture.root;

    // changing only the mounted inode must also invalidate the already retained proof
    await unlink(client);
    await link(other.socketPath, client);
    expect(await bridge.retireConductor(holder, proof!)).toBe(false);
    expect(await fixture.launch.holderRunning(f.holder)).toBe(true);
    expect((await run(tmux, ['-S', other.socketPath, 'list-panes', '-a', '-F', '#{pane_id}'])).stdout.trim()).toBe('%0');
    await unlink(client);
    await link(fixture.socketPath, client);
    const unrelated = spawn('/bin/cat', [], { stdio: ['pipe', 'ignore', 'ignore'] });
    const exited = once(unrelated, 'exit');
    let readError: string | undefined;
    // leave all holder birth and alias observations untouched
    procRead.duringCensus = path => {
      // intercept only our process as reached by the held proc census root
      if (typeof path !== 'string' || !/^\/proc\/self\/fd\/\d+\//u.test(path) || !path.endsWith(`/${unrelated.pid}/stat`)) return undefined;
      procRead.duringCensus = undefined;
      // reap between opening the stat file and reading from it
      return (async () => {
        const stat = await open(path, 'r');
        try {
          unrelated.stdin.end();
          await exited;
          return await stat.readFile('utf8');
        } catch (error) {
          readError = (error as NodeJS.ErrnoException).code;
          throw error;
        } finally { await stat.close(); }
      })();
    };
    try {
      const retired = await bridge.retireConductor(holder, proof!);
      expect(readError).toBe('ESRCH');
      expect(retired).toBe(true);
    } finally {
      procRead.duringCensus = undefined;
      unrelated.stdin.end();
      await exited;
    }
    expect((await run(tmux, ['-S', fixture.socketPath, 'list-panes', '-a', '-F', '#{pane_id}'])).stdout.trim()).toBe('%0');
  });

  // unsupported configured teardown must hold before either the stop or teardown
  it('holds the Conductor when removing it would require configured adapter teardown', async () => {
    const fixture = await workspace();
    const f = await predecessor(fixture);
    const proof = await fixture.launch.prepareConductorRetirement(f.holder);
    expect(proof).toBeDefined();
    const processes = holderProcesses(fixture.launch, { pi: { program: process.execPath, launchable: true, args: [], env: {}, teardown: 'exit 99' } });
    const stop = vi.spyOn(processes, 'stop');
    const agents = new StructuredAgents(processes, { file: f.file });
    expect(await agents.close(f.holder.agentId, { retired: true, requireConductorRetirement: true })).toBe(false);
    expect(await processes.retireConductor!(f.holder, proof!, 'pi')).toBe(false);
    expect(stop).not.toHaveBeenCalled();
    expect(await fixture.launch.holderRunning(f.holder)).toBe(true);
    expect(JSON.parse(await readFile(f.file, 'utf8'))).toEqual([f.row]);
  });

  // retain the persisted role fence across restart when a selected stop throws
  it('retries only the persisted exact Conductor ancestry after a stop failure', async () => {
    const fixture = await workspace();
    const f = await predecessor(fixture);
    expect(await f.agents.tokenHolder(f.token)).toMatchObject({ id: 'old-role' });
    const captured = vi.spyOn(fixture.launch, 'prepareConductorRetirement');
    const retire = vi.spyOn(fixture.launch, 'retireConductor').mockRejectedValueOnce(new Error('synthetic stop failure'));
    expect(await f.agents.close(f.holder.agentId, { retired: true, requireConductorRetirement: true })).toBe(false);
    expect(await f.agents.tokenHolder(f.token)).toBeUndefined();
    const [retained] = JSON.parse(await readFile(f.file, 'utf8'));
    expect(retained).toMatchObject({ holder: f.holder, role: 'conductor', lifecycle: 'failed',
      conductorRetirement: { ancestry: expect.arrayContaining([{ pid: f.holder.pid, startTime: f.holder.startTime }]) } });
    expect(retained.access).toBeUndefined();
    expect(await fixture.launch.holderRunning(f.holder)).toBe(true);
    const attach = vi.spyOn(f.processes, 'attach');
    // unreadable evidence cannot discard the only reference to a physical predecessor
    const unreadableFile = join(fixture.root, 'unreadable-agents.json');
    await writeFile(unreadableFile, JSON.stringify([{ ...retained, conductorRetirement: null }]), { mode: 0o600 });
    const unreadable = new StructuredAgents(f.processes, { file: unreadableFile });
    await unreadable.reattach();
    expect(await unreadable.close(f.holder.agentId, { retired: true })).toBe(false);
    expect(await unreadable.has(f.holder.agentId)).toBe(true);
    expect(retire).toHaveBeenCalledTimes(1);
    const restarted = new StructuredAgents(f.processes, { file: f.file });
    await restarted.reattach();
    expect(attach).not.toHaveBeenCalled();
    expect(await restarted.stop(f.holder.agentId, 'not a role retirement')).toBe(false);
    expect(await restarted.close(f.holder.agentId, { retired: true })).toBe(true);
    expect(retire).toHaveBeenCalledTimes(2);
    expect(captured).toHaveBeenCalledTimes(2); // original capture then provider revalidation
    expect(JSON.parse(await readFile(f.file, 'utf8'))).toEqual([]);
  });

  // pane removal is not proof that the direct native child honored its hangup
  it('holds the Conductor after its pane disappears until the exact surviving child exits', async () => {
    const fixture = await workspace();
    const exit = join(fixture.root, 'allow-child-exit');
    // keep the child alive through revocation and retain a bounded cleanup fallback
    const spec = { ...echo(0), args: ['-e', [
      "const fs = require('node:fs'); process.on('SIGHUP', () => {}); process.on('SIGTERM', () => {});",
      'setInterval(() => { if (fs.existsSync(process.argv[1])) process.exit(0); }, 10);',
      "setTimeout(() => process.exit(0), 12000); console.log('ready')",
    ].join(' '), exit] };
    const f = await predecessor(fixture, spec);
    const ready = await connect(f.holder.socket);
    const restarted = new StructuredAgents(f.processes, { file: f.file });
    try {
      expect(await nextLine(ready.lines, ready.channel)).toBe('ready');
      expect(await f.agents.close(f.holder.agentId, { retired: true, requireConductorRetirement: true })).toBe(false);
      expect((await run(tmux, ['-S', fixture.socketPath, 'list-panes', '-a', '-F', '#{pane_id}'])).stdout.trim()).toBe('%0');
      expect(JSON.parse(await readFile(f.file, 'utf8'))).toMatchObject([{ holder: f.holder, conductorRetirement: expect.any(Object) }]);
      await restarted.reattach();
      expect(existsSync(`/proc/${f.holder.pid}`)).toBe(true);
    } finally {
      await writeFile(exit, '');
    }
    // observe the actual exit before retrying the durable retirement
    await ready.closed;
    await vi.waitFor(() => expect(existsSync(`/proc/${f.holder.pid}`)).toBe(false));
    expect(await restarted.close(f.holder.agentId, { retired: true })).toBe(true);
    expect(JSON.parse(await readFile(f.file, 'utf8'))).toEqual([]);
  }, 8_000);

  it('passes lines through both ways and replays every line past the cursor a connection brings', async () => {
    const { place, launch } = await workspace();
    const holder = await launch.openHolderWindow(place, 'agent-1', echo(300));
    expect(holder).toBeDefined();

    const first = await connect(holder!.socket);
    expect(first.startTime).toMatch(/^\d+$/u);
    first.channel.send('{"type":"ping","text":"a\u2028b"}');
    expect(await nextLine(first.lines, first.channel)).toBe('{"type":"ping","text":"a\u2028b"}');

    // the echo arrives after this connection is gone: a connection that read one line gets the rest
    first.channel.send('while away');
    first.channel.close();
    await new Promise(resolve => setTimeout(resolve, 600));
    const second = await connect(holder!.socket, 1);
    expect(second.dropped).toBe(0);
    expect(await nextLine(second.lines, second.channel)).toBe('while away');
    second.channel.close();
    // a connection that read nothing gets every line the holder kept, in order
    const third = await connect(holder!.socket, 0);
    expect(await nextLine(third.lines, third.channel)).toBe('{"type":"ping","text":"a\u2028b"}');
    expect(await nextLine(third.lines, third.channel)).toBe('while away');
  });

  it('tells a connection whose cursor fell out of the replay buffer how many lines it missed, and replays what it kept', async () => {
    const { place, launch } = await workspace();
    // a buffer of 16 bytes keeps the last two lines of four
    const holder = await launch.openHolderWindow(place, 'agent-4', { ...echo(0), env: { RAC_HOLDER_REPLAY_BYTES: '16' } });
    const writer = await connect(holder!.socket);
    for (const line of ['line-1', 'line-2', 'line-3', 'line-4']) { writer.channel.send(line); expect(await nextLine(writer.lines, writer.channel)).toBe(line); }
    writer.channel.close();

    const late = await connect(holder!.socket, 1);
    expect(late.dropped).toBe(1);
    expect(await nextLine(late.lines, late.channel)).toBe('line-3');
    expect(await nextLine(late.lines, late.channel)).toBe('line-4');
  });

  it('cuts a line past its cap either way, and passes the next one whole', async () => {
    const { place, launch } = await workspace();
    const holder = await launch.openHolderWindow(place, 'agent-5', { ...echo(0), env: { RAC_HOLDER_MAX_LINE: '16' } });
    const writer = await connect(holder!.socket);
    writer.channel.send('x'.repeat(40));
    expect(await nextLine(writer.lines, writer.channel)).toBe('x'.repeat(16));
    writer.channel.send('after');
    expect(await nextLine(writer.lines, writer.channel)).toBe('after');
  });

  it('keeps the window after its child exits, with the child\'s stderr, and ends the connection', async () => {
    const { place, launch, socketPath } = await workspace();
    const holder = await launch.openHolderWindow(place, 'agent-2', echo(0));
    const connected = await connect(holder!.socket);
    connected.channel.send('exit');
    await connected.closed;
    await new Promise(resolve => setTimeout(resolve, 200));

    const dead = await run(tmux, ['-S', socketPath, 'display-message', '-p', '-t', holder!.pane, '#{pane_dead} #{pane_dead_status} #{@rac_role}']);
    expect(dead.stdout.trim()).toBe('1 3 holder');
    expect(await launch.captureHolder(holder!)).toContain('echo: bye');

    await launch.closeHolder(holder!);
    expect((await run(tmux, ['-S', socketPath, 'list-panes', '-a', '-F', '#{pane_id}'])).stdout).not.toContain(holder!.pane);
  });

  it('never lists the held process as a Terminal or as an Agent', async () => {
    const { place, launch, socket, panes } = await workspace();
    const holder = await launch.openHolderWindow(place, 'agent-3', echo(0));
    await connect(holder!.socket);

    expect((await launch.placePanes(place)).map(pane => pane.paneId)).not.toContain(holder!.pane);
    expect((await launch.placePanes(place)).length).toBe(1);
    // every pane's process reads as an Agent here, so only the holder's role keeps it out
    const discovery = new DiscoveryService(socketFinder([socket]), panes, processInspector());
    const agents = await discovery.refresh(true);
    expect(agents.map(agent => agent.pane?.paneId)).not.toContain(holder!.pane);
    expect(agents).toHaveLength(1);
  });

  it('replays through a bridged shared socket and closes only its exact tagged window', async () => {
    const { root, place, socketPath, launch } = await bridgedWorkspace();
    const hostHome = join(root, 'host-home');
    const spec = echo(250);
    spec.args[1] = `process.stdout.write('home=' + process.env.HOME + '\\n'); ${spec.args[1]}`;
    const holder = await launch.openHolderWindow(place, 'agent-host', { ...spec, env: { HOME: hostHome } });
    expect(holder).toMatchObject({ host: true, tmuxSocket: socketPath, socket: join(root, '.data/structured/holders/agent-host.sock') });

    const first = await connect(holder!.socket);
    expect(await nextLine(first.lines, first.channel)).toBe(`home=${hostHome}`);
    first.channel.send('before deploy');
    first.channel.close();
    await new Promise(resolve => setTimeout(resolve, 450));
    const attached = await connect(holder!.socket, 1);
    expect(await nextLine(attached.lines, attached.channel)).toBe('before deploy');

    await launch.closeHolder(holder!);
    expect(await launch.holderRunning(holder!)).toBe(false);
    const remaining = await run(tmux, ['-S', socketPath, 'list-panes', '-a', '-F', '#{pane_current_command}']);
    expect(remaining.stdout).toContain('cat');
  });
});
