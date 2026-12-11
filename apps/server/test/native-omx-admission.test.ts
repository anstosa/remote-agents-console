import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { nativeOmxOwnerKey } from '../src/adapters/native-omx-launch.js';
import { adhocScratchPlace } from '../src/places/places.js';
import { StructuredAgents, type StructuredProcesses } from '../src/transports/structured-agents.js';
import type { StructuredConnection } from '../src/transports/structured.js';

// exercise only a fake process and a real private status socket, never a running RAC agent
async function fixture(thread: string | undefined, verify: (agents: StructuredAgents, started: Promise<string | undefined>, release: () => void, stops: string[], file: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-omx-adm-')));
  const file = join(root, 'records.json');
  let server: Server | undefined;
  let resolveStatus!: () => void;
  let statusObserved!: () => void;
  const gate = new Promise<void>(resolve => { resolveStatus = resolve; });
  const requested = new Promise<void>(resolve => { statusObserved = resolve; });
  const stops: string[] = [];
  const connection: StructuredConnection = {
    deliver: vi.fn(async () => 'refused' as const),
    newConversation: async () => false, renameConversation: async () => false, compact: async () => 'unavailable',
    models: async () => [], setModel: async () => false, steer: async () => false, cancel: async () => undefined,
    answer: async () => false, close: () => {},
  };
  const processes: StructuredProcesses = {
    start: async (launch, emit) => {
      const socket = join(root, launch.id + '.sock');
      // a plain report fixture intentionally provides no genuine owner
      if (thread === undefined) {
        queueMicrotask(() => {
          emit({ type: 'conversation', id: 'thread' });
          emit({ type: 'report', report: { loaded: true, sandbox: { engaged: false }, version: '0.174.0', nonce: launch.nonce } });
        });
        statusObserved();
        return { holder: { agentId: launch.id, socket, pane: '%fixture' }, connection };
      }
      const ownerDirectory = join(root, nativeOmxOwnerKey(launch.id, 'launch', 'owner'));
      await mkdir(ownerDirectory, { mode: 0o700 });
      const control = join(ownerDirectory, 'control.sock');
      server = createServer(client => {
        client.once('data', () => {
          statusObserved();
          void gate.then(() => {
            const launcher = { pid: 101, startTime: 'linux:12345678-1234-1234-1234-123456789abc:1234' };
            const proof = {
              contract: 'omx.native-app-server/v1', bindingId: 'binding', bindingGeneration: 1, rootId: 'root',
              ownerInstanceId: 'owner', canonicalCwd: root, canonicalCodexHome: '/isolated-profile',
              launcher, appServer: { pid: 102, startTime: 'linux:12345678-1234-1234-1234-123456789abc:1235', executableDigest: 'a'.repeat(64) },
              pluginDistributionDigest: 'sha256:' + 'b'.repeat(64), rendezvousPath: '/isolated-private/control.sock',
            };
            client.end(JSON.stringify({ version: 1, ok: true, status: { version: 1, launchId: 'launch', supervisor: launcher,
              control: { phase: 'ready', proof, selectedThreadId: thread, lastSequence: 3, pendingPromptCount: 0 } } }) + '\n');
          });
        });
      });
      server.listen(control);
      await once(server, 'listening');
      await chmod(control, 0o600);
      // native report alone must not publish live state before exact owner proof
      queueMicrotask(() => {
        emit({ type: 'conversation', id: 'thread' });
        emit({ type: 'report', report: { loaded: true, sandbox: { engaged: false }, version: '0.174.0', nonce: launch.nonce } });
      });
      return { connection, holder: { agentId: launch.id, socket, pane: '%fixture', tmuxSocket: '/fixture-tmux', host: true,
        nativeOmx: { socket: control, ownerDirectory, launchId: 'launch', ownerInstanceId: 'owner', qualification: { artifacts: { launcher: { root: '/fixture/dist', entrypoint: '/fixture/dist/omx.js', expectedDigest: 'sha256:' + 'c'.repeat(64) }, plugin: { root: '/fixture/plugin', expectedDigest: 'sha256:' + 'b'.repeat(64) } }, codexProgram: '/fixture/codex', codexExecutableDigest: 'a'.repeat(64), canonicalCwd: root, canonicalCodexHome: '/isolated-profile' } } } };
    },
    attach: async () => undefined,
    stderr: async () => undefined,
    stop: async holder => { stops.push(holder.agentId); },
  };
  const agents = new StructuredAgents(processes, { file, reportTimeoutMs: 5_000 });
  const started = agents.launch(adhocScratchPlace(root), 'omx');
  try {
    await requested;
    await verify(agents, started, resolveStatus, stops, file);
  } finally {
    resolveStatus();
    await started.catch(() => undefined);
    server?.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('genuine native OMX remains starting until its exact selected owner is durably retained', async () => {
  await fixture('thread', async (agents, started, release, stops, file) => {
    expect((await agents.agents())[0]?.structured?.lifecycle).toBe('starting');
    release();
    const id = await started;
    expect(id).toBeDefined();
    expect((await agents.agents())[0]?.structured?.lifecycle).toBe('live');
    const persisted = JSON.parse(await readFile(file, 'utf8'));
    expect(persisted[0].holder.nativeOmx).toMatchObject({ selectedThreadId: 'thread', ownerProof: { bindingId: 'binding' } });
    expect(persisted[0].holder.nativeOmx.ownerProof).not.toHaveProperty('reconnectCapability');
    expect(stops).toEqual([]);
  });
}, 10_000);

test('foreign selected thread cannot turn an OMX process report into live admission', async () => {
  await fixture('foreign', async (agents, started, release, stops) => {
    expect((await agents.agents())[0]?.structured?.lifecycle).toBe('starting');
    release();
    await started;
    expect((await agents.agents())[0]?.structured?.lifecycle).toBe('failed');
    expect(stops).toHaveLength(1);
  });
}, 10_000);


test('a fresh OMX report without owner control is never adopted as live', async () => {
  await fixture(undefined, async (agents, started, _release, stops) => {
    await started;
    expect((await agents.agents())[0]?.structured?.lifecycle).toBe('failed');
    expect(stops).toHaveLength(1);
  });
}, 10_000);
