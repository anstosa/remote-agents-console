import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { connect, type Socket } from 'node:net';
import { chmod, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { readlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { attestCodexConductorControlPeer, listenCodexConductorControl, readCodexConductorControlPeer,
  type CodexConductorControlPeer, type CodexConductorControlSocket, type CodexConductorControlSocketOptions } from '../src/transports/codex-conductor-control-socket.js';
import type { CodexConductorPeerProof } from '../src/transports/codex-conductor-channel.js';
import { CodexConductorHolderControl, codexConductorControllerMac, codexConductorRequestId, type CodexConductorChallenge } from '../src/transports/codex-conductor-holder-control.js';
import { snapshotCodexConductorHostSelf } from '../src/transports/codex-conductor-host-self.js';

const key = Buffer.alloc(32, 61);
const directories: string[] = [];
const listeners: CodexConductorControlSocket[] = [];
const sockets: Socket[] = [];
const selection = { method: 'thread/start' as const, params: { cwd: '/fixture', permissions: 'rac-conductor', approvalPolicy: 'never', contextRefreshSource: 'rac.console' } };

// retire only these synthetic listeners and temporary directories
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const listener of listeners.splice(0)) await listener.close();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

// bind an actual unix listener with no child process or console permissions
async function fixture(admit = true, options: Partial<Pick<CodexConductorControlSocketOptions, 'attestPeer' | 'peerMetadataMs' | 'admitActivation'>> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'rac-codex-control-'));
  directories.push(directory);
  const control = new CodexConductorHolderControl({ holderId: 'holder', generation: randomUUID(), key, selection, toolCatalog: [] });
  const write = vi.fn<CodexConductorControlSocketOptions['writeNative']>();
  const revoke = vi.fn<(_lease: unknown) => undefined>();
  const confirm = vi.fn(() => false);
  // the default is an explicit synthetic verifier, not a production proof
  const listener = await listenCodexConductorControl({ directory, control, writeNative: write, attestPeer: () => ({ current: () => true }),
    admitObservation: () => true, admitActivation: () => admit, confirmQuestion: confirm, revoke, ...options });
  listeners.push(listener);
  return { directory, listener, write, revoke, confirm };
}

// a test controls exactly when a trusted metadata verifier produces an observation
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

// read framed socket responses without selecting or timing out any operator answer
async function peer(path: string) {
  const socket = connect(path);
  sockets.push(socket);
  const frames: Record<string, unknown>[] = [];
  const waiting: Array<(value: Record<string, unknown>) => void> = [];
  const lines = createInterface({ input: socket });
  // a deliberate refusal can reset a stream with pending data
  lines.on('error', (error: NodeJS.ErrnoException) => {
    // only expected fixture-side disconnects are suppressed
    if (error.code !== 'EPIPE' && error.code !== 'ECONNRESET') throw error;
  });
  // preserve complete native frame order for deterministic assertions
  lines.on('line', line => {
    const value = JSON.parse(line) as Record<string, unknown>;
    const next = waiting.shift();
    if (next === undefined) frames.push(value); else next(value);
  });
  socket.on('error', () => undefined);
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  return { socket,
    send: (value: unknown) => socket.write(JSON.stringify(value) + '\n'),
    read: async () => frames.shift() ?? await new Promise<Record<string, unknown>>(resolve => waiting.push(resolve))
  };
}

// authenticate observation using a one-use challenge bound to this connection
async function authenticate(client: Awaited<ReturnType<typeof peer>>, after = 0) {
  client.send({ type: 'challenge', nonce: randomUUID(), after });
  const challenge = (await client.read()).challenge as CodexConductorChallenge;
  client.send({ type: 'authenticate', challengeId: challenge.challengeId, mac: codexConductorControllerMac(key, challenge) });
  return await client.read();
}

// observe physical socket closure rather than interpreting absent output as denial
async function closing(socket: Socket, send: () => void): Promise<void> {
  // an immediate metadata refusal may close before the client attaches this witness
  if (socket.closed) return;
  const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
  send();
  await closed;
}

// exercise the authenticated channel separately from namespace and production admission
describe('Codex Conductor authenticated control socket', () => {
  // the same birth and inherited socket cannot keep authority after an image replacement
  it('withdraws the actual opaque peer when the remote task execs with its connected fd retained', async () => {
    const seen = deferred<CodexConductorControlPeer | undefined>();
    let child: ReturnType<typeof spawn> | undefined;
    const f = await fixture(true, { async attestPeer(socket, signal) {
      // the independently launched local fixture owns this one expected process
      const pid = child?.pid;
      if (pid === undefined) return undefined;
      const raw = await readFile(`/proc/${pid}/stat`, 'utf8');
      const bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
      const proof = await attestCodexConductorControlPeer(socket, { pid, startTime: raw.slice(raw.lastIndexOf(')') + 2).split(' ')[19]!, bootId }, signal);
      seen.resolve(proof);
      return proof;
    } });
    child = spawn('/usr/bin/python3', ['-c', 'import os,socket,sys;s=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM);s.connect(sys.argv[1]);os.set_inheritable(s.fileno(),True);sys.stdin.readline();os.execv("/usr/bin/sleep",["sleep","10"])', f.listener.path], { stdio: ['pipe', 'ignore', 'ignore'] });
    try {
      const proof = await seen.promise;
      expect(proof?.current()).toBe(true);
      child.stdin?.end('exec\n');
      await vi.waitFor(() => expect(readlinkSync(`/proc/${child!.pid}/exe`)).toMatch(/\/sleep$/u));
      expect(proof?.current()).toBe(false);
      expect(readCodexConductorControlPeer(proof!)).toBeUndefined();
    } finally {
      // terminate only this exact fixture process, never another controller
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise<void>(resolve => child!.once('exit', () => resolve()));
        child.kill('SIGTERM');
        await exited;
      }
    }
  });

  // even a real peer witness remains bound to the accepted descriptor that minted it
  it('cannot reuse a kernel peer proof against another actual socket', async () => {
    const { hostPid: pid, startTime, bootId } = snapshotCodexConductorHostSelf('/proc');
    const birth = { pid, startTime, bootId };
    const seen = deferred<{ socket: Socket; proof: CodexConductorControlPeer | undefined }>();
    const f = await fixture(true, {
      async attestPeer(socket, signal) {
        const proof = await attestCodexConductorControlPeer(socket, birth, signal);
        seen.resolve({ socket, proof });
        return proof;
      },
    });
    const client = await peer(f.listener.path);
    const { socket, proof } = await seen.promise;
    expect(proof).toBeDefined();
    expect(readCodexConductorControlPeer(proof!, socket)).toEqual(birth);
    expect(readCodexConductorControlPeer(proof!, client.socket)).toBeUndefined();
    expect(readCodexConductorControlPeer({ current: () => true } as CodexConductorControlPeer, socket)).toBeUndefined();
  });

  // observe both directions of the actual pause while proof production is explicitly held
  it('reads and discloses no bytes until a deferred kernel proof arrives', async () => {
    const accepted = deferred<Socket>();
    const proof = deferred<CodexConductorPeerProof>();
    const f = await fixture(true, { attestPeer(socket) { accepted.resolve(socket); return proof.promise; } });
    expect(f.listener.observeNative('{"method":"warning","params":{"message":"private fixture"}}')).toBe(true);
    const client = await peer(f.listener.path);
    const incoming = await accepted.promise;
    client.send({ type: 'challenge', nonce: randomUUID(), after: 0 });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(incoming.isPaused()).toBe(true);
    expect(incoming.listenerCount('data')).toBe(0);
    expect(incoming.bytesRead).toBe(0);
    expect(incoming.readableLength).toBe(0);
    expect(incoming.bytesWritten).toBe(0);
    expect(client.socket.bytesRead).toBe(0);
    expect(f.write).not.toHaveBeenCalled();
    proof.resolve({ current: () => true });
    const challenge = (await client.read()).challenge as CodexConductorChallenge;
    client.send({ type: 'authenticate', challengeId: challenge.challengeId, mac: codexConductorControllerMac(key, challenge) });
    expect(await client.read()).toMatchObject({ type: 'attached', cut: 1 });
  });

  // independent denial and malformed truthy values must never earn a challenge
  it.each([undefined, true, { current: () => 1 }, { current: () => false }, { current: () => true, revoked: AbortSignal.abort() }])('refuses unproved kernel peers without sending data', async refused => {
    const f = await fixture(true, { attestPeer: async () => refused as CodexConductorPeerProof | undefined });
    const client = await peer(f.listener.path);
    await closing(client.socket, () => client.send({ type: 'challenge', nonce: randomUUID(), after: 0 }));
    expect(client.socket.bytesRead).toBe(0);
    expect(f.write).not.toHaveBeenCalled();
    expect(f.revoke).not.toHaveBeenCalled();
  });

  // a correct HMAC for a previous observation cannot disclose private replay on a stale peer
  it('refuses replay when peer proof drifts between challenge and authentication', async () => {
    let alive = true;
    const f = await fixture(true, { attestPeer: () => ({ current: () => alive }) });
    expect(f.listener.observeNative('{"method":"warning","params":{"message":"private replay"}}')).toBe(true);
    const client = await peer(f.listener.path);
    client.send({ type: 'challenge', nonce: randomUUID(), after: 0 });
    const challenge = (await client.read()).challenge as CodexConductorChallenge;
    const received = client.socket.bytesRead;
    alive = false;
    await closing(client.socket, () => client.send({ type: 'authenticate', challengeId: challenge.challengeId, mac: codexConductorControllerMac(key, challenge) }));
    expect(client.socket.bytesRead).toBe(received);
    expect(f.write).not.toHaveBeenCalled();
    expect(f.revoke).not.toHaveBeenCalled();
  });

  // metadata expiry aborts the exact verifier and a late success cannot revive that stream
  it('closes a stalled metadata peer without replaying its deferred proof', async () => {
    const accepted = deferred<AbortSignal>();
    const proof = deferred<CodexConductorPeerProof>();
    const attestPeer = vi.fn<CodexConductorControlSocketOptions['attestPeer']>()
      .mockImplementationOnce((_socket, signal) => { accepted.resolve(signal); return proof.promise; })
      .mockImplementation(() => ({ current: () => true }));
    const f = await fixture(true, { attestPeer, peerMetadataMs: 75 });
    const client = await peer(f.listener.path);
    const lifetime = await accepted.promise;
    await closing(client.socket, () => client.send({ type: 'challenge', nonce: randomUUID(), after: 0 }));
    expect(lifetime.aborted).toBe(true);
    proof.resolve({ current: () => true });
    const next = await peer(f.listener.path);
    expect(await authenticate(next)).toMatchObject({ type: 'attached', epoch: 1 });
    expect(client.socket.bytesRead).toBe(0);
    expect(f.write).not.toHaveBeenCalled();
    expect(f.revoke).not.toHaveBeenCalled();
  });

  // bounded sockets also bound outstanding trusted work after failed cancellation
  it('keeps verifier work capped when timed-out checks fail to settle', async () => {
    const skipped = deferred<undefined>();
    const attestPeer = vi.fn<CodexConductorControlSocketOptions['attestPeer']>(() => skipped.promise);
    const f = await fixture(true, { attestPeer, peerMetadataMs: 250 });
    const waiting = await Promise.all(Array.from({ length: 16 }, () => peer(f.listener.path)));
    await Promise.all(waiting.map(client => closing(client.socket, () => client.send({ type: 'challenge', nonce: randomUUID(), after: 0 }))));
    expect(attestPeer).toHaveBeenCalledTimes(16);
    const excess = await peer(f.listener.path);
    await closing(excess.socket, () => excess.send({ type: 'challenge', nonce: randomUUID(), after: 0 }));
    expect(attestPeer).toHaveBeenCalledTimes(16);
    expect(excess.socket.bytesRead).toBe(0);
    expect(f.write).not.toHaveBeenCalled();
    expect(f.revoke).not.toHaveBeenCalled();
    skipped.resolve(undefined);
  });

  // recheck after external activation admission and before granting an active writer
  it('drops proof drift during activation without acknowledging activation or writing native stdin', async () => {
    let alive = true;
    const f = await fixture(true, { attestPeer: () => ({ current: () => alive }),
      admitActivation() { alive = false; return true; } });
    const client = await peer(f.listener.path);
    await authenticate(client);
    const received = client.socket.bytesRead;
    await closing(client.socket, () => client.send({ type: 'activate', cut: 0 }));
    expect(client.socket.bytesRead).toBe(received);
    expect(f.write).not.toHaveBeenCalled();
    expect(f.revoke).toHaveBeenCalledTimes(1);
  });

  // proof revocation must precede live native replay and must not affect the next peer
  it('drops a revoked active peer without sending a live frame', async () => {
    const revoked = new AbortController();
    const attestPeer = vi.fn<CodexConductorControlSocketOptions['attestPeer']>()
      .mockImplementationOnce(() => ({ current: () => true, revoked: revoked.signal }))
      .mockImplementation(() => ({ current: () => true }));
    const f = await fixture(true, { attestPeer });
    const client = await peer(f.listener.path);
    await authenticate(client);
    client.send({ type: 'activate', cut: 0 });
    expect(await client.read()).toEqual({ type: 'active', epoch: 1 });
    const received = client.socket.bytesRead;
    await closing(client.socket, () => {
      revoked.abort();
      expect(f.listener.observeNative('{"method":"warning","params":{"message":"not for retired peer"}}')).toBe(true);
    });
    expect(client.socket.bytesRead).toBe(received);
    expect(f.write).not.toHaveBeenCalled();
    expect(f.revoke).toHaveBeenCalledTimes(1);
    const next = await peer(f.listener.path);
    expect(await authenticate(next)).toMatchObject({ type: 'attached', epoch: 2, cut: 1 });
  });

  // a rejected asynchronous peer verifier cannot revoke a different connected owner
  it('isolates foreign verifier failure while the verified controller can still write', async () => {
    const attestPeer = vi.fn<CodexConductorControlSocketOptions['attestPeer']>()
      .mockImplementationOnce(() => ({ current: () => true }))
      .mockRejectedValueOnce(new Error('foreign verifier failure'));
    const f = await fixture(true, { attestPeer });
    const owner = await peer(f.listener.path);
    await authenticate(owner);
    const foreign = await peer(f.listener.path);
    await closing(foreign.socket, () => foreign.send({ type: 'challenge', nonce: randomUUID(), after: 0 }));
    expect(foreign.socket.bytesRead).toBe(0);
    expect(f.revoke).not.toHaveBeenCalled();
    owner.send({ type: 'activate', cut: 0 });
    expect(await owner.read()).toEqual({ type: 'active', epoch: 1 });
    const line = JSON.stringify({ id: codexConductorRequestId({ epoch: 1 }, 1), method: 'initialize',
      params: { clientInfo: { name: 'fixture', version: '1' }, capabilities: { experimentalApi: true } } });
    owner.send({ type: 'rpc', line });
    await vi.waitFor(() => expect(f.write).toHaveBeenCalledWith(line, expect.objectContaining({ epoch: 1 }), expect.any(Function)));
    expect(f.write.mock.calls[0]?.[2]()).toBe(true);
    expect(f.revoke).not.toHaveBeenCalled();
  });

  // socket access alone cannot expose retained native output
  it('requires proof before replay and never gives an unauthenticated peer native stdin', async () => {
    const f = await fixture();
    expect(f.listener.observeNative('{"method":"warning","params":{"message":"private fixture"}}')).toBe(true);
    const client = await peer(f.listener.path);
    await closing(client.socket, () => client.send({ type: 'rpc', line: '{"id":1,"method":"initialize"}' }));
    expect(f.write).not.toHaveBeenCalled();
    expect(f.revoke).not.toHaveBeenCalled();
    const valid = await peer(f.listener.path);
    const attached = await authenticate(valid);
    expect(attached).toMatchObject({ type: 'attached', epoch: 1, cut: 1 });
    expect(attached.replay).toEqual([{ sequence: 1, line: '{"method":"warning","params":{"message":"private fixture"}}' }]);
    expect((await stat(f.listener.path)).mode & 0o777).toBe(0o600);
  });

  // acknowledged replay and the independently injected admission gate precede any mutations
  it('activates the exact fully read cut and forwards only reviewed rpc frames', async () => {
    const f = await fixture();
    const client = await peer(f.listener.path);
    expect(await authenticate(client)).toMatchObject({ cut: 0 });
    client.send({ type: 'activate', cut: 0 });
    expect(await client.read()).toEqual({ type: 'active', epoch: 1 });
    const id = codexConductorRequestId({ epoch: 1 }, 1);
    const line = JSON.stringify({ id, method: 'initialize', params: { clientInfo: { name: 'fixture', version: '1' }, capabilities: { experimentalApi: true } } });
    client.send({ type: 'rpc', line });
    // an owned child response both verifies dispatch and delivers a consecutive live frame
    await vi.waitFor(() => expect(f.write).toHaveBeenCalledWith(line, expect.objectContaining({ epoch: 1 }), expect.any(Function)));
    const response = JSON.stringify({ id, result: { version: 'fixture' } });
    expect(f.listener.observeNative(response)).toBe(true);
    expect(await client.read()).toEqual({ type: 'frame', sequence: 1, line: response });
    client.send({ type: 'ack', sequence: 1 });
    await closing(client.socket, () => client.send({ type: 'rpc', line: '{"id":"rac-conductor-1-2","method":"command/exec","params":{"command":["echo","forbidden"]}}' }));
    expect(f.write).toHaveBeenCalledTimes(1);
    expect(f.revoke).toHaveBeenCalledTimes(1);
  });

  // the mac authenticates a controller but cannot replace external journal reconciliation
  it('refuses activation when durable admission is not proved', async () => {
    const f = await fixture(false);
    const client = await peer(f.listener.path);
    await authenticate(client);
    await closing(client.socket, () => client.send({ type: 'activate', cut: 0 }));
    expect(f.write).not.toHaveBeenCalled();
    expect(f.revoke).toHaveBeenCalledTimes(1);
  });

  // a failed proof is consumed and cannot displace the current authenticated observer
  it('does not allow an unauthenticated peer to steal a live controller', async () => {
    const f = await fixture();
    const owner = await peer(f.listener.path);
    await authenticate(owner);
    const foreign = await peer(f.listener.path);
    await closing(foreign.socket, () => foreign.send({ type: 'challenge', nonce: randomUUID(), after: 0 }));
    expect(f.revoke).not.toHaveBeenCalled();
    await closing(owner.socket, () => owner.send({ type: 'release' }));
    expect(f.revoke).toHaveBeenCalledTimes(1);
    const next = await peer(f.listener.path);
    expect(await authenticate(next)).toMatchObject({ epoch: 2 });
  });

  // split byte frames and repeated content must not change the protocol framing
  it('handles multiple identical complete frames and a fragmented unicode envelope', async () => {
    const f = await fixture();
    const client = await peer(f.listener.path);
    await authenticate(client);
    const ack = JSON.stringify({ type: 'ack', sequence: 0 });
    client.socket.write(`${ack}\n${ack}\n`);
    const activation = Buffer.from('{"type":"activate","cut":0}\n');
    client.socket.write(activation.subarray(0, 9)); client.socket.write(activation.subarray(9));
    expect(await client.read()).toEqual({ type: 'active', epoch: 1 });
    const bad = Buffer.from('{"type":"é"}\n');
    const split = bad.indexOf(0xc3) + 1;
    await closing(client.socket, () => { client.socket.write(bad.subarray(0, split)); client.socket.write(bad.subarray(split)); });
    expect(f.revoke).toHaveBeenCalledTimes(1);
  });

  // malformed data is never passed through as raw native protocol
  it.each(['{}\n', '{"type":"challenge"}\n', '\xff\n', 'x'.repeat(4 * 1024 * 1024 + 1)])('closes invalid or oversized control input', async input => {
    const f = await fixture();
    const client = await peer(f.listener.path);
    await closing(client.socket, () => client.socket.write(Buffer.from(input, 'binary')));
    expect(f.write).not.toHaveBeenCalled();
  });

  // existing endpoints and aliases are not candidates for cleanup or takeover
  it('preserves a pre-existing endpoint and refuses a borrowed nonprivate directory', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-codex-existing-'));
    directories.push(directory);
    const file = join(directory, 'controller.sock');
    await writeFile(file, 'unrelated', { mode: 0o600 });
    const control = new CodexConductorHolderControl({ holderId: 'holder', generation: randomUUID(), key, selection, toolCatalog: [] });
    await expect(listenCodexConductorControl({ directory, control, attestPeer: () => ({ current: () => true }), writeNative: () => undefined,
      admitObservation: () => true, admitActivation: () => true, confirmQuestion: () => false, revoke: () => undefined })).rejects.toThrow();
    expect(await readFile(file, 'utf8')).toBe('unrelated');
  });

  // missing kernel attestation is a startup refusal, never a legacy authentication mode
  it('refuses to bind when the independent verifier is missing', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rac-codex-no-proof-'));
    directories.push(directory);
    const control = new CodexConductorHolderControl({ holderId: 'holder', generation: randomUUID(), key, selection, toolCatalog: [] });
    await expect(listenCodexConductorControl({ directory, control, attestPeer: undefined as never, writeNative: () => undefined,
      admitObservation: () => true, admitActivation: () => true, confirmQuestion: () => false, revoke: () => undefined })).rejects.toThrow('peer verifier unavailable');
    await expect(stat(join(directory, 'controller.sock'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // closing the adopted descriptor must not let libuv delete a foreign replacement
  it('preserves a replacement at the old pathname and physically closes the exact listener', async () => {
    const f = await fixture();
    const owner = await peer(f.listener.path);
    await authenticate(owner);
    const moved = join(f.directory, 'original.sock');
    await rename(f.listener.path, moved);
    await writeFile(f.listener.path, 'foreign marker', { mode: 0o640 });
    await chmod(f.listener.path, 0o640);
    await f.listener.close();
    expect(await readFile(f.listener.path, 'utf8')).toBe('foreign marker');
    expect((await stat(f.listener.path)).mode & 0o777).toBe(0o640);
    expect((await stat(moved)).isSocket()).toBe(true);
    // the preserved inode is no longer listening after the receiver closes
    const rejected = await new Promise<unknown>(resolve => {
      const socket = connect(moved);
      socket.once('error', resolve);
      socket.once('connect', () => { socket.destroy(); resolve('unexpected live descriptor'); });
    });
    expect(rejected).toMatchObject({ code: 'ECONNREFUSED' });
  });
});
