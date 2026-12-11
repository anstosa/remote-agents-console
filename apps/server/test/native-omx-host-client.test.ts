import { chmod, mkdir, mkdtemp, rm, realpath } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { expect, test } from 'vitest';
import { readNativeOmxReady, retireNativeOmxHolder, terminateNativeOmxHolder, validNativeOmxHolderControl } from '../src/transports/native-omx-host-client.js';
import { NativeOmxOwnerStore } from '../src/transports/native-omx-owner-store.js';
import { NativeOmxDurableOwner } from '../src/transports/native-omx-durable-owner.js';
import { prepareNativeOmxHolderLaunch } from '../src/adapters/native-omx-launch.js';

const processIdentity = { pid: 101, startTime: 'linux:12345678-1234-1234-1234-123456789abc:1234' };
const proof = {
  contract: 'omx.native-app-server/v1', bindingId: 'binding', bindingGeneration: 1, rootId: 'root', ownerInstanceId: 'owner',
  launcher: processIdentity, appServer: { pid: 102, startTime: 'linux:12345678-1234-1234-1234-123456789abc:1235', executableDigest: 'a'.repeat(64) },
  canonicalCwd: '/tmp/workspace', canonicalCodexHome: '/tmp/profile',
  pluginDistributionDigest: 'sha256:' + 'b'.repeat(64), rendezvousPath: '/tmp/private/rendezvous.sock',
};
const qualification = {
  artifacts: { launcher: { root: '/fixture/dist', entrypoint: '/fixture/dist/omx.js', expectedDigest: 'sha256:' + 'c'.repeat(64) }, plugin: { root: '/fixture/plugin', expectedDigest: proof.pluginDistributionDigest } },
  codexProgram: '/fixture/codex', codexExecutableDigest: proof.appServer.executableDigest, canonicalCwd: proof.canonicalCwd, canonicalCodexHome: proof.canonicalCodexHome,
};
const status = {
  version: 1, ok: true, status: { version: 1, launchId: 'launch', supervisor: processIdentity,
    control: { phase: 'ready', lastSequence: 3, pendingPromptCount: 0, selectedThreadId: 'thread', proof } },
};
const close = { bindingId: 'binding', bindingGeneration: 1, rootId: 'root', mode: 'terminate', appServer: 'exited',
  binding: 'finalized', stateFlushed: true, sessionEndObserved: true, releasedAt: 1 };

// run a disposable private control endpoint and record exact requests
async function endpoint(run: (context: { ref: { socket: string; ownerDirectory: string; launchId: string; ownerInstanceId: string; qualification: typeof qualification }; requests: unknown[]; responses: unknown[] }) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-omx-client-')));
  const ownerDirectory = join(root, 'agent.omx');
  const socket = join(ownerDirectory, 'control.sock');
  await mkdir(ownerDirectory, { mode: 0o700 });
  const requests: unknown[] = [];
  const responses: unknown[] = [status, { version: 1, ok: true, close }];
  const server = createServer(connection => {
    connection.setEncoding('utf8');
    let input = '';
    connection.on('data', chunk => {
      input += chunk;
      // answer one complete request
      if (!input.endsWith('\n')) return;
      requests.push(JSON.parse(input));
      connection.end(JSON.stringify(responses.shift()) + '\n');
    });
  });
  try {
    server.listen(socket);
    await once(server, 'listening');
    await chmod(socket, 0o600);
    await run({ ref: { socket, ownerDirectory, launchId: 'launch', ownerInstanceId: 'owner', qualification }, requests, responses });
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('ready proof must match the selected actual native thread', async () => {
  await endpoint(async ({ ref, requests }) => {
    const result = await readNativeOmxReady(ref, 'thread');
    expect(result).toMatchObject({ proof, threadId: 'thread', sequence: 3, control: ref });
    expect(result.control.ownerDirectoryIdentity).toMatchObject({ uid: process.getuid?.() });
    await expect(readNativeOmxReady({ ...result.control, ownerDirectoryIdentity: { ...result.control.ownerDirectoryIdentity, inode: '0' } }, 'thread')).rejects.toThrow('owner directory changed');
    expect(requests).toEqual([{ version: 1, action: 'status' }]);
  });
  await endpoint(async ({ ref, requests }) => {
    await expect(readNativeOmxReady(ref, 'foreign')).rejects.toThrow('selected thread unproved');
    expect(requests).toHaveLength(1);
  });
});

test('terminate submits the exact status-selected binding and requires the complete final receipt', async () => {
  await endpoint(async ({ ref, requests }) => {
    expect(await terminateNativeOmxHolder(ref)).toEqual(close);
    expect(requests).toEqual([
      { version: 1, action: 'status' },
      { version: 1, action: 'terminate', selector: { launchId: 'launch', ownerInstanceId: 'owner', bindingId: 'binding', bindingGeneration: 1, rootId: 'root', launcher: processIdentity } },
    ]);
  });
});

test('foreign status and private capability leakage refuse before the terminate frame', async () => {
  await endpoint(async ({ ref, requests, responses }) => {
    responses[0] = { ...status, status: { ...status.status, launchId: 'other' } };
    await expect(terminateNativeOmxHolder(ref)).rejects.toThrow('status unavailable');
    expect(requests).toHaveLength(1);
  });
  await endpoint(async ({ ref, requests, responses }) => {
    responses[0] = { ...status, status: { ...status.status, control: { ...status.status.control, proof: { ...proof, reconnectCapability: 'a'.repeat(40) } } } };
    await expect(terminateNativeOmxHolder(ref)).rejects.toThrow('status unavailable');
    expect(requests).toHaveLength(1);
  });
});

test('a partial close or mispermissioned endpoint is not a successful stop', async () => {
  await endpoint(async ({ ref, requests, responses }) => {
    responses[1] = { version: 1, ok: true, close: { ...close, stateFlushed: false } };
    await expect(terminateNativeOmxHolder(ref)).rejects.toThrow('termination unproved');
    expect(requests).toHaveLength(2);
  });
  await endpoint(async ({ ref, requests }) => {
    await chmod(ref.socket, 0o666);
    await expect(terminateNativeOmxHolder(ref)).rejects.toThrow('private endpoint unavailable');
    expect(requests).toHaveLength(0);
  });
});

test('fresh descriptor is private and tied to the exact generic holder path', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-omx-desc-')));
  const descriptor = { version: 1 as const, pluginDistributionDigest: proof.pluginDistributionDigest, codexExecutableDigest: proof.appServer.executableDigest,
    artifacts: { launcher: { root: '/fixture/dist', entrypoint: '/fixture/dist/omx.js', expectedDigest: 'sha256:' + 'c'.repeat(64) }, plugin: { root: '/fixture/plugin', expectedDigest: proof.pluginDistributionDigest } },
    launch: { contract: 'omx.native-app-server/v1' as const, launchId: 'launch', ownerInstanceId: 'owner',
      cwd: '/tmp/workspace', profile: { codexHome: '/tmp/profile' }, codex: { program: '/bin/false', args: ['app-server'], environment: {} } } };
  try {
    const prepared = await prepareNativeOmxHolderLaunch(root, 'agent', descriptor.launch.cwd, descriptor);
    expect(validNativeOmxHolderControl(prepared.control, 'agent', join(root, 'agent.sock'))).toBe(true);
    expect(validNativeOmxHolderControl(prepared.control, 'other', join(root, 'other.sock'))).toBe(false);
    expect(validNativeOmxHolderControl({ ...prepared.control, socket: join(root, 'elsewhere.sock') }, 'agent', join(root, 'agent.sock'))).toBe(false);
    await expect(prepareNativeOmxHolderLaunch(root, 'agent', descriptor.launch.cwd, descriptor)).rejects.toThrow();
    await prepared.removeUnstarted();
    const next = await prepareNativeOmxHolderLaunch(root, 'agent', descriptor.launch.cwd, descriptor);
    await next.removeUnstarted();
    await mkdir(next.control.ownerDirectory, { mode: 0o700 });
    const replacement = await prepareNativeOmxHolderLaunch(root, 'agent', descriptor.launch.cwd, { ...descriptor, launch: { ...descriptor.launch, launchId: 'next-launch' } });
    expect(replacement.control.ownerDirectory).not.toBe(next.control.ownerDirectory);
    expect(validNativeOmxHolderControl(replacement.control, 'agent', join(root, 'agent.sock'))).toBe(true);
    await replacement.removeUnstarted();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


// retry the exact terminal receipt even though the old control socket has already closed
test('an interrupted generic holder close can recover only its retained terminal owner', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-omx-retry-')));
  const ownerDirectory = join(root, 'owner');
  try {
    const store = await NativeOmxOwnerStore.create(ownerDirectory);
    const durable = NativeOmxDurableOwner.fresh(store);
    const privateProof = { ...proof, contract: 'omx.native-app-server/v1' as const, reconnectCapability: 'a'.repeat(40) };
    await durable.persist(privateProof, undefined, 1);
    await durable.persist(privateProof, 'thread', 3);
    await durable.persistTerminal({ launchId: 'launch', ownerInstanceId: 'owner', supervisor: processIdentity,
      selectedThreadId: 'thread', lastSequence: 5, publicProof: { ...proof, contract: 'omx.native-app-server/v1' },
      close: { ...close, mode: 'terminate', binding: 'finalized', appServer: 'exited' } });
    const identity = store.identity();
    const ref = { socket: join(ownerDirectory, 'control.sock'), ownerDirectory, launchId: 'launch', ownerInstanceId: 'owner',
      ownerProof: { ...proof, contract: 'omx.native-app-server/v1' as const }, selectedThreadId: 'thread', qualification,
      ownerDirectoryIdentity: { device: String(identity.dev), inode: String(identity.ino), uid: identity.uid },
    };
    expect(await terminateNativeOmxHolder(ref)).toEqual(close);
    await expect(terminateNativeOmxHolder({ ...ref, launchId: 'other' })).rejects.toThrow();
    await retireNativeOmxHolder(ref);
    await expect(terminateNativeOmxHolder(ref)).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
