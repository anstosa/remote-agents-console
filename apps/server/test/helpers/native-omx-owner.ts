import { once } from 'node:events';
import { chmod, mkdir, realpath } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { nativeOmxOwnerKey } from '../../src/adapters/native-omx-launch.js';

// supply deterministic test-only owner status without a process, model, hook or live root
export async function fakeReadyNativeOmxHolder(rootPath: string, agentId: string, conversationId: string) {
  const root = await realpath(rootPath);
  await chmod(root, 0o700);
  const launchId = 'fixture-launch';
  const ownerInstanceId = 'fixture-owner';
  const ownerDirectory = join(root, nativeOmxOwnerKey(agentId, launchId, ownerInstanceId));
  const socket = join(ownerDirectory, 'control.sock');
  await mkdir(ownerDirectory, { mode: 0o700 });
  const launcher = { pid: 101, startTime: 'linux:12345678-1234-1234-1234-123456789abc:1234' };
  const proof = {
    contract: 'omx.native-app-server/v1', bindingId: 'fixture-binding', bindingGeneration: 1, rootId: 'fixture-root',
    ownerInstanceId, canonicalCwd: root, canonicalCodexHome: '/fixture-profile', launcher,
    appServer: { pid: 102, startTime: 'linux:12345678-1234-1234-1234-123456789abc:1235', executableDigest: 'a'.repeat(64) },
    pluginDistributionDigest: 'sha256:' + 'b'.repeat(64), rendezvousPath: '/fixture-private/control.sock',
  };
  const server = createServer(client => {
    // this fixture implements only the new owner's content-free ready observation
    client.once('data', () => client.end(JSON.stringify({
      version: 1, ok: true, status: { version: 1, launchId, supervisor: launcher,
        control: { phase: 'ready', lastSequence: 3, proof, selectedThreadId: conversationId, pendingPromptCount: 0 },
      },
    }) + '\n'));
  });
  server.listen(socket);
  await once(server, 'listening');
  await chmod(socket, 0o600);
  server.unref();
  return {
    holder: { socket: join(root, agentId + '.sock'), host: true as const, tmuxSocket: '/fixture-tmux',
      nativeOmx: { socket, ownerDirectory, launchId, ownerInstanceId, qualification: { artifacts: { launcher: { root: '/fixture/dist', entrypoint: '/fixture/dist/omx.js', expectedDigest: 'sha256:' + 'c'.repeat(64) }, plugin: { root: '/fixture/plugin', expectedDigest: proof.pluginDistributionDigest } }, codexProgram: '/fixture/codex', codexExecutableDigest: proof.appServer.executableDigest, canonicalCwd: root, canonicalCodexHome: '/fixture-profile' } } },
    close: () => server.close(),
  };
}
