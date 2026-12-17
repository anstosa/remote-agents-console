import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { constants, closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { join } from 'node:path';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  openCodexConductorAdmissionHost, openCodexConductorAdmissionRac, type CodexConductorAdmissionBootRefresh,
  type CodexConductorAdmissionRac, type CodexConductorAdmissionScope, type CodexConductorAdmissionSnapshot,
} from '../src/transports/codex-conductor-admission-head.js';
import type { CodexConductorBirth } from '../src/transports/codex-conductor-containment.js';
import type { ActiveCodexConductorHolderRecord, CodexConductorNativeWrite } from '../src/transports/codex-conductor-holder.js';
import { CodexConductorHolderControl, codexConductorControllerMac, codexConductorRequestId,
  type CodexConductorControlAdmission, type CodexConductorNativeSettlement, type CodexConductorNativeSettlementSource } from '../src/transports/codex-conductor-holder-control.js';
import { snapshotCodexConductorHostSelf } from '../src/transports/codex-conductor-host-self.js';
import { attestCodexConductorControlPeer } from '../src/transports/codex-conductor-control-socket.js';

const temp: string[] = [];
const processes: ChildProcess[] = [];
const servers: Server[] = [];
const sockets: Socket[] = [];
const heads: Array<{ close(): void }> = [];
const lease = { epoch: 1, cut: 0 };
const selectedThread = 'fixture-thread';
const filename = 'admission-head.json';
const scope: CodexConductorAdmissionScope = {
  instanceId: 'rac-fixture-instance', ownerAgentId: 'rac-fixture-owner', placeId: 'fixture-project:/fixture/real path', projectId: 'fixture-project',
  holderId: 'fixture-holder', generation: 'fixture-generation', selection: { method: 'thread/start' },
  descriptorSha256: '1'.repeat(64), evidenceSha256: '2'.repeat(64), policySha256: '3'.repeat(64), accountDigest: '4'.repeat(64),
  catalogSha256: '5'.repeat(64), selectionSha256: '6'.repeat(64),
};
const refused = { ok: false, reason: 'refused' };

// dispose only the processes, handles and paths allocated by each fixture
afterEach(async () => {
  for (const head of heads.splice(0)) head.close();
  for (const socket of sockets.splice(0)) socket.destroy();
  // never signal any task other than an exact child object still owned by this test
  for (const child of processes.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const gone = once(child, 'exit');
      child.kill('SIGKILL');
      await gone;
    }
  }
  for (const server of servers.splice(0)) await new Promise<void>(resolve => server.close(() => resolve()));
  for (const directory of temp.splice(0)) await rm(directory, { recursive: true, force: true });
});

// obtain fixture process births from actual proc on the test host
function actualBirth(pid: number, bootId: string): CodexConductorBirth {
  const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return { pid, bootId, startTime: raw.slice(raw.lastIndexOf(')') + 2).split(' ')[19]! };
}

// produce distinct exact canonical wire digests with no raw request in the durable head
function sha(value: string): string { return createHash('sha256').update(value).digest('hex'); }

// fail tests on missing positive receipts rather than manufacturing revisions
function ok(result: ReturnType<CodexConductorAdmissionRac['inspect']>): CodexConductorAdmissionSnapshot {
  if (!result.ok) throw new Error(`fixture admission refused: ${result.reason}`);
  return result.head;
}

// create a real protected directory and a harmless exact native stand-in
async function fixture(selection: CodexConductorAdmissionScope['selection'] = scope.selection, warmControl = false) {
  const path = await mkdtemp('/tmp/rac-admission-head-');
  temp.push(path);
  const state = join(path, 'state');
  await mkdir(state, { mode: 0o700 });
  const st = await lstat(state, { bigint: true });
  const directory = { path: state, device: String(st.dev), inode: String(st.ino), uid: Number(st.uid) };
  const { hostPid, startTime, bootId } = snapshotCodexConductorHostSelf('/proc');
  const who = { pid: hostPid, startTime, bootId };
  const native = spawn('/usr/bin/sleep', ['60'], { stdio: 'ignore' });
  processes.push(native);
  await once(native, 'spawn');
  const endpoint = join(path, 'controller.sock');
  // preserve both actual endpoints for the host-side peer attestation
  const server = createServer({ pauseOnConnect: true });
  servers.push(server);
  server.listen(endpoint);
  await once(server, 'listening');
  const socket = await lstat(endpoint, { bigint: true });
  const accepted = once(server, 'connection');
  const client = connect(endpoint);
  sockets.push(client);
  const [remote] = await accepted as [Socket];
  sockets.push(remote);
  const peer = (await attestCodexConductorControlPeer(remote, who, new AbortController().signal))!;
  expect(peer).toBeDefined();
  const selectedScope = { ...scope, selection };
  const opts = { directory, scope: selectedScope, rac: who, hostProc: '/proc', key: randomBytes(32) };
  const approved = { current: true, selection: true, dispatch: true, reconciled: true };
  const threadStart = { cwd: '/fixture', permissions: 'rac-conductor', approvalPolicy: 'never', contextRefreshSource: 'rac.console' };
  const threadResume = { threadId: selectedThread, contextRefreshSource: 'rac.console' };
  const nativeSelection = selection.method === 'thread/resume' && !warmControl
    ? { method: 'thread/resume' as const, params: threadResume } : { method: 'thread/start' as const, params: threadStart };
  // direct host fixture proofs still come only from actual control methods
  const makeControl = () => new CodexConductorHolderControl({ holderId: scope.holderId, generation: scope.generation,
    key: opts.key, selection: nativeSelection, toolCatalog: [{ name: 'report' }] });
  const control = makeControl();
  let nativeSelected = false;
  // use fixture-only accepted receipt digests, never a product authority
  const makeRac = (options = opts) => {
    const rac = openCodexConductorAdmissionRac({ ...options, current: () => approved.current,
      selection: (_state, thread) => approved.selection ? sha('accepted fixture selection ' + thread) : undefined,
      dispatch: (_state, frame) => approved.dispatch ? sha('accepted fixture dispatch ' + frame.lineSha256) : undefined });
    heads.push(rac);
    return rac;
  };
  // opening the host creates neither a lockfile nor a new head
  const makeHost = (options = opts, source?: CodexConductorNativeSettlementSource) => {
    const host = openCodexConductorAdmissionHost(options, source, { current: () => approved.current, reconciled: () => approved.reconciled });
    heads.push(host);
    return host;
  };
  // this synthetic holder projection binds actual task births and a real endpoint inode
  const holder = (owner = who): ActiveCodexConductorHolderRecord => ({
    phase: 'active', owner, holderId: scope.holderId, generation: scope.generation, selectionSha256: scope.selectionSha256,
    catalogSha256: scope.catalogSha256, socket: { dev: String(socket.dev), ino: String(socket.ino) },
    active: { birth: actualBirth(native.pid!, bootId), mountsSha256: '8'.repeat(64) },
  }) as ActiveCodexConductorHolderRecord;
  const rac = makeRac();
  const host = makeHost(opts, control.nativeSettlementSource());
  let connection: symbol;
  let initial: ReturnType<CodexConductorHolderControl['acquire']>;

  // run the actual challenge and host-bind boundary before returning native metadata
  const observe = (position: number = nativeSelected ? 2 : lease.cut) => {
    connection = Symbol('exact control peer');
    const challenge = control.challenge(connection, randomUUID(), 0)!;
    const attached = control.acquire(connection, challenge.challengeId, codexConductorControllerMac(opts.key, challenge))!;
    expect(attached.cut).toBe(position);
    expect(host.observeController(holder(), peer, control.observerAdmission(attached.lease)!)).toBe(true);
    return attached;
  };
  // capture the actual contiguous cut before invoking physical admission
  const bind = () => {
    for (let i = 0; i < lease.cut; i++) expect(control.observeNative('{"method":"warning","params":{}}')).toBeDefined();
    initial = observe();
    expect(control.acknowledge(initial.lease, initial.cut)).toBe(true);
    expect(host.activateController(holder(), peer, control.activationAdmission(initial.lease, initial.cut)!)).toBe(true);
    expect(control.activate(initial.lease, initial.cut)).toBe(true);
    return ok(rac.inspect());
  };
  // fence the real old Control and preserve its physical process
  const detach = () => expect(host.detachController(holder(), peer, control.disconnected(connection)!)).toBe(true);
  // emulate the exact native thread selection through the local correlator before host confirmation
  const confirm = () => {
    const attached = initial!;
    const send = (sequence: number, method: string, params: unknown, result: unknown): void => {
      const id = codexConductorRequestId(attached.lease, sequence);
      expect(control.forward(attached.lease, JSON.stringify({ id, method, params }), () => undefined)).toBe(true);
      expect(control.observeNative(JSON.stringify({ id, result }))).toBeDefined();
    };
    send(1, 'initialize', { clientInfo: { name: 'fixture', version: '1' }, capabilities: { experimentalApi: true } }, {});
    expect(control.forward(attached.lease, '{"method":"initialized"}', () => undefined)).toBe(true);
    send(2, nativeSelection.method, nativeSelection.params, { thread: { id: selectedThread } });
    expect(host.confirmEffects(holder(), peer, control.effectsAdmission(attached.lease, selectedThread)!)).toBe(true);
    nativeSelected = true;
    return ok(rac.inspect());
  };
  // use only the same monotonic revision read under the shared lock
  const ready = () => {
    ok(rac.initialize());
    const boot = bind();
    if (selection.method !== 'thread/start') return boot;
    ok(rac.releaseEffects(boot.revision, selectedThread));
    return confirm();
  };
  // encode one exact mutation or callback with its real holder coordinates
  const request = (n = 1, method: string | null = 'turn/start', owner = who): CodexConductorNativeWrite => {
    const id = method === null ? n : `rac-conductor-1-${n}`;
    return { holder: holder(owner), lease: { epoch: lease.epoch }, id, ...(method === null ? {} : { method }),
      lineSha256: sha(JSON.stringify({ ...(method === null ? { result: { fixture: n } } : { method }), id })) };
  };
  // a frame reaches the host only after the test writer commits its receipt
  const grant = (message: CodexConductorNativeWrite) => rac.recordDispatchUnknown(ok(rac.inspect()).revision, {
    method: message.method ?? null, id: message.id!, lineSha256: message.lineSha256,
  });
  return { path, state, file: join(state, filename), opts, who, native, approved, makeRac, makeHost, holder, rac, host, ready, request, grant,
    control, makeControl, nativeSelection, bind, observe, detach, peer, confirm, nativeSelected: () => nativeSelected, initial: () => initial! };
}

// generate settlement proofs only through the actual control's native stream correlator
function settlementFixture(f: Awaited<ReturnType<typeof fixture>>, cold = false, foreign = false) {
  const { nativeSelection: selection, host } = f;
  const control = foreign ? f.makeControl() : f.control;
  const holder = f.holder();
  // send native frames through the parser rather than manufacturing a disposition object
  const observe = (value: unknown) => control.observeNative(JSON.stringify(value));
  let attached = f.initial();
  // build a separate control correlation only to exercise rejection of foreign source proofs
  if (foreign) {
    for (let i = 0; i < lease.cut; i++) expect(observe({ method: 'warning', params: {} })).toBeDefined();
    const connection = Symbol('foreign control peer');
    const challenge = control.challenge(connection, randomUUID(), 0)!;
    attached = control.acquire(connection, challenge.challengeId, codexConductorControllerMac(f.opts.key, challenge))!;
    expect(attached.cut).toBe(lease.cut);
    expect(control.acknowledge(attached.lease, attached.cut)).toBe(true);
    expect(control.activate(attached.lease, attached.cut)).toBe(true);
  }
  // correlate actual outgoing wire bytes with the same approved host transaction
  const capture = (line: string): CodexConductorNativeWrite => {
    const value = JSON.parse(line) as { method?: string; id?: number | string };
    return { holder, lease: attached.lease, method: value.method, id: value.id, lineSha256: sha(line) };
  };
  // send one selected request through the control with an explicitly chosen fixture writer
  const send = (sequence: number, method: string, params: unknown, write: (wire: string) => undefined = () => undefined) => {
    const requestId = codexConductorRequestId(attached.lease, sequence);
    expect(control.forward(attached.lease, JSON.stringify({ id: requestId, method, params }), write)).toBe(true);
    return requestId;
  };
  // a ready fixture already ran the real local selection; foreign/cold fixtures still need their own native exchange
  if (foreign || !f.nativeSelected()) {
    const handshake = send(1, 'initialize', { clientInfo: { name: 'fixture', version: '1' }, capabilities: { experimentalApi: true } });
    expect(observe({ id: handshake, result: {} })).toBeDefined();
    expect(control.forward(attached.lease, '{"method":"initialized"}', () => undefined)).toBe(true);
    const select = send(2, selection.method, selection.params);
    // leave cold native selection pending its actual refresh and refusal
    if (!cold) expect(observe({ id: select, result: { thread: { id: selectedThread } } })).toBeDefined();
  }
  // grant and spend the exact effect before simulating its physical enqueue
  const writer = (line: string) => {
    const message = capture(line);
    ok(f.grant(message));
    expect(host.withNativeWrite(message, attached.cut, () => undefined)).toBe(true);
    return undefined;
  };
  return { control, host, holder, attached, observe, send, capture, writer };
}

// host runner accepts only ephemeral fixture parameters over local process ipc
const hostFixture = String.raw`
import { existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
const {openCodexConductorAdmissionHost,openCodexConductorAdmissionRac}=await import(process.argv[1]);
const {CodexConductorHolderControl,codexConductorControllerMac}=await import(process.argv[2]);
const {attestCodexConductorControlPeer}=await import(process.argv[3]);
let head, confirm;
process.on('message', value => {
  if (value.command==='configure') {
    const control=new CodexConductorHolderControl({holderId:value.options.scope.holderId,generation:value.options.scope.generation,
      key:value.options.key,selection:{method:'thread/start',params:{permissions:'rac-conductor',approvalPolicy:'never',contextRefreshSource:'rac.console'}},toolCatalog:[]});
    head=openCodexConductorAdmissionHost(value.options,control.nativeSettlementSource(),{current:()=>true,reconciled:()=>true});
    let racWriter=false;
    // a host process with the generation key still cannot become the rac writer
    try {
      const writer=openCodexConductorAdmissionRac({...value.options,current:()=>true,selection:()=>undefined,dispatch:()=>undefined});
      writer.close();
      racWriter=true;
    } catch {}
    const server=createServer({pauseOnConnect:true},async socket=>{
      try {
        const peer=await attestCodexConductorControlPeer(socket,value.options.rac,new AbortController().signal);
        for(let i=0;i<value.cut;i++)control.observeNative('{"method":"warning","params":{}}');
        const connection=Symbol();
        const challenge=control.challenge(connection,randomUUID(),0);
        const attached=control.acquire(connection,challenge.challengeId,codexConductorControllerMac(value.options.key,challenge));
        const observed=head.observeController(value.holder,peer,control.observerAdmission(attached.lease));
        const acknowledged=control.acknowledge(attached.lease,attached.cut);
        const promoted=head.activateController(value.holder,peer,control.activationAdmission(attached.lease,attached.cut));
        const active=observed&&acknowledged&&promoted&&control.activate(attached.lease,attached.cut);
        if(active){
          const request=(sequence,method,params,result)=>{
            const id='rac-conductor-'+attached.lease.epoch+'-'+sequence;
            return control.forward(attached.lease,JSON.stringify({id,method,params}),()=>undefined)
              &&control.observeNative(JSON.stringify({id,result}))!==undefined;
          };
          const thread='fixture-thread';
          const selected=request(1,'initialize',{clientInfo:{name:'fixture',version:'1'},capabilities:{experimentalApi:true}},{})
            &&control.forward(attached.lease,'{"method":"initialized"}',()=>undefined)
            &&request(2,'thread/start',{permissions:'rac-conductor',approvalPolicy:'never',contextRefreshSource:'rac.console'},{thread:{id:thread}});
          confirm=()=>selected&&head.confirmEffects(value.holder,peer,control.effectsAdmission(attached.lease,thread));
        }
        process.send({phase:'bound',ok:active});
      }catch{process.send({phase:'bound',ok:false});}
    });
    server.listen(value.path,()=>process.send({phase:'configured',racWriter}));
  }
  if(value.command==='confirm') process.send({phase:'confirmed',ok:confirm?.()===true});
  if (value.command==='run') {
    const ok=head.withNativeWrite(value.request,value.cut,()=>{
      process.send({phase:'in-enqueue'});
      if (value.barrier) {
        const end=Date.now()+7000;
        while (!existsSync(value.barrier)) {
          if (Date.now()>=end) throw new Error('fixture barrier expired');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
        }
      }
      writeFileSync(value.effect,'exact fixture enqueue',{flag:'a'});
      return undefined;
    });
    process.send({phase:'result',ok});
  }
});
process.send({phase:'ready'});
`;

// keep the real host subprocess separate from the rac writer
async function worker() {
  const module = new URL('../src/transports/codex-conductor-admission-head.ts', import.meta.url).href;
  const control = new URL('../src/transports/codex-conductor-holder-control.ts', import.meta.url).href;
  const peer = new URL('../src/transports/codex-conductor-control-socket.ts', import.meta.url).href;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', hostFixture, '--', module, control, peer],
    { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], serialization: 'advanced' });
  processes.push(child);
  let stderr = '';
  child.stderr?.on('data', (bytes: Buffer) => { stderr = (stderr + bytes.toString()).slice(-2048); });
  // accept only a bounded local fixture step, with explicit failures on early terminal
  const read = (phase: string) => new Promise<Record<string, unknown>>((resolve, reject) => {
    const done = () => { clearTimeout(timeout); child.off('message', message); child.off('exit', exit); };
    const message = (value: Record<string, unknown>) => {
      if (value.phase === phase) { done(); resolve(value); }
    };
    const exit = () => { done(); reject(new Error(`fixture host exited before ${phase}: ${stderr}`)); };
    const timeout = setTimeout(() => { done(); reject(new Error(`fixture host timed out: ${phase}`)); }, 9_000);
    child.on('message', message);
    child.once('exit', exit);
  });
  await read('ready');
  return { child, read };
}

// hold the exact directory flock in a different real process with a bounded fixture lifetime
async function otherProcessLock(directory: string, ms: number) {
  const script = "process.stdout.write('locked'); await new Promise(resolve => setTimeout(resolve, Number(process.argv[1])));";
  const child = spawn('/usr/bin/flock', ['--exclusive', '--no-fork', directory, process.execPath, '--input-type=module', '-e', script, String(ms)],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  processes.push(child);
  const gone = once(child, 'exit');
  await Promise.race([once(child.stdout!, 'data').then(([value]) => expect(String(value)).toBe('locked')),
    gone.then(() => { throw new Error('fixture lock process exited before acquisition'); })]);
  return { gone };
}

// bind the synthetic owner's prepared cold decision without storing its context
function preparedRefresh(message: CodexConductorNativeWrite): CodexConductorAdmissionBootRefresh {
  const observed = { threadId: selectedThread, sourceId: 'rac.console' as const, requestId: 51, windowId: 'window-one' };
  return { observed, prepared: { ...observed, generation: 'restore-one', checkpointSha256: sha('fixture verified checkpoint'),
    decisionSha256: sha('fixture prepared decision') }, reply: { requestId: 51, generation: 'restore-one', lineSha256: message.lineSha256 } };
}

describe('durable Codex Conductor admission head', () => {
  // no phase-specific host qualification crosses a concurrent release or spends a stale grant
  it('binds the inspected native write phase under the effect lock', async () => {
    const f = await fixture();
    f.ready();
    let enqueued = 0;
    // count exact synchronous enqueue attempts rather than trusting a returned status
    const enqueue = () => { enqueued++; return undefined; };
    const metadata = f.request(1, 'config/read');
    expect(f.host.withNativeWrite(metadata, lease.cut, enqueue, undefined, 'boot-selection')).toBe(false);
    expect(enqueued).toBe(0);
    const effect = f.request(2, 'turn/start');
    const granted = ok(f.grant(effect));
    expect(f.host.withNativeWrite(effect, lease.cut, enqueue, undefined, 'boot-selection')).toBe(false);
    expect(enqueued).toBe(0);
    expect(ok(f.rac.inspect())).toEqual(granted);
    expect(f.host.withNativeWrite(effect, lease.cut, enqueue, undefined, 'effects-released')).toBe(true);
    expect(enqueued).toBe(1);
  });

  // a valid earlier document is evidence to retain, never a new-generation write capability
  it('does not adopt or rewrite a correctly signed v2 head', async () => {
    const f = await fixture();
    const initial = ok(f.rac.initialize());
    const disk = JSON.parse(await readFile(f.file, 'utf8'));
    const { controller: _controller, ...legacy } = { ...disk.state, schema: 'rac-codex-conductor-admission-head/v2' };
    const mac = createHmac('sha256', f.opts.key).update('rac-conductor/admission-head/document/v1\0')
      .update(JSON.stringify(legacy)).digest('hex');
    const raw = JSON.stringify({ state: legacy, mac }) + '\n';
    await writeFile(f.file, raw);
    expect(f.makeRac().inspect()).toEqual(refused);
    expect(f.rac.initialize()).toEqual(refused);
    expect(f.rac.retire(initial.revision)).toEqual(refused);
    expect(await readFile(f.file, 'utf8')).toBe(raw);
  });

  // old heads do not contain a positive host-activated receipt, even when their prior signature is intact
  it('leaves a correctly signed v4 head untouched', async () => {
    const f = await fixture();
    ok(f.rac.initialize());
    const disk = JSON.parse(await readFile(f.file, 'utf8'));
    const { activeAnchor: _active, bootProposal: _proposal, ...legacy } = { ...disk.state, schema: 'rac-codex-conductor-admission-head/v4' };
    const mac = createHmac('sha256', f.opts.key).update('rac-conductor/admission-head/document/v4\0')
      .update(JSON.stringify(legacy)).digest('hex');
    const raw = JSON.stringify({ state: legacy, mac }) + '\n';
    await writeFile(f.file, raw);
    expect(f.makeRac().inspect()).toEqual(refused);
    expect(f.rac.initialize()).toEqual(refused);
    expect(await readFile(f.file, 'utf8')).toBe(raw);
  });

  // plain exact-line hashes expose low entropy choices even when their containing document is signed
  it('persists only a keyed scope-bound commitment for exact native reply bytes', async () => {
    const f = await fixture();
    f.ready();
    const message = f.request(7, null);
    const recorded = ok(f.grant(message));
    const raw = await readFile(f.file, 'utf8');
    expect(raw).not.toContain(message.lineSha256);
    expect(raw).not.toContain('lineSha256');
    expect(recorded.grants[0]).toHaveProperty('lineCommitment');
    expect(f.host.withNativeWrite({ ...message, lineSha256: 'e'.repeat(64) }, lease.cut, () => undefined)).toBe(false);
    expect(f.host.withNativeWrite(message, lease.cut, () => undefined)).toBe(true);
    expect(await readFile(f.file, 'utf8')).not.toContain(message.lineSha256);
  });

  // accept the same real place wire ids the configured project and bootstrap produce
  it('binds a bounded path-bearing Place ID without admitting control bytes', async () => {
    const f = await fixture();
    const state = f.ready();
    expect(state.scope.placeId).toBe('fixture-project:/fixture/real path');
    expect(() => f.makeRac({ ...f.opts, scope: { ...f.opts.scope, placeId: 'fixture-project:/bad\npath' } })).toThrow();
  });
  // a protected but occupied directory is not a fresh allocation
  it('never creates an allocation or adopts a marker, wrong key, or copied signed head', async () => {
    const f = await fixture();
    const marker = join(f.state, 'existing');
    await writeFile(marker, 'exact retained marker', { mode: 0o600 });
    expect(f.rac.initialize()).toEqual(refused);
    expect(await readFile(marker, 'utf8')).toBe('exact retained marker');
    await rm(marker);
    const initial = ok(f.rac.initialize());
    expect(initial.phase).toBe('boot-selection');
    expect(f.rac.initialize()).toEqual(refused);
    const raw = await readFile(f.file, 'utf8');
    expect(raw).not.toContain(f.opts.key.toString('hex'));
    expect(f.makeRac({ ...f.opts, key: randomBytes(32) }).inspect()).toEqual(refused);
    const backup = join(f.path, 'prior-head');
    await rename(f.file, backup);
    await copyFile(backup, f.file, constants.COPYFILE_EXCL);
    expect(await readFile(f.file, 'utf8')).toBe(raw);
    expect(f.rac.inspect()).toEqual(refused);
  });

  // no mode, symlink or detached path change can be opened as the same generation
  it('refuses aliased, substituted or hard-linked heads and never cleans them up', async () => {
    const f = await fixture();
    f.ready();
    const alias = join(f.path, 'alias');
    await symlink(f.state, alias);
    expect(() => f.makeRac({ ...f.opts, directory: { ...f.opts.directory, path: alias } })).toThrow();
    const hardlink = join(f.path, 'hardlink');
    await link(f.file, hardlink);
    expect(f.rac.inspect()).toEqual(refused);
    expect((await lstat(hardlink)).ino).toBe((await lstat(f.file)).ino);
    const moved = f.state + '.kept';
    await rename(f.state, moved);
    await mkdir(f.state, { mode: 0o700 });
    expect(f.rac.initialize()).toEqual(refused);
    expect(existsSync(join(moved, filename))).toBe(true);
  });

  // a staged crash outcome blocks use of even a valid, earlier committed head
  it.each(['boot', 'effects'])('refuses older signed state with a pending stage: %s', async phase => {
    const f = await fixture();
    ok(f.rac.initialize());
    const boot = f.bind();
    const effect = f.request();
    // create a valid admitted effect before simulating an interrupted update
    if (phase === 'effects') {
      ok(f.rac.releaseEffects(boot.revision, selectedThread));
      f.confirm();
      ok(f.grant(effect));
    }
    const old = ok(f.rac.inspect());
    const before = await readFile(f.file);
    const inode = (await lstat(f.file)).ino;
    const stage = join(f.state, '.admission-head.pending');
    await writeFile(stage, 'interrupted fixture stage', { flag: 'wx', mode: 0o600 });
    const stageInode = (await lstat(stage)).ino;
    let calls = 0;
    const enqueue = () => { calls++; return undefined; };
    const requests = phase === 'boot' ? [f.request(1, 'initialize'), f.request(2, 'thread/start'), f.request(3, 'config/read')]
      : [f.request(3, 'config/read'), effect];
    // no handshake, selection, metadata or previously admitted effect reaches native
    for (const request of requests) expect(f.host.withNativeWrite(request, lease.cut, enqueue)).toBe(false);
    expect(calls).toBe(0);
    expect(f.makeRac().inspect()).toEqual(refused);
    expect(f.rac.revoke(old.revision, lease)).toEqual(refused);
    expect(f.rac.retire(old.revision)).toEqual(refused);
    expect(await readFile(f.file)).toEqual(before);
    expect((await lstat(f.file)).ino).toBe(inode);
    expect(await readFile(stage, 'utf8')).toBe('interrupted fixture stage');
    expect((await lstat(stage)).ino).toBe(stageInode);
  });

  // a dangling stage name is still an unexpected entry, not a missing stage
  it('does not follow or remove a pending stage symlink', async () => {
    const f = await fixture();
    f.ready();
    const stage = join(f.state, '.admission-head.pending');
    await symlink('missing-stage-target', stage);
    expect(f.rac.inspect()).toEqual(refused);
    expect(await readlink(stage)).toBe('missing-stage-target');
  });

  // durable phase advancement is stricter than possessing a valid signing key
  it('checks rac birth, exact CAS, metadata-only boot and role/selection decisions', async () => {
    const f = await fixture();
    const initial = ok(f.rac.initialize());
    expect(() => f.makeRac({ ...f.opts, rac: { ...f.who, startTime: String(BigInt(f.who.startTime) + 1n) } })).toThrow();
    expect(f.rac.releaseEffects(0, selectedThread)).toEqual({ ok: false, reason: 'stale' });
    expect(f.rac.releaseEffects(initial.revision, selectedThread)).toEqual(refused);
    const boot = f.bind();
    let scripts = 0;
    const write = () => { scripts++; return undefined; };
    expect(f.host.withNativeWrite(f.request(), lease.cut, write)).toBe(false);
    expect(f.rac.recordBootRefreshDispatchUnknown(boot.revision, preparedRefresh(f.request(51, null)))).toEqual(refused);
    expect(f.host.withNativeWrite(f.request(2, 'config/read'), lease.cut + 1, write)).toBe(false);
    expect(f.host.withNativeWrite({ ...f.request(2, 'config/read'), lease: { epoch: 2 } }, lease.cut, write)).toBe(false);
    expect(f.host.withNativeWrite(f.request(2, 'config/read'), lease.cut, write)).toBe(true);
    expect(scripts).toBe(1);
    f.approved.selection = false;
    expect(f.rac.releaseEffects(boot.revision, selectedThread)).toEqual(refused);
    f.approved.selection = true;
    ok(f.rac.releaseEffects(boot.revision, selectedThread));
    const released = f.confirm();
    expect(f.grant(f.request(3, 'config/write'))).toEqual(refused);
    f.approved.dispatch = false;
    expect(f.grant(f.request())).toEqual(refused);
    f.approved.current = false;
    expect(ok(f.rac.revoke(released.revision, lease)).phase).toBe('held');
    expect(f.rac.releaseEffects(ok(f.rac.inspect()).revision, selectedThread)).toEqual(refused);
    expect(f.host.withNativeWrite(f.request(2, 'config/read'), lease.cut, write)).toBe(false);
    expect(scripts).toBe(1);
  });

  // committed exact grants survive failed physical enqueue but cannot be replayed
  it.each(['throw', 'repeat', 'late'])('spends first, holds failures and never retries: %s', async mode => {
    const f = await fixture();
    f.ready();
    const request = f.request();
    const dispatched = ok(f.grant(request));
    expect(dispatched.grants[0]?.status).toBe('dispatch-unknown');
    let calls = 0;
    const effect = () => {
      calls++;
      const current = JSON.parse(readFileSync(f.file, 'utf8'));
      expect(current.state.grants[0].status).toBe('spent');
      if (mode === 'throw') throw new Error('fixture write failure');
      if (mode === 'repeat') expect(f.host.withNativeWrite(request, lease.cut, effect as () => undefined)).toBe(false);
      return mode === 'late' ? Promise.resolve(undefined) : undefined;
    };
    expect(f.host.withNativeWrite({ ...request, lineSha256: 'e'.repeat(64) }, lease.cut, () => { calls++; return undefined; })).toBe(false);
    expect(calls).toBe(0);
    expect(f.host.withNativeWrite(request, lease.cut, effect as () => undefined)).toBe(false);
    expect(ok(f.rac.inspect())).toMatchObject({ phase: 'held', grants: [{ status: 'spent' }] });
    expect(f.host.withNativeWrite(request, lease.cut, () => { calls++; return undefined; })).toBe(false);
    expect(calls).toBe(1);
    expect(f.grant(request)).toEqual(refused);
  });

  // keep the original disposition even after reaching the hard capacity
  it('holds at bounded grant history without evicting pending or spent entries', async () => {
    const f = await fixture();
    f.ready();
    // retain both spent-without-result and not-yet-spent entries
    for (let i = 1; i <= 64; i++) {
      const message = f.request(i);
      ok(f.grant(message));
      // a host enqueue alone cannot make an entry eligible for pruning
      if (i % 2 === 0) expect(f.host.withNativeWrite(message, lease.cut, () => undefined)).toBe(true);
    }
    expect(f.grant(f.request(65))).toEqual({ ok: false, reason: 'capacity' });
    const held = ok(f.rac.inspect());
    expect(held.phase).toBe('held');
    expect(held.grants).toHaveLength(64);
    expect(held.grants.filter(grant => grant.status === 'dispatch-unknown')).toHaveLength(32);
    expect(held.grants.filter(grant => grant.status === 'spent')).toHaveLength(32);
  });

  // legitimate native results retire their grants without reopening the generation's replay floor
  it('reclaims over 64 spent requests while preserving request high-water across host reopen', async () => {
    const f = await fixture();
    f.ready();
    const c = settlementFixture(f);
    let first!: CodexConductorNativeWrite;
    // cross the original lifetime cap using actual correlated native acknowledgements
    for (let seq = 3; seq <= 72; seq++) {
      const request = c.send(seq, 'thread/name/set', { threadId: selectedThread, name: `Fixture ${seq}` }, line => {
        // retain the first exact frame to prove that pruning does not authorize replay
        if (seq === 3) first = c.capture(line);
        return c.writer(line);
      });
      const observation = c.observe({ id: request, result: {} });
      expect(observation?.settlement).toBeDefined();
      expect(c.host.settleNative(c.holder, observation!.settlement!)).toBe(true);
      expect(c.host.settleNative(c.holder, observation!.settlement!)).toBe(false);
    }
    const settled = ok(f.makeRac().inspect());
    expect(settled).toMatchObject({ phase: 'effects-released', grants: [], requestGrantHigh: 72 });
    expect(f.grant(first)).toEqual(refused);
    const reopened = f.makeHost();
    let replays = 0;
    expect(reopened.withNativeWrite(first, lease.cut, () => { replays++; return undefined; })).toBe(false);
    expect(replays).toBe(0);
    expect('settleNative' in f.rac).toBe(false);
  }, 20_000);

  // plain data, foreign controls and wrong holder births never become settlement authority
  it('requires the one-use native proof for the exact spent holder, lease and request', async () => {
    const f = await fixture();
    f.ready();
    const c = settlementFixture(f);
    const another = settlementFixture(f, false, true);
    const rename = c.send(3, 'thread/name/set', { threadId: selectedThread, name: 'First' }, c.writer);
    const second = another.send(3, 'thread/name/set', { threadId: selectedThread, name: 'First' });
    expect(c.observe({ id: 'rac-conductor-2-3', result: {} })?.settlement).toBeUndefined();
    expect(c.host.settleNative(c.holder, another.observe({ id: second, result: {} })!.settlement!)).toBe(false);
    const proof = c.observe({ id: rename, result: {} })!.settlement!;
    const native = c.holder.active.birth;
    const wrongBirth = { ...c.holder, active: { ...c.holder.active, birth: { ...native, startTime: String(BigInt(native.startTime) + 1n) } } };
    expect(c.host.settleNative(wrongBirth, proof)).toBe(false);
    expect(c.host.settleNative(c.holder, JSON.parse(JSON.stringify(proof)) as CodexConductorNativeSettlement)).toBe(false);
    f.detach();
    const rotation = f.observe(lease.cut + 4);
    expect(ok(f.rac.inspect()).grants).toHaveLength(1);
    // the later controller cannot move the old result to its own lease
    expect(c.host.settleNative(c.holder, proof)).toBe(true);
    expect(ok(f.rac.inspect())).toMatchObject({ lease: { epoch: rotation.lease.epoch, cut: rotation.cut }, requestGrantHigh: 0, grants: [] });
    expect(f.grant(f.request(3, 'thread/name/set'))).toEqual(refused);
  });

  // an authentic result cannot substitute for a different id, method or exact outbound bytes
  it('retains a spent grant if unrelated authentic native responses arrive', async () => {
    const f = await fixture();
    f.ready();
    const c = settlementFixture(f);
    const rename = c.send(3, 'thread/name/set', { threadId: selectedThread, name: 'Real outgoing bytes' }, line => {
      const frame = c.capture(line);
      const mismatched = { ...frame, lineSha256: sha(line + ' ') };
      ok(f.grant(mismatched));
      expect(c.host.withNativeWrite(mismatched, lease.cut, () => undefined)).toBe(true);
      return undefined;
    });
    const authentic = c.observe({ id: rename, result: {} })!;
    expect(c.host.settleNative(c.holder, authentic.settlement!)).toBe(false);
    const another = c.send(4, 'thread/name/set', { threadId: selectedThread, name: 'Unrelated request' });
    const unrelated = c.observe({ id: another, result: {} })!;
    expect(c.host.settleNative(c.holder, unrelated.settlement!)).toBe(false);
    expect(ok(f.rac.inspect())).toMatchObject({ grants: [{ method: 'thread/name/set', id: rename, status: 'spent' }] });
  });

  // valid stdout settlement may wait briefly for a separate process's synchronous fsync
  it.each([{ duration: 200, allowed: true }, { duration: 900, allowed: false }])(
    'waits only within the native settlement lock budget: $duration ms',
    async ({ duration, allowed }) => {
      const f = await fixture();
      f.ready();
      const c = settlementFixture(f);
      let writes = 0;
      const rename = c.send(3, 'thread/name/set', { threadId: selectedThread, name: 'Contended result' }, line => {
        writes++;
        return c.writer(line);
      });
      const observed = c.observe({ id: rename, result: {} })!;
      const held = await otherProcessLock(f.state, duration);
      expect(f.rac.inspect()).toEqual({ ok: false, reason: 'busy' });
      expect(c.host.settleNative(c.holder, observed.settlement!)).toBe(allowed);
      // the runtime can hold on timeout without dropping any durable uncertain evidence
      if (!allowed) expect(f.rac.inspect()).toEqual({ ok: false, reason: 'busy' });
      await held.gone;
      const current = ok(f.rac.inspect());
      expect(current.grants).toHaveLength(allowed ? 0 : 1);
      expect(current.nativeSettlementFrame).toBe(allowed ? observed.frame.sequence : 0);
      expect(writes).toBe(1);
      // do not consume the same proof twice after a successful settlement
      if (allowed) expect(c.host.settleNative(c.holder, observed.settlement!)).toBe(false);
      else expect(current.grants[0]).toMatchObject({ id: rename, status: 'spent' });
    },
  );

  // only authoritative native resolution retires a spent callback grant
  it('retains the bounded callback window without imposing an ordered numeric callback floor', async () => {
    const f = await fixture();
    f.ready();
    const c = settlementFixture(f);
    const turn = { id: 'fixture-turn', status: 'inProgress' };
    const run = c.send(3, 'turn/start', { threadId: selectedThread, input: [{ type: 'text', text: 'fixture' }] }, c.writer);
    const turnResult = c.observe({ id: run, result: { turn } })!;
    expect(c.host.settleNative(c.holder, turnResult.settlement!)).toBe(true);
    let oldest!: CodexConductorNativeWrite;
    // accept actual native requests even when their ids arrive out of order
    for (const id of [10, 142, 141]) {
      const request = c.observe({ id, method: 'item/tool/call', params: {
        threadId: selectedThread, turnId: turn.id, callId: `call-${id}`, tool: 'report', arguments: {},
      } })!.request!;
      const claim = c.control.claimCallback(c.attached.lease, request)!;
      expect(c.control.reply(c.attached.lease, claim, { success: true, contentItems: [{ type: 'inputText', text: 'fixture' }] }, line => {
        // retain the exact old callback frame for replay attempts
        if (id === 10) oldest = c.capture(line);
        return c.writer(line);
      })).toBe(true);
      expect(c.observe({ method: 'warning', params: { requestId: id } })?.settlement).toBeUndefined();
      expect(ok(f.rac.inspect()).grants).toMatchObject([{ id, status: 'spent' }]);
      const resolved = c.observe({ method: 'item/completed', params: { threadId: selectedThread, turnId: turn.id,
        item: { type: 'dynamicToolCall', id: `call-${id}`, namespace: null, tool: 'report', arguments: {}, status: 'completed', success: true } } })!;
      expect(c.host.settleNative(c.holder, resolved.settlement!)).toBe(true);
      expect(c.control.claimCallback(c.attached.lease, request)).toBeUndefined();
      // tombstoned callback ids cannot manufacture a fresh admission
      expect(f.grant(f.request(id, null))).toEqual(refused);
    }
    expect(ok(f.rac.inspect())).toMatchObject({ settledCallbacks: { highId: 142, ids: [141, 142] }, grants: [] });
    expect(c.host.withNativeWrite(oldest, lease.cut, () => { throw new Error('replayed oldest reply'); })).toBe(false);
    expect(c.observe({ id: 10, method: 'item/tool/call', params: {
      threadId: selectedThread, turnId: turn.id, callId: 'replayed-call', tool: 'report', arguments: {},
    } })).toBeUndefined();
  });

  // a resolved question is correlated only after its actual complete reply was attempted
  it('prunes an attempted question only on the same native thread and request id', async () => {
    const f = await fixture();
    f.ready();
    const c = settlementFixture(f);
    const turn = { id: 'question-turn', status: 'inProgress' };
    const run = c.send(3, 'turn/start', { threadId: selectedThread, input: [{ type: 'text', text: 'question fixture' }] }, c.writer);
    expect(c.host.settleNative(c.holder, c.observe({ id: run, result: { turn } })!.settlement!)).toBe(true);
    const request = c.observe({ id: 29, method: 'item/tool/requestUserInput', params: {
      threadId: selectedThread, turnId: turn.id, itemId: 'question-item', isBlocking: true,
      questions: [{ id: 'choice', header: 'Choose', question: 'Pick one', options: [{ label: 'Fixture', description: 'Synthetic' }] }],
    } })!.request!;
    const claim = c.control.claimCallback(c.attached.lease, request)!;
    expect(c.control.replyToQuestion(c.attached.lease, claim, { answers: { choice: { answers: ['Fixture'] } } }, () => true, c.writer)).toBe(true);
    expect(c.observe({ method: 'serverRequest/resolved', params: { threadId: 'wrong', requestId: 29 } })?.settlement).toBeUndefined();
    expect(c.observe({ method: 'serverRequest/resolved', params: { threadId: selectedThread, requestId: 30 } })?.settlement).toBeUndefined();
    expect(ok(f.rac.inspect()).grants).toMatchObject([{ id: 29, status: 'spent' }]);
    const resolved = c.observe({ method: 'serverRequest/resolved', params: { threadId: selectedThread, requestId: 29 } })!;
    expect(c.host.settleNative(c.holder, resolved.settlement!)).toBe(true);
    expect(ok(f.rac.inspect())).toMatchObject({ grants: [], settledCallbacks: { highId: 29, ids: [29] } });
  });

  // valid native results do not prune unknown dispatch or pinned compaction
  it('retains unknown dispatch and compact through ordinary native outcomes', async () => {
    const f = await fixture();
    f.ready();
    const c = settlementFixture(f);
    const rename = c.send(3, 'thread/name/set', { threadId: selectedThread, name: 'Unproved send' }, line => {
      ok(f.grant(c.capture(line)));
      return undefined;
    });
    expect(c.host.settleNative(c.holder, c.observe({ id: rename, result: {} })!.settlement!)).toBe(false);
    const compact = c.send(4, 'thread/compact/start', { threadId: selectedThread }, c.writer);
    expect(c.observe({ id: compact, result: {} })?.settlement).toBeUndefined();
    expect(ok(f.rac.inspect()).grants).toMatchObject([
      { id: rename, status: 'dispatch-unknown' }, { id: compact, status: 'spent' },
    ]);
  });

  // ordinary context refresh and compact grants become reusable capacity only after their independent native barriers
  it('supports more than 64 complete manual compactions without pruning on ordinary acknowledgements', async () => {
    const f = await fixture();
    f.ready();
    const c = settlementFixture(f);
    // exercise the actual native control through more than a lifetime cap of successful manual compactions
    for (let seq = 3; seq <= 67; seq++) {
      const compact = c.send(seq, 'thread/compact/start', { threadId: selectedThread }, c.writer);
      const turn = { id: `fixture-compact-${seq}`, status: 'inProgress' };
      const ackFirst = seq % 2 === 0;
      // raw acknowledgement alone must leave the compact grant spent
      if (ackFirst) expect(c.observe({ id: compact, result: {} })?.settlement).toBeUndefined();
      expect(c.observe({ method: 'turn/started', params: { threadId: selectedThread, turn } })).toBeDefined();
      expect(c.observe({ method: 'item/completed', params: { threadId: selectedThread, turnId: turn.id,
        item: { id: `compact-item-${seq}`, type: 'contextCompaction' } } })).toBeDefined();
      const window = { threadId: selectedThread, turnId: turn.id, sourceId: 'rac.console', windowId: `fixture-window-${seq}` };
      const request = c.observe({ id: seq, method: 'thread/contextRefresh/request', params: window })!.request!;
      const result = { generation: `fixture-generation-${seq}`, context: { kind: 'application', value: 'bounded fixture context' } };
      expect(c.control.reply(c.attached.lease, c.control.claimCallback(c.attached.lease, request)!, result, c.writer)).toBe(true);
      expect(c.observe({ method: 'serverRequest/resolved', params: { threadId: selectedThread, requestId: seq } })?.settlement).toBeUndefined();
      expect(ok(f.rac.inspect()).grants).toMatchObject([{ id: compact, status: 'spent' }, { id: seq, status: 'spent' }]);
      const applied = c.observe({ method: 'thread/contextRefresh/applied', params: { ...window, requestId: seq, generation: result.generation } })!;
      expect(c.host.settleNative(c.holder, applied.settlement!)).toBe(true);
      expect(ok(f.rac.inspect()).grants).toMatchObject([{ id: compact, status: 'spent' }]);
      const terminal = c.observe({ method: 'turn/completed', params: { threadId: selectedThread, turn: { ...turn, status: 'completed' } } })!;
      // the last independently observed component can be either the terminal or the exact rpc acknowledgement
      if (!ackFirst) expect(terminal.settlement).toBeUndefined();
      const completed = ackFirst ? terminal : c.observe({ id: compact, result: {} })!;
      expect(c.host.settleNative(c.holder, completed.settlement!)).toBe(true);
    }
    expect(ok(f.rac.inspect())).toMatchObject({ phase: 'effects-released', requestGrantHigh: 67, grants: [] });
    expect(f.grant(f.request(3, 'thread/compact/start'))).toEqual(refused);
    expect(f.grant(f.request(67, null))).toEqual(refused);
  }, 25_000);

  // a cold restore's special durable row is not interchangeable with a normal applied refresh grant
  it('pins cold restoration despite a noncold proof for the same callback and exact bytes', async () => {
    const f = await fixture({ method: 'thread/resume', threadId: selectedThread }, true);
    const boot = f.ready();
    const c = settlementFixture(f);
    const turn = { id: 'warm-fixture-turn', status: 'inProgress' };
    const prompt = c.send(3, 'turn/start', { threadId: selectedThread, input: [{ type: 'text', text: 'fixture' }] });
    expect(c.observe({ id: prompt, result: { turn } })).toBeDefined();
    const window = { threadId: selectedThread, turnId: turn.id, sourceId: 'rac.console', windowId: 'window-one' };
    const request = c.observe({ id: 51, method: 'thread/contextRefresh/request', params: window })!.request!;
    const result = { generation: 'restore-one', context: { kind: 'application', value: 'fixture context' } };
    expect(c.control.reply(c.attached.lease, c.control.claimCallback(c.attached.lease, request)!, result, line => {
      const message = c.capture(line);
      ok(f.rac.recordBootRefreshDispatchUnknown(boot.revision, preparedRefresh(message)));
      expect(c.host.withNativeWrite(message, lease.cut, () => undefined)).toBe(true);
      return undefined;
    })).toBe(true);
    ok(f.rac.releaseEffects(ok(f.rac.inspect()).revision, selectedThread));
    const applied = c.observe({ method: 'thread/contextRefresh/applied', params: { ...window, requestId: 51, generation: result.generation } })!;
    expect(applied.settlement).toBeDefined();
    expect(c.host.settleNative(c.holder, applied.settlement!)).toBe(false);
    expect(ok(f.rac.inspect()).grants).toMatchObject([{ id: 51, status: 'spent', refresh: { requestId: 51, generation: 'restore-one' } }]);
  });

  // allow only the control's canonical pre-write refresh error after durably holding the role
  it.each([{ cold: true, uncertain: false }, { cold: false, uncertain: true }])(
    'writes an exact refresh refusal only after irreversible hold (cold=$cold uncertain=$uncertain)',
    async ({ cold, uncertain }) => {
      const f = await fixture(cold ? { method: 'thread/resume', threadId: selectedThread } : scope.selection);
      f.ready();
      const c = settlementFixture(f, cold);
      const turnId = 'fixture-refused-turn';
      // a live refresh belongs to an actual started native turn
      if (!cold) {
        const prompt = c.send(3, 'turn/start', { threadId: selectedThread, input: [{ type: 'text', text: 'fixture' }] }, c.writer);
        const response = c.observe({ id: prompt, result: { turn: { id: turnId, status: 'inProgress' } } })!;
        expect(c.host.settleNative(c.holder, response.settlement!)).toBe(true);
      }
      const id = 51;
      const params = { threadId: selectedThread, turnId: cold ? null : turnId, sourceId: 'rac.console', windowId: 'window-one',
        ...(cold ? { reason: 'resume' } : {}) };
      const request = c.observe({ id, method: 'thread/contextRefresh/request', params })!.request!;
      const claim = c.control.claimCallback(c.attached.lease, request)!;
      let bytes = 0;
      let wireRefusal!: CodexConductorNativeWrite;
      expect(c.control.refuseRefresh(c.attached.lease, claim, line => {
        wireRefusal = c.capture(line);
        expect(line).toBe(JSON.stringify({ id, error: { code: -32000, message: 'Conductor context refresh unavailable' } }));
        // these exact alternate frames must never inherit the refusal's narrow authority
        for (const wrong of [
          { id, error: { code: -32000, message: 'foreign error' } },
          { id, error: { code: -32001, message: 'Conductor context refresh unavailable' } },
          { id, result: { answers: { choice: { answers: ['synthetic'] } } } },
          { id, result: { success: false, contentItems: [{ type: 'inputText', text: 'synthetic' }] } },
        ]) expect(c.host.withNativeWrite({ ...wireRefusal, lineSha256: sha(JSON.stringify(wrong)) }, lease.cut,
          () => { bytes++; return undefined; })).toBe(false);
        const written = c.host.withNativeWrite(wireRefusal, lease.cut, () => {
          const onDisk = JSON.parse(readFileSync(f.file, 'utf8'));
          expect(onDisk.state).toMatchObject({ phase: 'held', grants: [] });
          expect(onDisk.state.selected === null).toBe(cold);
          bytes++;
          // a lost pipe after the checked enqueue cannot reopen this head
          if (uncertain) throw new Error('fixture lost native writer after held');
          return undefined;
        });
        expect(written).toBe(!uncertain);
        // the actual holder callback observes uncertainty rather than inventing a successful write
        if (!written) throw new Error('fixture refused the uncertain native write');
        return undefined;
      })).toBe(!uncertain);
      expect(ok(f.rac.inspect())).toMatchObject({ phase: 'held', grants: [] });
      expect(c.host.withNativeWrite(wireRefusal, lease.cut, () => { bytes++; return undefined; })).toBe(false);
      expect(c.host.withNativeWrite(f.request(10, 'config/read'), lease.cut, () => { bytes++; return undefined; })).toBe(false);
      expect(f.rac.releaseEffects(ok(f.rac.inspect()).revision, selectedThread)).toEqual(refused);
      expect(bytes).toBe(1);
    },
  );

  // the known refusal never replaces an admitted callback whose outcome may already be in flight
  it('does not use a fixed refresh refusal to supersede an existing exact callback grant', async () => {
    const f = await fixture();
    f.ready();
    const reply = f.request(18, null);
    ok(f.grant(reply));
    const negative = { ...reply, lineSha256: sha(JSON.stringify({ id: 18, error: { code: -32000, message: 'Conductor context refresh unavailable' } })) };
    const writes: string[] = [];
    // a preexisting uncertain reply cannot be reclassified as a known refusal
    expect(f.host.withNativeWrite(negative, lease.cut, () => { writes.push('refusal'); return undefined; })).toBe(false);
    expect(ok(f.rac.inspect())).toMatchObject({ phase: 'effects-released', grants: [{ id: 18, status: 'dispatch-unknown' }] });
    expect(f.host.withNativeWrite(reply, lease.cut, () => { writes.push('admitted'); return undefined; })).toBe(true);
    expect(f.host.withNativeWrite(negative, lease.cut, () => { writes.push('refusal'); return undefined; })).toBe(false);
    expect(ok(f.rac.inspect())).toMatchObject({ phase: 'effects-released', grants: [{ id: 18, status: 'spent' }] });
    expect(writes).toEqual(['admitted']);
  });

  // exact cold callbacks may wait for short independent host receipt transactions
  it.each(['inspect', 'grant'] as const)('waits for a cold %s without replaying an effect', async operation => {
    const f = await fixture({ method: 'thread/resume', threadId: selectedThread });
    const boot = f.ready();
    const message = f.request(51, null);
    const held = await otherProcessLock(f.state, 200);
    expect(f.rac.inspect()).toEqual({ ok: false, reason: 'busy' });
    // both admission points use fresh state after the same bounded host lock
    const found = operation === 'inspect' ? f.rac.inspect('cold-refresh')
      : f.rac.recordBootRefreshDispatchUnknown(boot.revision, preparedRefresh(message));
    const state = ok(found);
    await held.gone;
    expect(state.phase).toBe('boot-selection');
    // read-only waiting never creates a grant or advances a revision
    if (operation === 'inspect') {
      expect(state.revision).toBe(boot.revision);
      expect(state.grants).toEqual([]);
    } else {
      let writes = 0;
      // the exact grant still permits only one physical enqueue
      const enqueue = () => { writes += 1; return undefined; };
      expect(f.host.withNativeWrite(message, lease.cut, enqueue)).toBe(true);
      expect(f.host.withNativeWrite(message, lease.cut, enqueue)).toBe(false);
      expect(writes).toBe(1);
    }
  });

  // longer contention remains a refusal rather than an unbounded or repeated effect
  it.each(['inspect', 'grant'] as const)('bounds a cold %s when a host lock does not release promptly', async operation => {
    const f = await fixture({ method: 'thread/resume', threadId: selectedThread });
    const boot = f.ready();
    const held = await otherProcessLock(f.state, 800);
    // neither bounded admission path may manufacture a result while locked
    const found = operation === 'inspect' ? f.rac.inspect('cold-refresh')
      : f.rac.recordBootRefreshDispatchUnknown(boot.revision, preparedRefresh(f.request(51, null)));
    expect(found).toEqual({ ok: false, reason: 'busy' });
    await held.gone;
    expect(ok(f.rac.inspect())).toMatchObject({ revision: boot.revision, grants: [] });
  });

  // waiting cannot renew an old revision or a revoked caller's authority
  it.each(['revision', 'authority'] as const)('rechecks cold admission %s after lock acquisition', async drift => {
    const f = await fixture({ method: 'thread/resume', threadId: selectedThread });
    const boot = f.ready();
    // retire the exact prior revision or revoke the configured local caller
    if (drift === 'revision') ok(f.rac.revoke(boot.revision, lease));
    else f.approved.current = false;
    const held = await otherProcessLock(f.state, 200);
    expect(f.rac.recordBootRefreshDispatchUnknown(boot.revision, preparedRefresh(f.request(51, null))))
      .toEqual({ ok: false, reason: drift === 'revision' ? 'stale' : 'refused' });
    await held.gone;
    expect(ok(f.rac.inspect()).grants).toEqual([]);
  });

  // one cold reply is a boot restoration decision, not a native applied receipt
  it('binds exact cold refresh source, thread, window, generation, id and serialized reply', async () => {
    const f = await fixture({ method: 'thread/resume', threadId: selectedThread });
    const boot = f.ready();
    const message = f.request(51, null);
    const input = preparedRefresh(message);
    const { observed } = input;
    const record = (value: CodexConductorAdmissionBootRefresh) => f.rac.recordBootRefreshDispatchUnknown(boot.revision, value);
    expect(record({ ...input, observed: { ...observed, sourceId: 'not.rac.console' as 'rac.console' } })).toEqual(refused);
    expect(record({ ...input, prepared: { ...input.prepared, threadId: 'other-thread' } })).toEqual(refused);
    expect(record({ ...input, observed: { ...observed, windowId: 'other-window' } })).toEqual(refused);
    expect(record({ ...input, reply: { ...input.reply, generation: 'other-generation' } })).toEqual(refused);
    expect(record({ ...input, reply: { ...input.reply, requestId: 52 } })).toEqual(refused);
    expect(f.rac.releaseEffects(boot.revision, selectedThread)).toEqual(refused);
    expect(f.grant(message)).toEqual(refused);
    const prepared = ok(record(input));
    expect(prepared.phase).toBe('boot-selection');
    let calls = 0;
    const enqueue = () => { calls++; return undefined; };
    expect(f.host.withNativeWrite({ ...message, id: 52 }, lease.cut, enqueue)).toBe(false);
    expect(f.host.withNativeWrite({ ...message, lineSha256: 'e'.repeat(64) }, lease.cut, enqueue)).toBe(false);
    expect(f.host.withNativeWrite(message, lease.cut + 1, enqueue)).toBe(false);
    expect(f.host.withNativeWrite(message, lease.cut, enqueue)).toBe(true);
    expect(f.host.withNativeWrite(message, lease.cut, enqueue)).toBe(false);
    expect(calls).toBe(1);
    const spent = ok(f.rac.inspect());
    expect(spent).toMatchObject({ phase: 'boot-selection', selected: null, grants: [{ status: 'spent' }] });
    expect(f.rac.recordBootRefreshDispatchUnknown(spent.revision, input)).toEqual(refused);
    f.approved.selection = false;
    expect(f.rac.releaseEffects(spent.revision, selectedThread)).toEqual(refused);
    f.approved.selection = true;
    expect(ok(f.rac.releaseEffects(spent.revision, selectedThread))).toMatchObject({ phase: 'effects-released', selected: { threadId: selectedThread } });
  });

  // an epoch/cut rotation invalidates old grants even when the holder remains physically identical
  it('refuses stale grants, altered descriptor bindings and another rac birth', async () => {
    const f = await fixture();
    f.ready();
    const request = f.request();
    ok(f.grant(request));
    f.detach();
    const observed = f.observe();
    const nextLease = { epoch: observed.lease.epoch, cut: observed.cut };
    let effects = 0;
    const enqueue = () => { effects++; return undefined; };
    expect(f.host.withNativeWrite(request, lease.cut, enqueue)).toBe(false);
    expect(f.host.withNativeWrite({ ...request, lease: { epoch: nextLease.epoch } }, nextLease.cut, enqueue)).toBe(false);
    const metadata = { ...f.request(2, 'thread/read'), lease: { epoch: nextLease.epoch }, id: 'rac-conductor-2-2' };
    const otherDescriptor = f.makeHost({ ...f.opts, scope: { ...f.opts.scope, descriptorSha256: '9'.repeat(64) } });
    const otherWriter = f.makeHost({ ...f.opts, rac: { ...f.who, startTime: String(BigInt(f.who.startTime) + 1n) } });
    expect(otherDescriptor.withNativeWrite(metadata, nextLease.cut, enqueue)).toBe(false);
    expect(otherWriter.withNativeWrite(metadata, nextLease.cut, enqueue)).toBe(false);
    expect(effects).toBe(0);
    // even listed metadata needs the exact one-use control proof while inactive
    expect(f.host.withNativeWrite(metadata, nextLease.cut, enqueue)).toBe(false);
    expect(effects).toBe(0);
    expect(f.control.acknowledge(observed.lease, observed.cut)).toBe(true);
    const activation = f.control.activationAdmission(observed.lease, observed.cut)!;
    expect(activation).toBeDefined();
    // a reconciled native cut is insufficient while a durable old effect remains unknown
    expect(f.host.activateController(f.holder(), f.peer, activation)).toBe(false);
    expect(ok(f.rac.inspect()).grants).toMatchObject([{ status: 'dispatch-unknown', lease }]);
  });

  // an observer can issue only the canonical validated metadata frame during its physical writer callback
  it('binds observer reads to exact bytes and consumes their local proof once', async () => {
    const f = await fixture();
    f.ready();
    const c = settlementFixture(f);
    f.detach();
    const observer = f.observe(2);
    const lease = observer.lease;
    let writes = 0;
    let retained: CodexConductorControlAdmission | undefined;
    let exact!: CodexConductorNativeWrite;
    const writer = () => { writes++; return undefined; };
    const send = (sequence: number, method: string, params: unknown, use: (proof?: CodexConductorControlAdmission) => void) => {
      const id = codexConductorRequestId(lease, sequence);
      return c.control.forward(lease, JSON.stringify({ id, method, params }), (line, proof) => {
        exact = { holder: f.holder(), lease, method, id, lineSha256: sha(line) };
        use(proof);
        return undefined;
      });
    };
    // canonical parameters on these methods still do not qualify as observer-only reads
    for (const [method, params] of [
      ['account/read', { refreshToken: false }],
      ['account/read', undefined],
      ['model/list', {}],
      ['config/read', { includeLayers: false }],
      ['experimentalFeature/list', { threadId: selectedThread }],
      ['thread/read', { threadId: selectedThread, includeTurns: true }],
    ] as const) {
      expect(send(1, method, params, () => { throw new Error('unreviewed read escaped'); })).toBe(false);
      const frame = { holder: f.holder(), lease, method, id: codexConductorRequestId(lease, 1), lineSha256: sha(JSON.stringify({ method, params })) };
      expect(f.host.withNativeWrite(frame, observer.cut, writer)).toBe(false);
    }
    expect(writes).toBe(0);
    const params = { threadId: selectedThread, includeTurns: false };
    expect(send(1, 'thread/read', params, proof => {
      expect(proof).toBeDefined();
      expect(f.host.withNativeWrite(exact, undefined, writer, {} as CodexConductorControlAdmission)).toBe(false);
      expect(f.host.withNativeWrite({ ...exact, lineSha256: 'f'.repeat(64) }, undefined, writer, proof)).toBe(false);
      expect(f.host.withNativeWrite(exact, undefined, writer, proof)).toBe(false);
    })).toBe(true);
    expect(send(2, 'thread/read', params, proof => { retained = proof; })).toBe(true);
    expect(f.host.withNativeWrite(exact, undefined, writer, retained)).toBe(false);
    expect(send(3, 'thread/read', params, proof => {
      expect(f.host.withNativeWrite(exact, undefined, writer, proof)).toBe(true);
      expect(f.host.withNativeWrite(exact, undefined, writer, proof)).toBe(false);
    })).toBe(true);
    expect(writes).toBe(1);
    expect(ok(f.rac.inspect())).toMatchObject({ controller: 'observer', grants: [] });
  });

  // a failed cold enqueue preserves its exact unknown, never a second callback or a release
  it('holds a failed cold refresh after spending its one-use grant', async () => {
    const f = await fixture({ method: 'thread/resume', threadId: selectedThread });
    const boot = f.ready();
    const message = f.request(51, null);
    const input = preparedRefresh(message);
    ok(f.rac.recordBootRefreshDispatchUnknown(boot.revision, input));
    let writes = 0;
    const fail = (): never => { writes++; throw new Error('fixture lost restoration transport'); };
    expect(f.host.withNativeWrite(message, lease.cut, fail)).toBe(false);
    const held = ok(f.rac.inspect());
    expect(held).toMatchObject({ phase: 'held', selected: null, grants: [{ status: 'spent', refresh: { requestId: 51 } }] });
    expect(f.host.withNativeWrite(message, lease.cut, fail)).toBe(false);
    expect(f.rac.recordBootRefreshDispatchUnknown(held.revision, input)).toEqual(refused);
    expect(f.rac.releaseEffects(held.revision, selectedThread)).toEqual(refused);
    expect(writes).toBe(1);
  });

  // metadata and effects remain denied while a different open description owns the directory
  it('cannot write through a contended fd or a mismatched lease/holder', async () => {
    const f = await fixture();
    f.ready();
    const message = f.request();
    ok(f.grant(message));
    const fd = openSync(f.state, constants.O_RDONLY | constants.O_DIRECTORY);
    let calls = 0;
    const enqueue = () => { calls++; return undefined; };
    try {
      const locked = spawnSync('/usr/bin/flock', ['--exclusive', '--nonblock', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
      expect(locked.status).toBe(0);
      expect(f.host.withNativeWrite(message, lease.cut, enqueue)).toBe(false);
      expect(f.rac.inspect()).toEqual({ ok: false, reason: 'busy' });
      expect(calls).toBe(0);
    } finally { closeSync(fd); }
    expect(f.host.withNativeWrite({ ...message, holder: { ...message.holder, socket: { dev: '2', ino: '1' } } }, lease.cut, enqueue)).toBe(false);
    expect(f.host.withNativeWrite(message, lease.cut, enqueue)).toBe(true);
    expect(calls).toBe(1);
  });

  // the actual rac and host run in different processes during the contested write
  it('serializes a real rac revocation with the actual host enqueue', async () => {
    const f = await fixture();
    const w = await worker();
    const owner = actualBirth(w.child.pid!, f.who.bootId);
    const message = f.request(1, 'turn/start', owner);
    ok(f.rac.initialize());
    const configured = w.read('configured');
    const path = join(f.path, 'worker-peer.sock');
    w.child.send({ command: 'configure', options: f.opts, path, holder: message.holder, cut: lease.cut });
    expect(await configured).toMatchObject({ racWriter: false });
    const bound = w.read('bound');
    sockets.push(connect(path));
    expect(await bound).toMatchObject({ ok: true });
    ok(f.rac.releaseEffects(ok(f.rac.inspect()).revision, selectedThread));
    const confirmed = w.read('confirmed');
    w.child.send({ command: 'confirm' });
    expect(await confirmed).toMatchObject({ ok: true });
    const granted = ok(f.grant(message));
    const entered = w.read('in-enqueue');
    const finished = w.read('result');
    const barrier = join(f.path, 'allow-enqueue');
    const effect = join(f.path, 'effect');
    w.child.send({ command: 'run', request: message, cut: lease.cut, barrier, effect });
    await entered;
    expect(existsSync(effect)).toBe(false);
    expect(f.rac.revoke(granted.revision, lease)).toEqual({ ok: false, reason: 'busy' });
    await writeFile(barrier, 'fixture release', { flag: 'wx' });
    expect(await finished).toMatchObject({ ok: true });
    expect(await readFile(effect, 'utf8')).toBe('exact fixture enqueue');
    const spent = ok(f.rac.inspect());
    expect(spent.grants[0]?.status).toBe('spent');
    expect(f.rac.revoke(granted.revision, lease)).toEqual({ ok: false, reason: 'stale' });
    expect(ok(f.rac.revoke(spent.revision, lease)).phase).toBe('held');
    const blocked = w.read('result');
    w.child.send({ command: 'run', request: message, cut: lease.cut, effect });
    expect(await blocked).toMatchObject({ ok: false });
    expect(await readFile(effect, 'utf8')).toBe('exact fixture enqueue');
  }, 20_000);

  // kill only the exact fixture host after durable spending and before its effect
  it('retains unknown after process death and never adopts the old writer on restart', async () => {
    const f = await fixture();
    const w = await worker();
    const owner = actualBirth(w.child.pid!, f.who.bootId);
    const message = f.request(1, 'turn/start', owner);
    ok(f.rac.initialize());
    const configured = w.read('configured');
    const path = join(f.path, 'worker-peer.sock');
    w.child.send({ command: 'configure', options: f.opts, path, holder: message.holder, cut: lease.cut });
    await configured;
    const bound = w.read('bound');
    sockets.push(connect(path));
    expect(await bound).toMatchObject({ ok: true });
    ok(f.rac.releaseEffects(ok(f.rac.inspect()).revision, selectedThread));
    const confirmed = w.read('confirmed');
    w.child.send({ command: 'confirm' });
    expect(await confirmed).toMatchObject({ ok: true });
    ok(f.grant(message));
    const entered = w.read('in-enqueue');
    const effect = join(f.path, 'effect');
    w.child.send({ command: 'run', request: message, cut: lease.cut, barrier: join(f.path, 'never'), effect });
    await entered;
    const gone = once(w.child, 'exit');
    w.child.kill('SIGKILL');
    await gone;
    expect(existsSync(effect)).toBe(false);
    const reopened = f.makeRac();
    const spent = ok(reopened.inspect());
    expect(spent).toMatchObject({ grants: [{ status: 'spent' }] });
    const successor = await worker();
    const ready = successor.read('configured');
    successor.child.send({ command: 'configure', options: f.opts, path: join(f.path, 'successor-peer.sock'), holder: message.holder, cut: lease.cut });
    await ready;
    const result = successor.read('result');
    successor.child.send({ command: 'run', request: message, cut: lease.cut, effect });
    expect(await result).toMatchObject({ ok: false });
    expect(ok(reopened.retire(spent.revision))).toMatchObject({ phase: 'retiring', grants: [{ status: 'spent' }] });
    expect(existsSync(effect)).toBe(false);
  }, 20_000);
});
