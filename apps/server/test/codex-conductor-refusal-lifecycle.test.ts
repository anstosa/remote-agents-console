import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, readlinkSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, rm } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openCodexConductorAdmissionHost, openCodexConductorAdmissionRac, type CodexConductorAdmissionScope } from '../src/transports/codex-conductor-admission-head.js';
import { connectCodexConductorChannel, type CodexConductorChannel, type CodexConductorChannelFrame } from '../src/transports/codex-conductor-channel.js';
import { attestCodexConductorControlPeer, listenCodexConductorControl, type CodexConductorControlSocket } from '../src/transports/codex-conductor-control-socket.js';
import { CodexConductorHolderControl } from '../src/transports/codex-conductor-holder-control.js';
import { snapshotCodexConductorHostSelf } from '../src/transports/codex-conductor-host-self.js';
import { captureCodexConductorPeer, snapshotCodexConductorSocket } from '../src/transports/codex-conductor-peer.js';
import type { ActiveCodexConductorHolderRecord } from '../src/transports/codex-conductor-holder.js';

const cleanup: Array<() => Promise<void>> = [];
const key = Buffer.alloc(32, 71);
const threadId = 'negative-thread';
const turnId = 'negative-turn';
const params = { cwd: '/fixture', contextRefreshSource: 'rac.console', permissions: 'rac-conductor', approvalPolicy: 'never' };
const initial = { clientInfo: { name: 'negative-fixture', version: '1' }, capabilities: { experimentalApi: true } };

// retire only the handles, child and private temporary paths allocated by each test
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

// hash synthetic wire bytes without retaining any real provider or account data
function sha(value: string): string { return createHash('sha256').update(value).digest('hex'); }

// combine the actual head lock, control socket and reciprocal kernel peers around synthetic native stdio
async function fixture(withdrawAfterError: false | 'client' | 'host' | 'reentrant-host' = false) {
  const root = await mkdtemp('/tmp/rac-refusal-lifecycle-');
  cleanup.push(async () => { await rm(root, { recursive: true, force: true }); });
  const state = join(root, 'head');
  const sockets = join(root, 'socket');
  await mkdir(state, { mode: 0o700 });
  await mkdir(sockets, { mode: 0o700 });
  const self = snapshotCodexConductorHostSelf('/proc');
  const who = { pid: self.hostPid, startTime: self.startTime, bootId: self.bootId };
  const native: ChildProcess = spawn('/usr/bin/sleep', ['60'], { stdio: 'ignore' });
  await once(native, 'spawn');
  cleanup.push(async () => {
    // this exact child object is the only permitted process cleanup target
    if (native.exitCode === null && native.signalCode === null) {
      const gone = once(native, 'exit');
      native.kill('SIGKILL');
      await gone;
    }
  });
  const raw = readFileSync(`/proc/${native.pid}/stat`, 'utf8');
  const born = { pid: native.pid!, startTime: raw.slice(raw.lastIndexOf(')') + 2).split(' ')[19]!, bootId: who.bootId };
  const directory = await lstat(state, { bigint: true });
  const scope: CodexConductorAdmissionScope = { instanceId: 'fixture', ownerAgentId: 'owner', placeId: 'project:/fixture', projectId: 'project',
    holderId: 'holder', generation: 'generation', descriptorSha256: '1'.repeat(64), evidenceSha256: '2'.repeat(64), policySha256: '3'.repeat(64),
    accountDigest: '4'.repeat(64), catalogSha256: '5'.repeat(64), selectionSha256: '6'.repeat(64), selection: { method: 'thread/start' } };
  const options = { directory: { path: state, device: String(directory.dev), inode: String(directory.ino), uid: Number(directory.uid) },
    scope, rac: who, hostProc: '/proc', key };
  const rac = openCodexConductorAdmissionRac({ ...options, current: () => true, selection: () => '7'.repeat(64), dispatch: () => '8'.repeat(64) });
  const control = new CodexConductorHolderControl({ holderId: scope.holderId, generation: scope.generation, key,
    selection: { method: 'thread/start', params }, toolCatalog: [] });
  const host = openCodexConductorAdmissionHost(options, control.nativeSettlementSource(), {
    current: () => true, reconciled: () => true,
  });
  cleanup.push(async () => { host.close(); rac.close(); control.close(); });
  const initialized = rac.initialize();
  expect(initialized.ok).toBe(true);
  const inspect = () => {
    const found = rac.inspect();
    // no synthetic revision is substituted for an unavailable signed head
    if (!found.ok) throw new Error('Synthetic refusal head unavailable');
    return found.head;
  };
  let holder: ActiveCodexConductorHolderRecord;
  let clientRevocations = 0;
  let peerAvailable = true;
  let accepted: Socket | undefined;
  const revokeHost = new AbortController();
  const terminal = vi.fn(() => undefined);
  const writes: Array<Record<string, unknown>> = [];
  const errorWrites: Array<{ held: boolean; clientRevocations: number }> = [];
  const listener: CodexConductorControlSocket = await listenCodexConductorControl({ directory: sockets, control,
    // a real accepted descriptor must map back to this exact test process and socket
    async attestPeer(socket, signal) {
      accepted = socket;
      return attestCodexConductorControlPeer(socket, who, AbortSignal.any([signal, revokeHost.signal]));
    },
    controllerAdmission: {
      observe: (peer, proof) => host.observeController(holder, peer, proof),
      activate: (peer, proof) => host.activateController(holder, peer, proof),
      confirmEffects: (peer, proof) => host.confirmEffects(holder, peer, proof),
      detach: (peer, proof) => host.detachController(holder, peer, proof),
    },
    admitObservation: lease => lease !== undefined && host.controllerCurrent(holder, lease),
    admitActivation: () => false,
    settleNative: proof => host.settleNative(holder, proof),
    confirmQuestion: () => false, revoke: () => { throw new Error('legacy revoke fallback'); }, terminalRefusal: terminal,
    writeNative(line, lease, peerCurrent, observerRead) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      const admitted = host.withNativeWrite({ holder, lease, lineSha256: sha(line),
        ...(typeof parsed.method === 'string' ? { method: parsed.method } : {}),
        ...(typeof parsed.id === 'string' || typeof parsed.id === 'number' ? { id: parsed.id } : {}) }, 0, () => {
        expect(peerCurrent()).toBe(true);
        // read evidence only here; recursive admission reads would deliberately poison the held lock
        if (Object.hasOwn(parsed, 'error')) {
          const persisted = JSON.parse(readFileSync(join(state, 'admission-head.json'), 'utf8')) as { state: { phase: string } };
          errorWrites.push({ held: persisted.state.phase === 'held', clientRevocations });
          // a lost independent client proof after enqueue cannot become a positive terminal receipt
          if (withdrawAfterError === 'client') peerAvailable = false;
        }
        writes.push(parsed);
        return undefined;
      }, observerRead);
      // an unadmitted write cannot reach the synthetic native pipe
      if (!admitted) throw new Error('Synthetic native write held');
      // lose the host proof only after the owning transaction has admitted its exact native error
      if (withdrawAfterError === 'host' && Object.hasOwn(parsed, 'error')) accepted!.destroy();
      // synchronous revoke removes the peer before the native refusal can return to the receiver
      if (withdrawAfterError === 'reentrant-host' && Object.hasOwn(parsed, 'error')) revokeHost.abort();
      return undefined;
    }
  });
  cleanup.push(async () => { await listener.close(); });
  const endpoint = await lstat(listener.path, { bigint: true });
  holder = { phase: 'active', holderId: scope.holderId, generation: scope.generation, owner: who,
    selectionSha256: scope.selectionSha256, catalogSha256: scope.catalogSha256,
    socket: { dev: String(endpoint.dev), ino: String(endpoint.ino) }, active: { birth: born, mountsSha256: '9'.repeat(64) } } as ActiveCodexConductorHolderRecord;
  const frames: CodexConductorChannelFrame[] = [];
  const channel: CodexConductorChannel = await connectCodexConductorChannel({ path: listener.path, holderId: scope.holderId, generation: scope.generation,
    key, after: 0, metadataMs: 1500, observe: frame => { frames.push(frame); return undefined; },
    // the terminal acknowledgement needs the real host fd to stay fully open until this controller reads it
    async attestPeer(peer) {
      const snapshot = snapshotCodexConductorSocket(peer.socket);
      const actual = await captureCodexConductorPeer({ clientSocketInode: snapshot.clientSocketInode, expectedHolderBirth: who, expectedNetNamespace: self.namespaces.net });
      return { current: () => peerAvailable && !peer.signal.aborted && snapshot.stillCurrent()
        && readlinkSync(`/proc/self/fd/${actual.holderFd}`) === `socket:[${actual.peerSocketInode}]` };
    },
    revoke() {
      clientRevocations++;
      const current = inspect();
      // a terminal host hold wins before this later client revocation
      if (current.phase !== 'held') rac.revoke(current.revision, { epoch: 1, cut: 0 });
      return undefined;
    }
  });
  cleanup.push(async () => { channel.close(); });
  expect(await channel.activate(() => true)).toBe(true);
  const first = channel.request('initialize', initial);
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  expect(listener.observeNative(JSON.stringify({ id: writes[0]!.id, result: { codexHome: '/role/home' } }))).toBe(true);
  await first;
  channel.initialized();
  const selected = channel.request('thread/start', params);
  await vi.waitFor(() => expect(writes).toHaveLength(3));
  expect(listener.observeNative(JSON.stringify({ id: writes[2]!.id, result: { thread: { id: threadId } } }))).toBe(true);
  await selected;
  expect(rac.releaseEffects(inspect().revision, threadId).ok).toBe(true);
  expect(await channel.confirmEffects(threadId)).toBe(true);
  const turnParams = { threadId, input: [{ type: 'text', text: 'synthetic fixture' }] };
  const exact = { id: 'rac-conductor-1-3', method: 'turn/start', params: turnParams };
  expect(rac.recordDispatchUnknown(inspect().revision, { method: exact.method, id: exact.id, lineSha256: sha(JSON.stringify(exact)) }).ok).toBe(true);
  const started = channel.request('turn/start', turnParams);
  await vi.waitFor(() => expect(writes).toHaveLength(4));
  expect(listener.observeNative(JSON.stringify({ id: exact.id, result: { turn: { id: turnId, status: 'inProgress' } } }))).toBe(true);
  await started;
  expect(listener.observeNative(JSON.stringify({ id: 17, method: 'thread/contextRefresh/request', params: { threadId, turnId, sourceId: 'rac.console', windowId: 'negative-window' } }))).toBe(true);
  await vi.waitFor(() => expect(frames.at(-1)?.callback).toBeDefined());
  return { channel, rac, inspect, writes, errorWrites, terminal, callback: frames.at(-1)!.callback! };
}

describe('terminal native refresh refusal lifecycle', () => {
  // the real head hold removes ordinary disclosure before the content-free receipt, without an early client revoke
  it('acknowledges one held native error over an independently proved still-open peer before revoking', async () => {
    const f = await fixture();
    expect(await f.channel.refuseRefresh(f.callback)).toBe(true);
    expect(f.errorWrites).toEqual([{ held: true, clientRevocations: 0 }]);
    expect(f.inspect().phase).toBe('held');
    await vi.waitFor(() => expect(f.terminal).toHaveBeenCalledTimes(1));
    await expect(f.channel.request('turn/start', {})).rejects.toThrow();
    expect(await f.channel.refuseRefresh(f.callback)).toBe(false);
    expect(f.writes).toHaveLength(5);
  });

  // receipt loss after the physical error is an unknown outcome, never permission to send it again
  it('keeps the durable hold without retry after peer proof is lost following native enqueue', async () => {
    const f = await fixture('client');
    expect(await f.channel.refuseRefresh(f.callback)).toBe(false);
    expect(f.errorWrites).toEqual([{ held: true, clientRevocations: 0 }]);
    expect(f.inspect().phase).toBe('held');
    expect(await f.channel.refuseRefresh(f.callback)).toBe(false);
    expect(f.writes).toHaveLength(5);
    await vi.waitFor(() => expect(f.terminal).toHaveBeenCalledTimes(1));
  });

  // post-enqueue host proof loss must still retire the physical holder without acknowledging or retrying
  it.each(['host', 'reentrant-host'] as const)('completes terminal holder bookkeeping when %s proof is lost after native enqueue', async loss => {
    const f = await fixture(loss);
    expect(await f.channel.refuseRefresh(f.callback)).toBe(false);
    expect(f.errorWrites).toEqual([{ held: true, clientRevocations: 0 }]);
    expect(f.inspect().phase).toBe('held');
    await vi.waitFor(() => expect(f.terminal).toHaveBeenCalledTimes(1));
    expect(await f.channel.refuseRefresh(f.callback)).toBe(false);
    expect(f.writes).toHaveLength(5);
  });

  // an independently withdrawn head wins before the negative enqueue and never causes a retry
  it('preserves an earlier withdrawal without writing or retrying the queued refusal', async () => {
    const f = await fixture();
    const pending = f.channel.refuseRefresh(f.callback);
    expect(f.rac.revoke(f.inspect().revision, { epoch: 1, cut: 0 }).ok).toBe(true);
    expect(await pending).toBe(false);
    expect(f.inspect().phase).toBe('held');
    expect(f.errorWrites).toEqual([]);
    expect(f.writes).toHaveLength(4);
    expect(await f.channel.refuseRefresh(f.callback)).toBe(false);
  });
});
