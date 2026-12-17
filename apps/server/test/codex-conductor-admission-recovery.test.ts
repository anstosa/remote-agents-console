import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { openCodexConductorAdmissionHost, type CodexConductorAdmissionScope, type CodexConductorAdmissionSnapshot } from '../src/transports/codex-conductor-admission-head.js';
import type { CodexConductorBirth } from '../src/transports/codex-conductor-containment.js';
import { attestCodexConductorControlPeer, listenCodexConductorControl } from '../src/transports/codex-conductor-control-socket.js';
import { CodexConductorHolderControl } from '../src/transports/codex-conductor-holder-control.js';
import type { ActiveCodexConductorHolderRecord } from '../src/transports/codex-conductor-holder.js';
import { snapshotCodexConductorHostSelf } from '../src/transports/codex-conductor-host-self.js';

const scope: CodexConductorAdmissionScope = {
  instanceId: 'recovery-fixture', ownerAgentId: 'fixture-owner', placeId: 'fixture-place', projectId: 'fixture-project',
  holderId: 'recovery-holder', generation: 'one-native-generation', selection: { method: 'thread/start' },
  descriptorSha256: '1'.repeat(64), evidenceSha256: '2'.repeat(64), policySha256: '3'.repeat(64), accountDigest: '4'.repeat(64),
  catalogSha256: '5'.repeat(64), selectionSha256: '6'.repeat(64),
};
const params = { cwd: '/fixture', permissions: 'rac-conductor', approvalPolicy: 'never', contextRefreshSource: 'rac.console' };

// each fixture RAC uses its own real process identity, socket and production admission API
const clientSource = String.raw`
import {connect} from 'node:net';
import {createInterface} from 'node:readline';
import {createHash,randomUUID} from 'node:crypto';
const {openCodexConductorAdmissionRac}=await import(process.argv[1]);
const {codexConductorControllerMac}=await import(process.argv[2]);
let rac,socket,key;
const sha=value=>createHash('sha256').update(value).digest('hex');
const tx=value=>socket.write(JSON.stringify(value)+'\n');
process.on('message',async value=>{
  try{
    if(value.cmd==='configure'){
      key=value.options.key;
      rac=openCodexConductorAdmissionRac({...value.options,current:()=>true,selection:()=>sha('fixture selection'),dispatch:()=>sha('fixture receipt')});
      process.send({type:'configured'});
    }else if(value.cmd==='connect'){
      socket=connect(value.path);
      socket.on('error',()=>{});
      socket.on('close',()=>process.send({type:'closed'}));
      createInterface({input:socket}).on('line',line=>{
        const packet=JSON.parse(line);
        if(packet.type==='challenge'){
          const c=packet.challenge;
          tx({type:'authenticate',challengeId:c.challengeId,mac:codexConductorControllerMac(key,c)});
        }else{
          process.send(packet);
        }
      });
      socket.on('connect',()=>tx({type:'challenge',nonce:randomUUID(),after:0}));
    }else if(value.cmd==='wire'){
      tx(value.packet);
    }else if(value.cmd==='disconnect'){
      socket.destroy();
    }else{
      const revision=rac.inspect().head?.revision;
      const answer=value.cmd==='initialize'?rac.initialize()
        :value.cmd==='release'?rac.releaseEffects(revision,value.thread)
        :value.cmd==='grant'?rac.recordDispatchUnknown(revision,value.frame)
        :value.cmd==='revoke'?rac.revoke(revision,value.lease):rac.inspect();
      process.send({type:'result',answer});
    }
  }catch{process.send({type:'fixture-error'});}
});
process.send({type:'ready'});
`;

type Packet = { type: string; epoch: number; cut: number; sequence: number; replay: Array<{ line: string }>;
  answer: { ok: true; head: CodexConductorAdmissionSnapshot } | { ok: false } };
type Client = Awaited<ReturnType<typeof client>>;

// capture exact fixture process births without consulting a wire claim
function birth(pid: number, bootId: string): CodexConductorBirth {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return { pid, bootId, startTime: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]! };
}

// start a separately owned RAC fixture without importing credentials or user state
async function client(tasks: ChildProcess[], bootId: string) {
  const head = new URL('../src/transports/codex-conductor-admission-head.ts', import.meta.url);
  const control = new URL('../src/transports/codex-conductor-holder-control.ts', import.meta.url);
  const processClient = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', clientSource, '--', head.href, control.href],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], serialization: 'advanced' });
  tasks.push(processClient);
  const packets: Packet[] = [];
  processClient.on('message', value => packets.push(value as Packet));
  // keep all waits bounded within this owned fixture
  const read = async (type: string) => {
    await vi.waitFor(() => expect(packets.some(packet => packet.type === type), `waiting for ${type}; received ${packets.map(packet => packet.type)}`).toBe(true),
      { timeout: 5000, interval: 10 });
    return packets.splice(packets.findIndex(packet => packet.type === type), 1)[0]!;
  };
  const send = (message: unknown) => processClient.send(message as object);
  await read('ready');
  return { processClient, birth: birth(processClient.pid!, bootId), packets, read, send };
}

// use typed native requests with the assigned exact epoch and a canonical line
function rpc(actor: Client, epoch: number, sequence: number, method: string, value: unknown) {
  const id = `rac-conductor-${epoch}-${sequence}`;
  const line = JSON.stringify({ id, method, params: value });
  actor.send({ cmd: 'wire', packet: { type: 'rpc', line } });
  return id;
}

// require a positive RAC-side CAS receipt in the connected process
async function change(actor: Client, cmd: string, fields: Record<string, unknown> = {}) {
  actor.send({ cmd, ...fields });
  const { answer } = await actor.read('result');
  expect(answer.ok).toBe(true);
  if (!answer.ok) throw new Error('RAC fixture CAS refused');
  return answer.head;
}

// observe trusted local durable bytes only for assertions and the active cut fixture
async function readHead(path: string): Promise<CodexConductorAdmissionSnapshot> {
  return JSON.parse(await readFile(join(path, 'admission-head.json'), 'utf8')).state;
}

it.each([true, false])('fences a dead RAC and settles its exact spent grant before transfer=%s', async settleBeforeTransfer => {
  const base = await mkdtemp('/tmp/rac-admission-recovery-');
  const tasks: ChildProcess[] = [];
  let listener: Awaited<ReturnType<typeof listenCodexConductorControl>> | undefined;
  let host: ReturnType<typeof openCodexConductorAdmissionHost> | undefined;
  try {
    const { hostPid, startTime, bootId } = snapshotCodexConductorHostSelf('/proc');
    const owner = { pid: hostPid, startTime, bootId };
    const old = await client(tasks, bootId);
    const next = await client(tasks, bootId);
    const blocked = await client(tasks, bootId);
    const native = spawn('/usr/bin/sleep', ['60'], { stdio: 'ignore' });
    tasks.push(native);
    await once(native, 'spawn');
    const state = join(base, 'state');
    const sock = join(base, 'socket');
    await mkdir(state, { mode: 0o700 });
    await mkdir(sock, { mode: 0o700 });
    const directory = await lstat(state, { bigint: true });
    const key = randomBytes(32);
    const options = { scope, directory: { path: state, device: String(directory.dev), inode: String(directory.ino), uid: Number(directory.uid) },
      hostProc: '/proc', key, rac: old.birth };
    const control = new CodexConductorHolderControl({ holderId: scope.holderId, generation: scope.generation, key,
      selection: { method: 'thread/start', params }, toolCatalog: [] });
    let factoryBirth = old.birth;
    let reconciled = true;
    const writes: string[] = [];
    let holder: ActiveCodexConductorHolderRecord;
    host = openCodexConductorAdmissionHost(options, control.nativeSettlementSource(), {
      // this fixture deliberately varies real expected peer identity independently from the client
      current: (_scope, _holder, rac) => rac.pid === factoryBirth.pid || rac.pid === old.birth.pid || rac.pid === next.birth.pid,
      reconciled: () => reconciled,
    });
    const ownedHead = host;
    listener = await listenCodexConductorControl({
      directory: sock, control, attestPeer: (socket, signal) => attestCodexConductorControlPeer(socket, factoryBirth, signal),
      admitObservation: lease => lease !== undefined && ownedHead.controllerCurrent(holder, lease),
      admitActivation: () => { throw new Error('legacy activation fallback'); },
      revoke: () => { throw new Error('legacy revoke fallback'); },
      confirmQuestion: () => false,
      controllerAdmission: {
        observe: (peer, proof) => ownedHead.observeController(holder, peer, proof),
        activate: (peer, proof) => ownedHead.activateController(holder, peer, proof),
        confirmEffects: (peer, proof) => ownedHead.confirmEffects(holder, peer, proof),
        detach: (peer, proof) => ownedHead.detachController(holder, peer, proof),
      },
      settleNative: proof => ownedHead.settleNative(holder, proof),
      writeNative: (line, lease, current, observerRead) => {
        const { id, method } = JSON.parse(line);
        const head = JSON.parse(readFileSync(join(state, 'admission-head.json'), 'utf8')).state as CodexConductorAdmissionSnapshot;
        // run the real head before recording an inert child write in this fixture
        if (!ownedHead.withNativeWrite({ holder, lease, id, method, lineSha256: createHash('sha256').update(line).digest('hex') },
          observerRead === undefined ? head.lease?.cut : undefined, () => {
            if (!current()) throw new Error('lost exact peer');
            writes.push(line);
            return undefined;
          }, observerRead)) throw new Error('native admission rejected');
        return undefined;
      },
    });
    holder = { phase: 'active', owner, holderId: scope.holderId, generation: scope.generation, selectionSha256: scope.selectionSha256,
      catalogSha256: scope.catalogSha256, socket: listener.endpoint,
      active: { birth: birth(native.pid!, bootId), mountsSha256: '9'.repeat(64) } } as ActiveCodexConductorHolderRecord;
    const observe = (value: unknown) => expect(listener!.observeNative(JSON.stringify(value))).toBe(true);
    const connectTo = (actor: Client) => actor.send({ cmd: 'connect', path: listener!.path });
    const wire = (actor: Client, packet: unknown) => actor.send({ cmd: 'wire', packet });
    const own = (actor: Client) => actor.send({ cmd: 'configure', options: { ...options, rac: actor.birth } });
    own(old);
    await old.read('configured');
    expect(await change(old, 'initialize')).toMatchObject({ controller: 'detached', lease: null });
    connectTo(old);
    const first = await old.read('attached');
    expect(first.cut).toBe(0);
    wire(old, { type: 'ack', sequence: 0 });
    wire(old, { type: 'activate', cut: 0 });
    await old.read('active');
    const init = rpc(old, first.epoch, 1, 'initialize', {
      clientInfo: { name: 'fixture', version: '1' }, capabilities: { experimentalApi: true },
    });
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    observe({ id: init, result: {} });
    await old.read('frame');
    wire(old, { type: 'rpc', line: '{"method":"initialized"}' });
    const select = rpc(old, first.epoch, 2, 'thread/start', params);
    await vi.waitFor(() => expect(writes).toHaveLength(3));
    observe({ id: select, result: { thread: { id: 'thread' } } });
    await old.read('frame');
    expect(await change(old, 'release', { thread: 'thread' })).toMatchObject({ controller: 'active', phase: 'effects-released', activeAnchor: null });
    // the selected parent proposal is not itself a productive host lease
    old.send({ cmd: 'grant', frame: { method: 'thread/name/set', id: `rac-conductor-${first.epoch}-3`, lineSha256: '7'.repeat(64) } });
    expect((await old.read('result')).answer.ok).toBe(false);
    wire(old, { type: 'confirm-effects', threadId: 'thread' });
    expect(await old.read('effects-confirmed')).toMatchObject({ epoch: first.epoch, threadId: 'thread' });
    expect(await readHead(state)).toMatchObject({ activeAnchor: { rac: old.birth, lease: { epoch: first.epoch, cut: 0 }, slot: 0 } });

    // a valid different process with the challenge key cannot evict this still-live owner
    factoryBirth = blocked.birth;
    own(blocked);
    await blocked.read('configured');
    connectTo(blocked);
    await blocked.read('closed');
    expect(blocked.packets).toEqual([]);
    expect(await change(old, 'inspect')).toMatchObject({ rac: old.birth, controller: 'active' });

    // prove the dead-birth barrier even after the old socket voluntarily detaches
    old.send({ cmd: 'disconnect' });
    await old.read('closed');
    await vi.waitFor(async () => expect(await readHead(state)).toMatchObject({ controller: 'detached' }));
    connectTo(blocked);
    await blocked.read('closed');
    expect(blocked.packets).toEqual([]);
    expect(await change(old, 'inspect')).toMatchObject({ rac: old.birth, controller: 'detached' });

    factoryBirth = old.birth;
    connectTo(old);
    const again = await old.read('attached');
    expect(again.epoch).toBeGreaterThan(first.epoch);
    wire(old, { type: 'ack', sequence: again.cut });
    wire(old, { type: 'activate', cut: again.cut });
    await old.read('active');
    const previousAnchor = (await readHead(state)).activeAnchor;
    expect(previousAnchor).toEqual({ rac: old.birth, lease: { epoch: again.epoch, cut: again.cut }, slot: 1 });
    const rename = `rac-conductor-${again.epoch}-1`;
    const line = JSON.stringify({ id: rename, method: 'thread/name/set', params: { threadId: 'thread', name: 'fixture name' } });
    await change(old, 'grant', { frame: { method: 'thread/name/set', id: rename, lineSha256: createHash('sha256').update(line).digest('hex') } });
    wire(old, { type: 'rpc', line });
    await vi.waitFor(() => expect(writes).toHaveLength(4));
    expect(await change(old, 'inspect')).toMatchObject({ grants: [{ status: 'spent', lease: { epoch: again.epoch, cut: again.cut } }] });

    // the retained native stream settles the exact spent row even while no RAC process lives
    const gone = once(old.processClient, 'exit');
    old.processClient.kill('SIGKILL');
    await gone;
    await vi.waitFor(async () => expect(await readHead(state)).toMatchObject({ controller: 'detached', rac: old.birth }));
    // exercise settlement both without any RAC and after its exact birth changes
    if (settleBeforeTransfer) observe({ id: rename, result: {} });
    expect(await readHead(state)).toMatchObject({ controller: 'detached', rac: old.birth,
      grants: settleBeforeTransfer ? [] : [{ id: rename, status: 'spent' }], requestGrantHigh: 1 });

    factoryBirth = next.birth;
    own(next);
    await next.read('configured');
    next.send({ cmd: 'inspect' });
    expect((await next.read('result')).answer.ok).toBe(false);
    connectTo(next);
    const observer = await next.read('attached');
    expect(observer.replay.some(frame => JSON.parse(frame.line).id === rename)).toBe(settleBeforeTransfer);
    expect(await change(next, 'inspect')).toMatchObject({ controller: 'observer', rac: next.birth,
      grants: settleBeforeTransfer ? [] : [{ id: rename, status: 'spent', lease: { epoch: again.epoch, cut: again.cut } }] });
    next.send({ cmd: 'grant', frame: { method: 'thread/name/set', id: `rac-conductor-${observer.epoch}-1`, lineSha256: '7'.repeat(64) } });
    expect((await next.read('result')).answer.ok).toBe(false);
    const read = rpc(next, observer.epoch, 1, 'thread/read', { threadId: 'thread', includeTurns: false });
    await vi.waitFor(() => expect(writes).toHaveLength(5));
    observe({ id: read, result: { thread: { id: 'thread' } } });
    // new RAC birth never changes the original native frame commitment domain
    if (!settleBeforeTransfer) observe({ id: rename, result: {} });
    expect(await change(next, 'inspect')).toMatchObject({ controller: 'observer', rac: next.birth, grants: [] });
    wire(next, { type: 'catchup', cut: observer.cut });
    const caught = await next.read('catchup');
    expect(caught.cut).toBeGreaterThan(observer.cut);
    wire(next, { type: 'ack', sequence: caught.cut });
    reconciled = false;
    wire(next, { type: 'activate', cut: caught.cut });
    await next.read('closed');
    await vi.waitFor(async () => expect(await readHead(state)).toMatchObject({ controller: 'detached', phase: 'effects-released' }));
    expect((await readHead(state)).activeAnchor).toEqual(previousAnchor);
    expect(writes).toHaveLength(5);

    // a freshly reconciled observer promotes precisely its later consumed cut
    reconciled = true;
    connectTo(next);
    const final = await next.read('attached');
    expect(final.cut).toBe(caught.cut);
    wire(next, { type: 'ack', sequence: final.cut });
    wire(next, { type: 'activate', cut: final.cut });
    await next.read('active');
    const current = await change(next, 'inspect');
    expect(current).toMatchObject({ rac: next.birth, controller: 'active', lease: { epoch: final.epoch, cut: final.cut }, grants: [],
      activeAnchor: { rac: next.birth, lease: { epoch: final.epoch, cut: final.cut }, slot: 0 } });
    expect(writes.filter(written => written === line)).toHaveLength(1);
    await change(next, 'revoke', { lease: current.lease });
    next.send({ cmd: 'disconnect' });
    await next.read('closed');
    connectTo(next);
    await next.read('closed');
    expect(await readHead(state)).toMatchObject({ phase: 'held' });
  } finally {
    // close only the listener, processes and paths allocated by this test
    await listener?.close();
    host?.close();
    for (const task of tasks) {
      if (task.exitCode !== null || task.signalCode !== null) continue;
      const exited = once(task, 'exit');
      task.kill('SIGKILL');
      await exited;
    }
    await rm(base, { recursive: true, force: true });
  }
}, 30_000);
