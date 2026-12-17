import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { readFileSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { openCodexConductorAdmissionHost, openCodexConductorAdmissionRac, type CodexConductorAdmissionRac,
  type CodexConductorAdmissionScope, type CodexConductorAdmissionSnapshot } from '../src/transports/codex-conductor-admission-head.js';
import { connectCodexConductorChannel, type CodexConductorChannel, type CodexConductorChannelCallback } from '../src/transports/codex-conductor-channel.js';
import { attestCodexConductorControlPeer, listenCodexConductorControl, type CodexConductorControlSocketOptions } from '../src/transports/codex-conductor-control-socket.js';
import { CodexConductorHolderControl, codexConductorRequestId, type CodexConductorLease,
  type CodexConductorSidecarMainHold } from '../src/transports/codex-conductor-holder-control.js';
import { snapshotCodexConductorHostSelf } from '../src/transports/codex-conductor-host-self.js';
import type { ActiveCodexConductorHolderRecord } from '../src/transports/codex-conductor-holder.js';
import { codexConductorSidecarFrame, codexConductorSidecarResult, codexConductorSidecarMutation, codexConductorSidecarSettlementState, createCodexConductorSidecarActor,
  type CodexConductorSidecarDispatch } from '../src/transports/codex-conductor-sidecar-control.js';

const cleanup: Array<() => void | Promise<void>> = [];
const key = randomBytes(32);
const threadId = 'fixture-thread';
const sha = '9'.repeat(64);
const decision = '2'.repeat(64);
const allowed = { cwd: '/fixture', permissions: 'rac-conductor', approvalPolicy: 'never', contextRefreshSource: 'rac.console' };
const scope: CodexConductorAdmissionScope = { instanceId: 'fixture-installation', ownerAgentId: 'fixture-owner', placeId: 'fixture:/demo',
  projectId: 'fixture-project', holderId: 'fixture-holder', generation: 'fixture-generation', descriptorSha256: sha, evidenceSha256: sha,
  policySha256: sha, accountDigest: sha, catalogSha256: sha, selectionSha256: sha, selection: { method: 'thread/start' } };

// remove only exact fixture resources
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); });

// assert actual signed-head evidence after the socket or writer call
function headOf(value: ReturnType<CodexConductorAdmissionRac['inspect']>): CodexConductorAdmissionSnapshot {
  if (!value.ok) throw new Error(`fixture Head unavailable: ${value.reason}`);
  return value.head;
}

// exercise an actual attested UDS and immutable Head; only the native stdout and actor are synthetic
async function fixture(dispatchAllowed = true) {
  const root = await mkdtemp('/tmp/rac-sidecar-');
  cleanup.push(async () => { await rm(root, { recursive: true, force: true }); });
  const path = join(root, 'admission');
  await mkdir(path, { mode: 0o700 });
  const native = spawn('/usr/bin/sleep', ['45'], { stdio: 'ignore' });
  const exited = once(native, 'exit');
  cleanup.push(async () => {
    if (native.exitCode === null && native.signalCode === null) native.kill();
    await exited;
  });
  await once(native, 'spawn');
  const { hostPid, startTime, bootId } = snapshotCodexConductorHostSelf('/proc');
  const procStat = readFileSync(`/proc/${native.pid!}/stat`, 'utf8');
  const child = { pid: native.pid!, bootId, startTime: procStat.slice(procStat.lastIndexOf(')') + 2).split(' ')[19]! };
  const birth = { pid: hostPid, startTime, bootId };
  const entry = await lstat(path, { bigint: true });
  const headOptions = { directory: { path, device: String(entry.dev), inode: String(entry.ino), uid: Number(entry.uid) },
    scope, rac: birth, hostProc: '/proc', key };
  const control = new CodexConductorHolderControl({ holderId: scope.holderId, generation: scope.generation, key,
    selection: { method: 'thread/start', params: allowed }, toolCatalog: [] });
  const actor = createCodexConductorSidecarActor();
  const writer = openCodexConductorAdmissionRac({ ...headOptions, current: () => true, selection: () => sha, dispatch: () => decision,
    ...(dispatchAllowed ? { dispatchSidecar: () => decision } : {}) });
  const host = openCodexConductorAdmissionHost(headOptions, control.nativeSettlementSource(), { current: () => true, reconciled: () => true }, actor.source);
  cleanup.push(() => { writer.close(); host.close(); control.close(); });
  headOf(writer.initialize());
  let sidecar: CodexConductorControlSocketOptions['sidecar'];
  const writes: Array<{ method: string; id?: number | string }> = [];
  const callbacks = new Map<number | string, CodexConductorChannelCallback>();
  let exactLease: CodexConductorLease | undefined;
  const socket = await listenCodexConductorControl({ directory: root, control, attestPeer: (socket, signal) => attestCodexConductorControlPeer(socket, birth, signal),
    controllerAdmission: {
      observe: (peer, proof) => host.observeController(holder(), peer, proof),
      activate: (peer, proof) => host.activateController(holder(), peer, proof),
      confirmEffects: (peer, proof) => host.confirmEffects(holder(), peer, proof),
      detach: (peer, proof) => host.detachController(holder(), peer, proof),
    },
    admitObservation: lease => lease !== undefined && host.controllerCurrent(holder(), lease),
    admitActivation: () => false,
    confirmQuestion: () => false,
    settleNative: proof => host.settleNative(holder(), proof),
    revoke: () => undefined,
    // route normal native bytes through their entirely separate admission schema
    writeNative(line, lease, peerCurrent, observerRead) {
      exactLease = lease;
      const value = JSON.parse(line);
      const before = headOf(writer.inspect());
      expect(host.withNativeWrite({ holder: holder(), lease, method: value.method, id: value.id,
        lineSha256: createHash('sha256').update(line).digest('hex') }, before.lease?.cut, () => {
        if (!peerCurrent()) throw new Error('fixture peer lost');
        writes.push(value);
        const result = value.method === 'initialize' ? {} : value.method === 'thread/turns/list' ? { data: [], nextCursor: null }
          : value.method === 'thread/contextRefresh/readback' ? { status: 'available', snapshot: { thread: { id: threadId } } }
          : { thread: { id: threadId } };
        // a methodless callback reply has no synthetic native rpc acknowledgement
        if (typeof value.id === 'string' && typeof value.method === 'string' && value.method !== 'thread/compact/start') {
          queueMicrotask(() => expect(socket.observeNative(JSON.stringify({ id: value.id, result }))).toBe(true));
        }
        return undefined;
      }, observerRead)).toBe(true);
      return undefined;
    },
    sidecar(request) { return sidecar?.(request); },
  });
  cleanup.push(async () => { await socket.close(); });

  // the holder is a fixture, but the native birth, peer and owned endpoint come from the actual kernel
  function holder() {
    return { phase: 'active', holderId: scope.holderId, generation: scope.generation, selectionSha256: sha, catalogSha256: sha,
      owner: birth, active: { birth: child, mountsSha256: sha }, socket: socket.endpoint } as ActiveCodexConductorHolderRecord;
  }

  // attach through the actual challenge and opaque connected peer route
  async function attach(after = 0): Promise<CodexConductorChannel> {
    const pipe = await connectCodexConductorChannel({ path: socket.path, key, holderId: scope.holderId, generation: scope.generation,
      after, attestPeer: peer => attestCodexConductorControlPeer(peer.socket, birth, peer.signal),
      observe(frame) { if (frame.callback !== undefined) callbacks.set(frame.callback.request.id, frame.callback); return undefined; }, revoke: () => undefined });
    cleanup.push(pipe.close);
    return pipe;
  }

  // initialize one synthetic native selection under the normal signed authority
  async function ready() {
    const pipe = await attach();
    expect(await pipe.activate(() => true)).toBe(true);
    await pipe.request('initialize', { clientInfo: { name: 'fixture', version: '1' }, capabilities: { experimentalApi: true } });
    pipe.initialized();
    await pipe.request('thread/start', allowed);
    headOf(writer.releaseEffects(headOf(writer.inspect()).revision, threadId));
    expect(await pipe.confirmEffects(threadId)).toBe(true);
    return pipe;
  }

  return { root, actor, writer, host, holder, control, attach, ready, writes, callbacks, lease: () => exactLease!,
    nativeFrame: (value: unknown) => socket.observeNative(JSON.stringify(value)), route: (router: NonNullable<typeof sidecar>) => { sidecar = router; } };
}

// untrusted frames have neither argv-like extensions nor an unbounded read shape
it('accepts only bounded fixed sidecar metadata and nonterminal acceptance receipts', () => {
  const base = { op: 'watch.read', operationId: randomUUID(), requestSha256: sha, sequence: 1, read: { from: 2, limit: 2 } };
  const frame = codexConductorSidecarFrame(base)!;
  expect(frame).toEqual(base);
  expect(codexConductorSidecarFrame({ ...base, command: 'ignored' })).toBeUndefined();
  expect(codexConductorSidecarFrame({ ...base, read: { from: 0, limit: 65 } })).toBeUndefined();
  expect(codexConductorSidecarFrame({ ...base, operationId: '/not/a/slot' })).toBeUndefined();
  const good = { kind: 'page', origin: { holderGeneration: 'a', stdoutOrigin: 'b' }, from: 2, first: 3, next: 4, end: 4,
    terminal: false, gap: true, lines: [{ index: 3, line: 'hello' }] };
  expect(codexConductorSidecarResult(frame, good)).toEqual(good);
  expect(codexConductorSidecarResult(frame, { ...good, lines: [{ index: 4, line: 'wrong-frame' }] })).toBeUndefined();
  const sync = codexConductorSidecarFrame({ ...base, op: 'watch.start', read: undefined });
  expect(sync).toBeUndefined();
  const effect = codexConductorSidecarFrame({ op: 'watch.start', operationId: base.operationId, requestSha256: sha, sequence: 2 })!;
  expect(codexConductorSidecarResult(effect, { kind: 'exited', exitStatus: 0 })).toBeUndefined();
  expect(codexConductorSidecarResult(effect, { kind: 'accepted' })).toEqual({ kind: 'accepted' });
  // refusal is exact and only names a watch grant that never reached an actor
  const refused = { kind: 'refused', receiptSha256: sha };
  expect(codexConductorSidecarResult(effect, refused)).toEqual(refused);
  expect(codexConductorSidecarResult({ ...effect, op: 'watch.stage' }, refused)).toEqual(refused);
  expect(codexConductorSidecarResult(effect, { kind: 'refused' })).toBeUndefined();
  expect(codexConductorSidecarResult(effect, { ...refused, origin: good.origin })).toBeUndefined();
  expect(codexConductorSidecarResult(frame, refused)).toBeUndefined();
  expect(codexConductorSidecarResult({ ...effect, op: 'watch.status' }, refused)).toBeUndefined();
  expect(codexConductorSidecarResult({ ...effect, op: 'watch.retire' }, refused)).toBeUndefined();
  expect(codexConductorSidecarResult({ ...effect, op: 'compact-helper.begin' }, refused)).toBeUndefined();
});

// dispatch across private metadata preparation only after exact parent grant and actual synchronous actor enqueue
it('requires a fresh sidecar policy, spends only the exact active actor grant, and never sends a native rpc', async () => {
  const f = await fixture();
  const pipe = await f.ready();
  let count = 0;
  let recorded: string | undefined;
  f.route(async request => {
    await Promise.resolve();
    expect(request.current()).toBe(true);
    if (!codexConductorSidecarMutation(request.frame)) {
      expect(f.host.admitSidecarRead(f.holder(), request.peer, request.proof, request.frame)).toBe(true);
      return { kind: 'ready' };
    }
    let proof: ReturnType<typeof f.actor.complete>;
    const foreign = createCodexConductorSidecarActor();
    let forged: ReturnType<typeof foreign.complete>;
    let watchTicket: CodexConductorSidecarDispatch | undefined;
    const spent = f.host.withSidecarWrite(f.holder(), request.peer, request.proof, request.frame, ticket => {
      watchTicket = ticket;
      count++;
      proof = f.actor.complete(ticket);
      forged = foreign.complete(ticket);
      return undefined;
    });
    expect(spent).toBe(true);
    // a real spent watch ticket still has no helper stdio authority
    expect(f.host.withHelperWrite(f.holder(), watchTicket!, 'inference', sha, () => true, () => { count++; return undefined; })).toBe(false);
    recorded = await readFile(join(f.root, 'admission', 'admission-head.json'), 'utf8');
    expect(f.host.settleSidecar(f.holder(), forged!)).toBe(false);
    expect(headOf(f.writer.inspect()).sidecarGrants).toMatchObject([{ status: 'spent' }]);
    expect(f.host.settleSidecar(f.holder(), proof!)).toBe(true);
    expect(f.host.settleSidecar(f.holder(), proof!)).toBe(false);
    return { kind: 'accepted' };
  });
  const operationId = randomUUID();
  expect(await pipe.readSidecar('watch.status', operationId, sha)).toEqual({ kind: 'ready' });
  const reservation = pipe.reserveSidecar('watch.start', operationId, '7'.repeat(64))!;
  expect(await pipe.sendSidecar({ ...reservation }).catch(() => undefined)).toBeUndefined();
  expect(reservation.frame.sequence).toBe(2);
  headOf(f.writer.recordSidecarDispatchUnknown(headOf(f.writer.inspect()).revision, reservation.frame));
  const ordinary = f.writes.length;
  expect(await pipe.sendSidecar(reservation)).toEqual({ kind: 'accepted' });
  expect(f.writes).toHaveLength(ordinary);
  expect(count).toBe(1);
  expect(recorded).not.toContain('7'.repeat(64));
  expect(headOf(f.writer.inspect())).toMatchObject({ sidecarRequestHigh: 2, sidecarGrants: [] });
  expect(await pipe.sendSidecar(reservation).catch(() => undefined)).toBeUndefined();
  expect(f.writer.recordSidecarDispatchUnknown(headOf(f.writer.inspect()).revision, reservation.frame).ok).toBe(false);
});

// neither an ungranted mutation nor a plain actor assertion can enqueue
it('refuses a sidecar write without its separate parent policy or an exact matching grant', async () => {
  const f = await fixture(false);
  const pipe = await f.ready();
  let enqueues = 0;
  f.route(request => {
    if (!codexConductorSidecarMutation(request.frame)) return undefined;
    expect(f.host.withSidecarWrite(f.holder(), request.peer, request.proof, request.frame, () => { enqueues++; return undefined; })).toBe(false);
    return { kind: 'unknown' };
  });
  const reservation = pipe.reserveSidecar('watch.start', randomUUID(), sha)!;
  expect(f.writer.recordSidecarDispatchUnknown(headOf(f.writer.inspect()).revision, reservation.frame).ok).toBe(false);
  expect(await pipe.sendSidecar(reservation)).toEqual({ kind: 'unknown' });
  expect(enqueues).toBe(0);
  expect(headOf(f.writer.inspect()).sidecarGrants).toEqual([]);
});

// detach cannot replay an unknown dispatch, but a real original actor may still finish it
it('keeps spent unknown sidecars across disconnect and permits same owner only after real actor settlement', async () => {
  const f = await fixture();
  const pipe = await f.ready();
  let ticket: CodexConductorSidecarDispatch | undefined;
  f.route(request => {
    if (!codexConductorSidecarMutation(request.frame)) return undefined;
    expect(f.host.withSidecarWrite(f.holder(), request.peer, request.proof, request.frame, dispatch => { ticket = dispatch; return undefined; })).toBe(true);
    return { kind: 'unknown' };
  });
  const reservation = pipe.reserveSidecar('watch.stage', randomUUID(), sha)!;
  headOf(f.writer.recordSidecarDispatchUnknown(headOf(f.writer.inspect()).revision, reservation.frame));
  expect(await pipe.sendSidecar(reservation)).toEqual({ kind: 'unknown' });
  const after = pipe.snapshot().cut;
  pipe.close();
  await expect(f.attach(after)).rejects.toThrow();
  expect(headOf(f.writer.inspect()).sidecarGrants).toMatchObject([{ status: 'spent' }]);
  expect(f.host.settleSidecar(f.holder(), f.actor.complete(Object.freeze({}) as CodexConductorSidecarDispatch)!)).toBe(false);
  expect(f.host.settleSidecar(f.holder(), f.actor.complete(ticket!)!)).toBe(true);
  expect(await (await f.attach(after)).activate(() => true)).toBe(true);
  expect(headOf(f.writer.inspect()).sidecarRequestHigh).toBe(0);
});

// only the original verified helper no-effect disposition can clear a waiting hold across detach
it('releases a detached helper hold with no Main write only on exact actor no-effect evidence', async () => {
  const f = await fixture();
  const pipe = await f.ready();
  await pipe.request('thread/read', { threadId, includeTurns: false });
  await pipe.request('thread/turns/list', { threadId, sortDirection: 'asc', itemsView: 'full', limit: 32 });
  await pipe.request('thread/contextRefresh/readback', { threadId });
  const after = pipe.snapshot().cut;
  let hold: CodexConductorSidecarMainHold | undefined;
  let ticket: CodexConductorSidecarDispatch | undefined;
  f.route(request => {
    // the actual Head spend supplies the only fixture actor ticket
    if (!codexConductorSidecarMutation(request.frame) || request.main === undefined) return undefined;
    expect(f.host.withSidecarWrite(f.holder(), request.peer, request.proof, request.frame, dispatch => {
      ticket = dispatch;
      hold = request.main!.hold(f.actor.source, dispatch);
      return undefined;
    })).toBe(true);
    return { kind: 'accepted' };
  });
  const attempt = pipe.reserveSidecar('compact-helper.begin', randomUUID(), sha)!;
  headOf(f.writer.recordSidecarDispatchUnknown(headOf(f.writer.inspect()).revision, attempt.frame));
  expect(await pipe.sendSidecar(attempt)).toEqual({ kind: 'accepted' });
  // a harmless cache read changes the frame cut, not Main mutation
  await pipe.request('thread/contextRefresh/readback', { threadId });
  pipe.close();
  await vi.waitFor(() => expect(headOf(f.writer.inspect()).controller).toBe('detached'));
  expect(hold?.current()).toBe(false);
  expect(hold?.releaseNoEffect(createCodexConductorSidecarActor().completeNoMainEffect(ticket!)!)).toBe(false);
  const proof = f.actor.completeNoMainEffect(ticket!)!;
  expect(f.actor.complete(ticket!)).toBeUndefined();
  expect(codexConductorSidecarSettlementState(f.actor.source, proof)).toBe('available');
  expect(f.host.settleSidecarOutcome(f.holder(), proof)).toBe('settled');
  expect(codexConductorSidecarSettlementState(f.actor.source, proof)).toBe('consumed');
  expect(hold?.releaseNoEffect(proof)).toBe(true);
  expect(hold?.releaseNoEffect(proof)).toBe(false);
  expect(f.host.settleSidecarOutcome(f.holder(), proof)).toBe('refused');
  expect(await (await f.attach(after)).activate(() => true)).toBe(true);
  expect(f.writes.some(write => write.method === 'thread/compact/start')).toBe(false);
});

// real kernel contention may retry the very same actor proof without minting or enqueueing again
it('distinguishes a busy unconsumed settlement from a refused or consumed proof', async () => {
  const f = await fixture();
  const pipe = await f.ready();
  let ticket: CodexConductorSidecarDispatch | undefined;
  f.route(request => {
    // only the exact admitted stage receives an actor ticket
    if (!codexConductorSidecarMutation(request.frame)) return undefined;
    expect(f.host.withSidecarWrite(f.holder(), request.peer, request.proof, request.frame, dispatch => {
      ticket = dispatch;
      return undefined;
    })).toBe(true);
    return { kind: 'unknown' };
  });
  const attempt = pipe.reserveSidecar('watch.stage', randomUUID(), sha)!;
  headOf(f.writer.recordSidecarDispatchUnknown(headOf(f.writer.inspect()).revision, attempt.frame));
  expect(await pipe.sendSidecar(attempt)).toEqual({ kind: 'unknown' });
  const proof = f.actor.complete(ticket!)!;
  const held = spawn('/usr/bin/flock', ['--exclusive', join(f.root, 'admission'), '/bin/sh', '-c', 'printf locked; read done'],
    { stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = once(held, 'exit');
  // close only the fixture's owned lock holder
  cleanup.push(async () => { held.stdin.end(); await exited; });
  expect(String((await once(held.stdout, 'data'))[0])).toBe('locked');
  expect(f.host.settleSidecarOutcome(f.holder(), proof)).toBe('busy');
  expect(codexConductorSidecarSettlementState(f.actor.source, proof)).toBe('available');
  const other = createCodexConductorSidecarActor();
  expect(f.host.settleSidecarOutcome(f.holder(), other.complete(ticket!)!)).toBe('refused');
  held.stdin.end('done\n');
  await exited;
  expect(f.host.settleSidecarOutcome(f.holder(), proof)).toBe('settled');
  expect(codexConductorSidecarSettlementState(f.actor.source, proof)).toBe('consumed');
  expect(f.host.settleSidecarOutcome(f.holder(), proof)).toBe('refused');
});

// a file visible after rename does not prove that its directory publication was durable
it('holds the live writer after settlement publication becomes uncertain', async () => {
  const f = await fixture();
  const pipe = await f.ready();
  let ticket: CodexConductorSidecarDispatch | undefined;
  f.route(request => {
    // only an actual spent fixture operation produces this ticket
    if (!codexConductorSidecarMutation(request.frame)) return undefined;
    expect(f.host.withSidecarWrite(f.holder(), request.peer, request.proof, request.frame, dispatch => {
      ticket = dispatch;
      return undefined;
    })).toBe(true);
    return { kind: 'unknown' };
  });
  const attempt = pipe.reserveSidecar('watch.stage', randomUUID(), sha)!;
  headOf(f.writer.recordSidecarDispatchUnknown(headOf(f.writer.inspect()).revision, attempt.frame));
  expect(await pipe.sendSidecar(attempt)).toEqual({ kind: 'unknown' });
  const proof = f.actor.complete(ticket!)!;
  const actual = fs.fsyncSync;
  let syncs = 0;
  const fail = vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    // leave an actual rename in place but fail its final directory sync
    if (++syncs === 2) throw new Error('fixture directory fsync failure');
    actual(fd);
  });
  syncBuiltinESMExports();
  try {
    expect(f.host.settleSidecarOutcome(f.holder(), proof)).toBe('refused');
    expect(syncs).toBe(2);
  } finally {
    fail.mockRestore();
    syncBuiltinESMExports();
  }
  expect(codexConductorSidecarSettlementState(f.actor.source, proof)).toBe('consumed');
  expect(headOf(f.writer.inspect()).sidecarGrants).toEqual([]);
  expect(f.host.controllerCurrent(f.holder(), f.lease())).toBe(false);
  expect(f.host.settleSidecarOutcome(f.holder(), proof)).toBe('refused');
});

// an ambiguous helper inference attempt stays spent and cannot enqueue once more
it('retains helper inference uncertainty until the actual actor positively settles', async () => {
  const f = await fixture();
  const pipe = await f.ready();
  await pipe.request('thread/read', { threadId, includeTurns: false });
  await pipe.request('thread/turns/list', { threadId, sortDirection: 'asc', itemsView: 'full', limit: 32 });
  await pipe.request('thread/contextRefresh/readback', { threadId });
  let attempts = 0;
  f.route(request => {
    if (!codexConductorSidecarMutation(request.frame) || request.main === undefined) return undefined;
    let ticket: CodexConductorSidecarDispatch | undefined;
    let hold: CodexConductorSidecarMainHold | undefined;
    expect(f.host.withSidecarWrite(f.holder(), request.peer, request.proof, request.frame, issued => {
      ticket = issued;
      hold = request.main!.hold(f.actor.source, issued);
      expect(hold).toBeDefined();
      return undefined;
    })).toBe(true);
    // simulate an uncertain device failure after one helper pipe enqueue
    expect(f.host.withHelperWrite(f.holder(), ticket!, 'inference', sha, () => true, () => {
      attempts++;
      throw new Error('fixture pipe loss after enqueue');
    })).toBe(false);
    expect(f.host.withHelperWrite(f.holder(), ticket!, 'inference', sha, () => true, () => { attempts++; return undefined; })).toBe(false);
    expect(headOf(f.writer.inspect()).sidecarGrants[0]).toMatchObject({ status: 'spent', helperInferenceCommitment: expect.any(String) });
    expect(hold?.releaseNoEffect({} as ReturnType<typeof f.actor.completeNoMainEffect> & {})).toBe(false);
    const retired = f.actor.completeNoMainEffect(ticket!)!;
    expect(f.host.settleSidecar(f.holder(), retired)).toBe(true);
    expect(hold?.releaseNoEffect(retired)).toBe(true);
    return { kind: 'accepted' };
  });
  const reserve = pipe.reserveSidecar('compact-helper.begin', randomUUID(), sha)!;
  headOf(f.writer.recordSidecarDispatchUnknown(headOf(f.writer.inspect()).revision, reserve.frame));
  expect(await pipe.sendSidecar(reserve)).toEqual({ kind: 'accepted' });
  expect(attempts).toBe(1);
  expect(headOf(f.writer.inspect()).sidecarGrants).toEqual([]);
});

// a helper holds main effects, but pure metadata can refresh before the exact compact id is reserved
it('keeps the actual idle frontier and releases only after the exact compact is applied and terminal', async () => {
  const f = await fixture();
  const pipe = await f.ready();
  await pipe.request('thread/read', { threadId, includeTurns: false });
  await pipe.request('thread/turns/list', { threadId, sortDirection: 'asc', itemsView: 'full', limit: 32 });
  const cached = { threadId };
  await pipe.request('thread/contextRefresh/readback', cached);
  const operationId = randomUUID();
  const command = pipe.reserveSidecar('compact-helper.begin', operationId, sha)!;
  const frontier = pipe.snapshot().cut;
  let held: CodexConductorSidecarMainHold | undefined;
  let proof: ReturnType<typeof f.actor.complete>;
  let wrongProof: ReturnType<typeof f.actor.complete>;
  let helperTicket: CodexConductorSidecarDispatch | undefined;
  const helperLineSha = 'd'.repeat(64);
  const helperWrites: string[] = [];
  // record separate fixture helper stdio without creating any native Main effect
  const helperWrite = (kind: 'metadata' | 'inference', current = true) =>
    f.host.withHelperWrite(f.holder(), helperTicket!, kind, helperLineSha, () => current, () => { helperWrites.push(kind); return undefined; });
  f.route(request => {
    if (!codexConductorSidecarMutation(request.frame) || request.main === undefined) return undefined;
    expect(request.main.snapshot).toMatchObject({ frontier, threadId,
      reads: [{ method: 'thread/read' }, { method: 'thread/turns/list' }, { method: 'thread/contextRefresh/readback' }] });
    expect(f.host.withSidecarWrite(f.holder(), request.peer, request.proof, request.frame, ticket => {
      helperTicket = ticket;
      held = request.main!.hold(f.actor.source, ticket);
      expect(held).toBeDefined();
      proof = f.actor.complete(ticket);
      wrongProof = createCodexConductorSidecarActor().complete(ticket);
      return undefined;
    })).toBe(true);
    expect(held?.releaseCompleted()).toBe(false);
    // exact spent helper writes can run after begin releases the signed Head lock
    expect(helperWrite('inference', false)).toBe(false);
    for (let write = 0; write < 8; write++) expect(helperWrite('metadata')).toBe(true);
    expect(helperWrite('metadata')).toBe(false);
    expect(helperWrite('inference')).toBe(true);
    expect(helperWrite('inference')).toBe(false);
    expect(helperWrites).toEqual([...Array(8).fill('metadata'), 'inference']);
    expect(headOf(f.writer.inspect()).sidecarGrants[0]).toMatchObject({ helperInferenceCommitment: expect.stringMatching(/^[0-9a-f]{64}$/u) });
    expect(readFileSync(join(f.root, 'admission', 'admission-head.json'), 'utf8')).not.toContain(helperLineSha);
    expect(f.host.settleSidecar(f.holder(), proof!)).toBe(true);
    expect(helperWrite('metadata')).toBe(false);
    return { kind: 'accepted' };
  });
  headOf(f.writer.recordSidecarDispatchUnknown(headOf(f.writer.inspect()).revision, command.frame));
  expect(await pipe.sendSidecar(command)).toEqual({ kind: 'accepted' });
  expect(await pipe.request('thread/contextRefresh/readback', cached)).toMatchObject({ status: 'available' });
  const compact = pipe.reserveCompaction(threadId)!;
  void compact.response.catch(() => undefined);
  const lineSha256 = createHash('sha256').update(compact.line).digest('hex');
  const continuation = { id: compact.id, lineSha256 };
  const attempted: string[] = [];
  const native = (line: string): undefined => { attempted.push(line); return undefined; };
  expect(f.control.forward(f.lease(), compact.line, native)).toBe(false);
  f.route(request => {
    expect(f.host.admitSidecarRead(f.holder(), request.peer, request.proof, request.frame)).toBe(true);
    expect(held?.allowContinuation(wrongProof!, continuation)).toBe(false);
    expect(held?.allowContinuation(proof!, { ...continuation, id: 'wrong' })).toBe(false);
    expect(held?.allowContinuation(proof!, continuation)).toBe(true);
    expect(held?.allowContinuation(proof!, continuation)).toBe(false);
    expect(held?.releaseNoEffect(proof!)).toBe(false);
    return { kind: 'ready' };
  });
  expect(await pipe.readSidecar('compact-helper.status', operationId, sha)).toEqual({ kind: 'ready' });
  const wrong = codexConductorRequestId(f.lease(), Number(compact.id.split('-').at(-1)));
  expect(f.control.forward(f.lease(), JSON.stringify({ id: wrong, method: 'thread/name/set', params: { threadId, name: 'wrong continuation' } }), native)).toBe(false);
  // an armed but unwritten N cannot be displaced even by pure cache readback
  expect(f.control.forward(f.lease(), JSON.stringify({ id: wrong, method: 'thread/contextRefresh/readback', params: cached }), native)).toBe(false);
  expect(attempted).toEqual([]);
  headOf(f.writer.recordDispatchUnknown(headOf(f.writer.inspect()).revision, { method: 'thread/compact/start', id: compact.id, lineSha256 }));
  pipe.writeReserved(compact.line);
  await vi.waitFor(() => expect(f.writes.at(-1)?.method).toBe('thread/compact/start'));
  expect(f.nativeFrame({ id: compact.id, result: {} })).toBe(true);
  await compact.response;
  expect(held?.releaseCompleted()).toBe(false);
  const turnId = 'exact-compact-turn';
  expect(f.nativeFrame({ method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress' } } })).toBe(true);
  const window = { threadId, turnId, sourceId: 'rac.console', windowId: 'exact-window' };
  const id = 27;
  expect(f.nativeFrame({ id, method: 'thread/contextRefresh/request', params: window })).toBe(true);
  await vi.waitFor(() => expect(f.callbacks.has(id)).toBe(true));
  const next = codexConductorRequestId(f.lease(), Number(compact.id.split('-').at(-1)) + 1);
  // a cooperating rotation may read the same thread's cached state while the exact callback is held
  for (const [method, params] of [
    ['thread/read', { threadId, includeTurns: false }],
    ['thread/turns/list', { threadId, sortDirection: 'asc', itemsView: 'full', limit: 32 }],
    ['thread/loaded/list', {}],
    ['account/read', { refreshToken: false }],
    ['thread/name/set', { threadId, name: 'still held' }],
    ['thread/contextRefresh/readback', { threadId: 'foreign' }],
    ['thread/contextRefresh/readback', { ...cached, refreshToken: true }],
  ]) {
    expect(f.control.forward(f.lease(), JSON.stringify({ id: next, method, params }), native)).toBe(false);
  }
  expect(attempted).toEqual([]);
  const writesBeforeReadback = f.writes.length;
  expect(await pipe.request('thread/contextRefresh/readback', cached)).toMatchObject({ status: 'available' });
  expect(f.writes.slice(writesBeforeReadback)).toEqual([{ id: next, method: 'thread/contextRefresh/readback', params: cached }]);
  expect(held?.releaseCompleted()).toBe(false);
  const result = { generation: 'exact-generation', context: { kind: 'application', value: 'fixture context' } };
  const replySha = createHash('sha256').update(JSON.stringify({ id, result })).digest('hex');
  headOf(f.writer.recordDispatchUnknown(headOf(f.writer.inspect()).revision, { method: null, id, lineSha256: replySha }));
  expect(pipe.result(f.callbacks.get(id)!, result)).toBe(true);
  await vi.waitFor(() => expect(f.writes.at(-1)?.id).toBe(id));
  expect(f.nativeFrame({ method: 'thread/contextRefresh/applied', params: { ...window, requestId: id, generation: result.generation } })).toBe(true);
  expect(held?.releaseCompleted()).toBe(false);
  expect(f.nativeFrame({ method: 'item/completed', params: { threadId, turnId, item: { id: 'compacted-item', type: 'contextCompaction' } } })).toBe(true);
  expect(f.nativeFrame({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })).toBe(true);
  expect(held?.releaseCompleted()).toBe(true);
  expect(held?.releaseCompleted()).toBe(false);
});
