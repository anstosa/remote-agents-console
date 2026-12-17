import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readlinkSync, rmSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as immediate, setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { consumeCodexConductorBootstrap, discardCodexConductorBootstrap, receiveCodexConductorBootstrap, sendCodexConductorBootstrap,
  type CodexConductorBootstrapExchangeIdentity, type CodexConductorBootstrapHandoff } from '../src/transports/codex-conductor-bootstrap-channel.js';
import { attestCodexConductorControlPeer } from '../src/transports/codex-conductor-control-socket.js';
import { snapshotCodexConductorHostSelf } from '../src/transports/codex-conductor-host-self.js';
import { snapshotCodexConductorSocket } from '../src/transports/codex-conductor-peer.js';

const sockets: Socket[] = [];
const directories: string[] = [];
const servers: Server[] = [];
const handoffs: CodexConductorBootstrapHandoff[] = [];
const schema = 'rac-codex-conductor-host-bootstrap/v1';

// retire only test-owned handles, sockets, listeners and paths
afterEach(async () => {
  // no test keeps a borrowed key after fixture cleanup
  for (const handoff of handoffs.splice(0)) discardCodexConductorBootstrap(handoff);
  // close the fixtures' exact network endpoints, never a neighboring socket
  for (const socket of sockets.splice(0)) socket.destroy();
  // wait for the test-owned server handles to retire
  for (const server of servers.splice(0)) await new Promise<void>(resolve => { server.close(() => resolve()); });
  // only fixture mkdtemp roots are cleanup targets
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

// build two real reciprocal peers without an injected identity proof
async function pair(allowHalfOpen = true) {
  const path = mkdtempSync(join(tmpdir(), 'rac-boot-keys-'));
  directories.push(path);
  const listener = createServer({ allowHalfOpen, pauseOnConnect: true });
  servers.push(listener);
  listener.listen(join(path, 'fixture.sock'));
  await once(listener, 'listening');
  const connected = once(listener, 'connection');
  const client = connect({ path: join(path, 'fixture.sock'), allowHalfOpen });
  sockets.push(client);
  const [[server]] = await Promise.all([connected, once(client, 'connect')]) as [[Socket], unknown[]];
  sockets.push(server);
  const self = snapshotCodexConductorHostSelf('/proc');
  const task = { pid: self.hostPid, startTime: self.startTime, bootId: self.bootId };
  const clientProofLifetime = new AbortController();
  const serverProofLifetime = new AbortController();
  const [clientPeer, serverPeer] = await Promise.all([
    attestCodexConductorControlPeer(client, task, clientProofLifetime.signal),
    attestCodexConductorControlPeer(server, task, serverProofLifetime.signal),
  ]);
  const identity = snapshotCodexConductorSocket(server);
  expect(clientPeer).toBeDefined();
  expect(serverPeer).toBeDefined();
  return { client, server, clientPeer: clientPeer!, serverPeer: serverPeer!, serverProofLifetime, serverInode: identity.clientSocketInode };
}

// generate only public deterministic fixture bytes and a fresh launch selector
function wireFixture(raw = JSON.stringify({ schema, fixture: 'owned' })) {
  const descriptor = Buffer.from(raw);
  const expected = { nonce: randomUUID(), descriptorSha256: createHash('sha256').update(descriptor).digest('hex') };
  // represent the exact fixed framed public descriptor independently of the product encoder
  const packet = Buffer.alloc(descriptor.length + 4);
  packet.writeUInt32BE(descriptor.length);
  descriptor.copy(packet, 4);
  // fixture validation does not authorize any host operation
  const validateDescriptor = (value: Readonly<Record<string, unknown>>): boolean =>
    value.schema === schema && value.fixture === 'owned' && Object.keys(value).length === 2;
  return { descriptor, expected, packet, validateDescriptor };
}

// mirror only the fixed public receipt grammar for raw framing adversaries
function publicFrame(phase: string, id: CodexConductorBootstrapExchangeIdentity): string {
  return `RAC-CODEX-CONDUCTOR-BOOTSTRAP/1 ${phase} ${id.nonce} ${id.descriptorSha256}\n`;
}

// track only static public records at the raw fixture side
function publicReader(socket: Socket) {
  let received = '';
  // no fixture reader is attached to the bootstrap receiver's secret input
  socket.on('data', bytes => { received += bytes.toString('ascii'); });
  socket.resume();
  // wait for one exact cumulative public transcript
  const read = (expected: string) => vi.waitFor(() => expect(received).toBe(expected));
  return { read, received: () => received };
}

// write a raw packet in independently scheduled nonempty fragments
async function fragmented(socket: Socket, packet: Buffer, parts: readonly number[]): Promise<void> {
  let offset = 0;
  // the fixed pauses exercise packet boundaries without relying on a particular transport split
  for (const next of [...parts, packet.length]) {
    await new Promise<void>((resolve, reject) => {
      socket.write(packet.subarray(offset, next), error => {
        // propagate only the test fixture's own write error
        if (error != null) reject(error);
        else resolve();
      });
    });
    offset = next;
    await delay(5);
  }
}

// distinguish actual kernel fd absence from a cosmetic socket label
function stillOpen(inode: number): boolean {
  return readdirSync('/proc/self/fd').some(fd => {
    try { return readlinkSync(`/proc/self/fd/${fd}`) === `socket:[${inode}]`; }
    catch (error) {
      // the directory reader can itself have closed before checking its fd
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  });
}

// preserve each successful handle for idempotent fixture cleanup
function retain(handle: CodexConductorBootstrapHandoff | undefined): CodexConductorBootstrapHandoff {
  expect(handle).toBeDefined();
  handoffs.push(handle!);
  return handle!;
}

describe('private bootstrap key channel', () => {
  // a descriptor receipt cannot authorize key delivery after the owning RAC scope withdraws
  it('rechecks the independent owning scope before sending the secret record', async () => {
    const f = await pair();
    const wire = wireFixture();
    let current = true;
    const writes = vi.spyOn(f.client, 'write');
    const received = receiveCodexConductorBootstrap({ ...wire, socket: f.server, peer: f.serverPeer,
      // withdraw only after the receiver has independently validated the full public descriptor
      validateDescriptor(value) { const valid = wire.validateDescriptor(value); current = false; return valid; }
    });
    const controllerKey = Buffer.alloc(32, 0x42);
    const answerKey = Buffer.alloc(32, 0x37);
    const sending = sendCodexConductorBootstrap({ ...wire, socket: f.client, peer: f.clientPeer,
      controllerKey, answerKey, current: () => current });
    expect(await sending).toBeUndefined();
    expect(await received).toBeUndefined();
    expect(writes.mock.calls.some(([bytes]) => Buffer.isBuffer(bytes) && bytes.length === 64)).toBe(false);
    expect(controllerKey.equals(Buffer.alloc(32))).toBe(true);
    expect(answerKey.equals(Buffer.alloc(32))).toBe(true);
  });

  // physical delivery does not preserve permission to borrow a handoff after scope withdrawal
  it('refuses a completed handoff when its receiver owner is no longer current', async () => {
    const f = await pair();
    const wire = wireFixture();
    let current = true;
    const received = receiveCodexConductorBootstrap({ ...wire, socket: f.server, peer: f.serverPeer, current: () => current });
    const delivery = sendCodexConductorBootstrap({ ...wire, socket: f.client, peer: f.clientPeer,
      controllerKey: Buffer.alloc(32, 8), answerKey: Buffer.alloc(32, 9) });
    const handoff = retain(await received);
    expect(await delivery).toBeDefined();
    current = false;
    const consumer = vi.fn(() => undefined);
    expect(consumeCodexConductorBootstrap(handoff, consumer)).toBe(false);
    expect(consumer).not.toHaveBeenCalled();
  });

  // prove delivery over two exact kernel peers and prove close before any key borrow
  it.each([false, true])('delivers one opaque handoff only after the receiver fd is gone (allowHalfOpen=%s)', async allowHalfOpen => {
    const f = await pair(allowHalfOpen);
    const wire = wireFixture();
    const controllerKey = Buffer.alloc(32, 0x42);
    const answerKey = Buffer.alloc(32, 0x37);
    expect(stillOpen(f.serverInode)).toBe(true);
    const received = receiveCodexConductorBootstrap({ ...wire, socket: f.server, peer: f.serverPeer });
    const sending = sendCodexConductorBootstrap({ ...wire, socket: f.client, peer: f.clientPeer, controllerKey, answerKey });
    const [token, receipt] = await Promise.all([received, sending]);
    const handoff = retain(token);
    expect(receipt).toEqual({ schema: 'rac-codex-conductor-bootstrap-delivery/v1', ...wire.expected });
    expect(Object.keys(handoff)).toEqual([]);
    expect(controllerKey.equals(Buffer.alloc(32))).toBe(true);
    expect(answerKey.equals(Buffer.alloc(32))).toBe(true);
    let borrowed: readonly Buffer[] = [];
    const consume = vi.fn(({ descriptor, controllerKey: leader, answerKey: parent }: { descriptor: Readonly<Record<string, unknown>>;
      controllerKey: Buffer; answerKey: Buffer }) => {
      expect(f.server.destroyed).toBe(true);
      expect(stillOpen(f.serverInode)).toBe(false);
      expect(descriptor).toEqual({ schema, fixture: 'owned' });
      expect(Object.isFrozen(descriptor)).toBe(true);
      expect(leader.equals(Buffer.alloc(32, 0x42))).toBe(true);
      expect(parent.equals(Buffer.alloc(32, 0x37))).toBe(true);
      expect(consumeCodexConductorBootstrap(handoff, consume)).toBe(false);
      borrowed = [leader, parent];
      return undefined;
    });
    expect(consumeCodexConductorBootstrap(Object.freeze({ ...handoff }), consume)).toBe(false);
    expect(consumeCodexConductorBootstrap(handoff, consume)).toBe(true);
    expect(consume).toHaveBeenCalledTimes(1);
    expect(borrowed.every(value => value.equals(Buffer.alloc(32)))).toBe(true);
    expect(consumeCodexConductorBootstrap(handoff, consume)).toBe(false);
  });

  // parse fragment boundaries without interpreting keys as json or as a new command
  it('accepts a fragmented public descriptor, exact keys and explicit finish only in phase', async () => {
    const f = await pair();
    const wire = wireFixture();
    const publicRead = publicReader(f.client);
    const receive = receiveCodexConductorBootstrap({ ...wire, socket: f.server, peer: f.serverPeer });
    const ready = publicFrame('READY', wire.expected);
    await publicRead.read(ready);
    await fragmented(f.client, wire.packet, [1, 3, 11]);
    const descriptorReceipt = ready + publicFrame('DESCRIPTOR-RECEIVED', wire.expected);
    await publicRead.read(descriptorReceipt);
    const keys = Buffer.alloc(64, 7);
    keys.fill(12, 32);
    await fragmented(f.client, keys, [5, 32, 40]);
    await publicRead.read(descriptorReceipt + publicFrame('KEYS-RECEIVED', wire.expected));
    await fragmented(f.client, Buffer.from(publicFrame('FINISH', wire.expected)), [1, 44]);
    f.client.end();
    const handoff = retain(await receive);
    expect(consumeCodexConductorBootstrap(handoff, input => {
      expect(stillOpen(f.serverInode)).toBe(false);
      expect(input.controllerKey.equals(Buffer.alloc(32, 7))).toBe(true);
      expect(input.answerKey.equals(Buffer.alloc(32, 12))).toBe(true);
      return undefined;
    })).toBe(true);
    keys.fill(0);
  });

  // a minted peer is not a bearer for some other actual kernel connection
  it('refuses a genuine proof from a different unix socket without a ready or key write', async () => {
    const f = await pair();
    const other = await pair();
    const wire = wireFixture();
    const receiverView = publicReader(f.client);
    expect(await receiveCodexConductorBootstrap({ ...wire, socket: f.server, peer: other.serverPeer })).toBeUndefined();
    expect(receiverView.received()).toBe('');
    const senderView = publicReader(other.server);
    const controllerKey = Buffer.alloc(32, 1);
    const answerKey = Buffer.alloc(32, 2);
    expect(await sendCodexConductorBootstrap({ ...wire, socket: other.client, peer: f.clientPeer, controllerKey, answerKey })).toBeUndefined();
    expect(senderView.received()).toBe('');
    expect(controllerKey.equals(Buffer.alloc(32))).toBe(true);
    expect(answerKey.equals(Buffer.alloc(32))).toBe(true);
  });

  // fail before key admission if any content differs from the exact canonical descriptor
  it.each(['noncanonical', 'hash', 'oversized'] as const)('rejects a %s public descriptor without a descriptor receipt', async kind => {
    const f = await pair();
    const wire = wireFixture(kind === 'noncanonical' ? `{"schema":"${schema}","fixture":"foreign","fixture":"owned"}` : undefined);
    // manipulate only the raw fixture packet, not an attested expected selector
    if (kind === 'hash') wire.packet[wire.packet.length - 3] = 0x6e;
    // invalid size must fail before any body allocation
    if (kind === 'oversized') wire.packet.writeUInt32BE(0xffff_ffff);
    const view = publicReader(f.client);
    const received = receiveCodexConductorBootstrap({ ...wire, socket: f.server, peer: f.serverPeer });
    const ready = publicFrame('READY', wire.expected);
    await view.read(ready);
    f.client.write(wire.packet);
    expect(await received).toBeUndefined();
    expect(view.received()).toBe(ready);
  });

  // close, loss and trailing data cannot be confused with a finished transport
  it.each(['duplicate-keys', 'overlong-keys', 'early-eof', 'trailing', 'proof-loss'] as const)(
    'rejects %s without producing a host handoff', async mode => {
      const f = await pair();
      const wire = wireFixture();
      const view = publicReader(f.client);
      const received = receiveCodexConductorBootstrap({ ...wire, socket: f.server, peer: f.serverPeer });
      const ready = publicFrame('READY', wire.expected);
      await view.read(ready);
      f.client.write(wire.packet);
      const publicAccepted = ready + publicFrame('DESCRIPTOR-RECEIVED', wire.expected);
      await view.read(publicAccepted);
      const keys = Buffer.alloc(mode === 'overlong-keys' ? 65 : 64, 45);
      // only the explicit duplicate fixture has identical half records
      if (mode !== 'duplicate-keys') keys.fill(67, 32);
      f.client.write(keys);
      // any recognized record must still finish under the exact live peer
      if (mode === 'early-eof' || mode === 'trailing' || mode === 'proof-loss') {
        await view.read(publicAccepted + publicFrame('KEYS-RECEIVED', wire.expected));
        // a peer losing independent attestation cannot finish despite having all bytes
        if (mode === 'proof-loss') f.serverProofLifetime.abort();
        // finish followed by a later byte is invalid even when delivered in another packet
        if (mode === 'trailing') {
          f.client.write(publicFrame('FINISH', wire.expected));
          await delay(10);
          f.client.write('x');
        }
        f.client.end();
      }
      expect(await received).toBeUndefined();
      await immediate();
      keys.fill(0);
      expect(stillOpen(f.serverInode)).toBe(false);
    });

  // a stale or malformed ready record must not release even public descriptor bytes
  it('zeroes sender-owned keys and refuses a wrong READY nonce', async () => {
    const f = await pair();
    const wire = wireFixture();
    const view = publicReader(f.server);
    const controllerKey = Buffer.alloc(32, 1);
    const answerKey = Buffer.alloc(32, 2);
    const sending = sendCodexConductorBootstrap({ ...wire, socket: f.client, peer: f.clientPeer, controllerKey, answerKey });
    f.server.write(publicFrame('READY', { ...wire.expected, nonce: randomUUID() }));
    expect(await sending).toBeUndefined();
    expect(view.received()).toBe('');
    expect(controllerKey.equals(Buffer.alloc(32))).toBe(true);
    expect(answerKey.equals(Buffer.alloc(32))).toBe(true);
  });

  // async consumers can never extend key view lifetime through their return value
  it('withdraws borrowed bytes immediately when a consumer returns a promise', async () => {
    const f = await pair();
    const wire = wireFixture();
    const received = receiveCodexConductorBootstrap({ ...wire, socket: f.server, peer: f.serverPeer });
    const delivery = sendCodexConductorBootstrap({ ...wire, socket: f.client, peer: f.clientPeer,
      controllerKey: Buffer.alloc(32, 8), answerKey: Buffer.alloc(32, 9) });
    const handoff = retain(await received);
    expect(await delivery).toBeDefined();
    let later: Promise<boolean> | undefined;
    const invalid = ((input: { controllerKey: Buffer; answerKey: Buffer }) => {
      later = Promise.resolve().then(() => input.controllerKey.equals(Buffer.alloc(32)) && input.answerKey.equals(Buffer.alloc(32)));
      return later;
    }) as unknown as Parameters<typeof consumeCodexConductorBootstrap>[1];
    expect(consumeCodexConductorBootstrap(handoff, invalid)).toBe(false);
    expect(await later).toBe(true);
    expect(consumeCodexConductorBootstrap(handoff, () => undefined)).toBe(false);
  });

  // caller cancellation continues to apply after socket retirement but before handoff consumption
  it('erases a never-borrowed handoff on cancellation after close', async () => {
    const f = await pair();
    const wire = wireFixture();
    const received = receiveCodexConductorBootstrap({ ...wire, socket: f.server, peer: f.serverPeer });
    const delivery = sendCodexConductorBootstrap({ ...wire, socket: f.client, peer: f.clientPeer,
      controllerKey: Buffer.alloc(32, 8), answerKey: Buffer.alloc(32, 9) });
    const handoff = retain(await received);
    expect(await delivery).toBeDefined();
    f.serverProofLifetime.abort();
    const callback = vi.fn(() => undefined);
    expect(consumeCodexConductorBootstrap(handoff, callback)).toBe(false);
    expect(callback).not.toHaveBeenCalled();
  });

  // an unresponsive peer cannot keep metadata or sender-owned keys indefinitely
  it('bounds a missing READY without sending bytes and zeroes both owned keys', async () => {
    const f = await pair();
    const wire = wireFixture();
    const view = publicReader(f.server);
    const controllerKey = Buffer.alloc(32, 3);
    const answerKey = Buffer.alloc(32, 6);
    expect(await sendCodexConductorBootstrap({ ...wire, socket: f.client, peer: f.clientPeer, controllerKey, answerKey,
      metadataMs: 25 })).toBeUndefined();
    expect(view.received()).toBe('');
    expect(controllerKey.equals(Buffer.alloc(32))).toBe(true);
    expect(answerKey.equals(Buffer.alloc(32))).toBe(true);
  });

  // timeout applies to an ignored token even after both peers have been closed
  it('expires a never-borrowed token at the original metadata deadline', async () => {
    const f = await pair();
    const wire = wireFixture();
    const received = receiveCodexConductorBootstrap({ ...wire, socket: f.server, peer: f.serverPeer, metadataMs: 500 });
    const delivery = sendCodexConductorBootstrap({ ...wire, socket: f.client, peer: f.clientPeer,
      controllerKey: Buffer.alloc(32, 8), answerKey: Buffer.alloc(32, 9) });
    const handoff = retain(await received);
    expect(await delivery).toBeDefined();
    await delay(525);
    const callback = vi.fn(() => undefined);
    expect(consumeCodexConductorBootstrap(handoff, callback)).toBe(false);
    expect(callback).not.toHaveBeenCalled();
  });
});
