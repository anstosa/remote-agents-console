import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, readlinkSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { captureCodexConductorPeer, snapshotCodexConductorSocket, type CodexConductorSocketSnapshot } from '../src/transports/codex-conductor-peer.js';

const roots: string[] = [];
const servers: Server[] = [];
const peers: Socket[] = [];
const relays: ChildProcess[] = [];

const relayFixture = `
const net = require('node:net');
// forward harmless test bytes through a separate process and socket
const server = net.createServer(incoming => {
  const outgoing = net.connect(process.argv[2]);
  incoming.on('error', () => outgoing.destroy());
  outgoing.on('error', () => incoming.destroy());
  incoming.pipe(outgoing).pipe(incoming);
});
server.listen(process.argv[1], () => process.stdout.write('ready\\n'));
`;

// retire only the known test resources
afterEach(async () => {
  // close this fixture's client and accepted sockets first
  for (const peer of peers.splice(0)) peer.destroy();
  // stop only the separately spawned test relay
  for (const relay of relays.splice(0)) {
    // no signal goes to a former fixture child that already exited
    if (relay.exitCode === null && relay.signalCode === null) {
      const closed = once(relay, 'exit');
      relay.kill('SIGKILL');
      await closed;
    }
  }
  // these servers own only temporary fixture endpoints
  for (const server of servers.splice(0)) await new Promise<void>(resolve => server.close(() => resolve()));
  // remove only temporary paths allocated by these fixtures
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

// observe the exact fixture process coordinates without treating a name as proof
function fixtureBirth(pid: number) {
  const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const startTime = raw.slice(raw.lastIndexOf(')') + 2).split(' ')[19]!;
  return { pid, startTime, bootId: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() };
}

// open one private socket path and retain its connections for cleanup
async function fixture() {
  const directory = await mkdtemp('/tmp/rac-codex-peer-');
  roots.push(directory);
  const path = join(directory, 'holder.sock');
  const accepted: Socket[] = [];
  const server = createServer(socket => {
    peers.push(socket);
    accepted.push(socket);
    // echo harmless bytes only, so the relay's forwarding is observable
    socket.pipe(socket);
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => resolve());
  });
  return { directory, path, accepted, server };
}

// retain only the exact connected fixture socket
async function openPeer(path: string) {
  const socket = connect(path);
  peers.push(socket);
  await once(socket, 'connect');
  return socket;
}

// a separate pid accepts the relayed client's actual kernel peer
async function openRelay(relayPath: string, target: string): Promise<number> {
  const relay = spawn(process.execPath, ['--input-type=commonjs', '-e', relayFixture, relayPath, target], {
    env: {}, cwd: '/', stdio: ['ignore', 'pipe', 'ignore'],
  });
  relays.push(relay);
  const first = await Promise.race([
    once(relay.stdout, 'data').then(([value]) => String(value)),
    once(relay, 'exit').then(() => 'closed'),
  ]);
  expect(first).toBe('ready\n');
  return relay.pid!;
}

// produce an expectation assembled from independently selected fixture ownership
function expectOwner(snapshot: CodexConductorSocketSnapshot, pid = process.pid) {
  return { clientSocketInode: snapshot.clientSocketInode, expectedNetNamespace: snapshot.netNamespace, expectedHolderBirth: fixtureBirth(pid) };
}

describe.runIf(process.platform === 'linux')('Codex Conductor connected holder proof', () => {
  // verify the live reciprocal peer on the fixture holder's accepted fd
  it('captures the exact connected holder without a server handshake', async () => {
    const f = await fixture();
    const client = await openPeer(f.path);
    const local = snapshotCodexConductorSocket(client);
    const expected = expectOwner(local);
    const recorded = { ...expected, expectedHolderBirth: { ...expected.expectedHolderBirth, unrelated: 'omit fixture text' } };
    const observed = await captureCodexConductorPeer(recorded);
    expect(observed).toMatchObject({
      schema: 'rac-codex-conductor-peer/v1', clientSocketInode: local.clientSocketInode,
      holderBirth: expected.expectedHolderBirth, netNamespace: local.netNamespace,
    });
    expect(observed.holderBirth).toEqual(expected.expectedHolderBirth);
    expect(observed.peerSocketInode).toBe(snapshotCodexConductorSocket(f.accepted[0]!).clientSocketInode);
    expect(readlinkSync(`/proc/self/fd/${observed.holderFd}`)).toBe(`socket:[${observed.peerSocketInode}]`);
    expect(local.stillCurrent()).toBe(true);
  });

  // independent process lifetime and namespace expectations cannot be substituted
  it('rejects a wrong process, stale birth, or different network namespace', async () => {
    const f = await fixture();
    const client = await openPeer(f.path);
    const local = snapshotCodexConductorSocket(client);
    const another = await openRelay(join(f.directory, 'unused.sock'), f.path);
    const expected = expectOwner(local);
    await expect(captureCodexConductorPeer(expectOwner(local, another))).rejects.toMatchObject({ code: 'codex_conductor_peer_unavailable' });
    await expect(captureCodexConductorPeer({
      ...expected, expectedHolderBirth: { ...expected.expectedHolderBirth, startTime: String(BigInt(expected.expectedHolderBirth.startTime) + 1n) },
    })).rejects.toMatchObject({ code: 'codex_conductor_peer_unavailable' });
    const namespaceId = BigInt(local.netNamespace.slice(5, -1));
    await expect(captureCodexConductorPeer({
      ...expected, expectedNetNamespace: `net:[${namespaceId + 1n}]`,
    })).rejects.toMatchObject({ code: 'codex_conductor_peer_unavailable' });
  });

  // forwarded application bytes do not prove the peer is the original holder
  it('rejects a working relay because its accepted peer belongs to another pid', async () => {
    const f = await fixture();
    const relayed = join(f.directory, 'relay.sock');
    const relayPid = await openRelay(relayed, f.path);
    const client = await openPeer(relayed);
    const returned = once(client, 'data');
    client.write('fixture');
    expect(String((await returned)[0])).toBe('fixture');
    expect(f.accepted).toHaveLength(1);
    const local = snapshotCodexConductorSocket(client);
    await expect(captureCodexConductorPeer(expectOwner(local))).rejects.toMatchObject({ code: 'codex_conductor_peer_unavailable' });
    // the same inode has a real peer, but only the relay's exact birth owns it
    await expect(captureCodexConductorPeer(expectOwner(local, relayPid))).resolves.toMatchObject({
      holderBirth: fixtureBirth(relayPid), clientSocketInode: local.clientSocketInode,
    });
    expect(local.stillCurrent()).toBe(true);
  });

  // retained numbers do not turn closed descriptors into current capability
  it('invalidates a closed client socket locally and in host capture', async () => {
    const f = await fixture();
    const client = await openPeer(f.path);
    const local = snapshotCodexConductorSocket(client);
    const expected = expectOwner(local);
    const closed = once(client, 'close');
    client.destroy();
    await closed;
    expect(local.stillCurrent()).toBe(false);
    expect(() => snapshotCodexConductorSocket(client)).toThrow(/proof unavailable/u);
    await expect(captureCodexConductorPeer(expected)).rejects.toMatchObject({ code: 'codex_conductor_peer_unavailable' });
  });
});
