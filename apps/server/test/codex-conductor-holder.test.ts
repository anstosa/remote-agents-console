import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { codexConductorCatalogFingerprint, startCodexConductorHostHolder, verifyCodexConductorUnreleasedStartup,
  type CodexConductorHostHolder, type CodexConductorHostHolderOptions, type CodexConductorNativeWrite } from '../src/transports/codex-conductor-holder.js';
import { codexConductorControllerMac, codexConductorRequestId, type CodexConductorChallenge } from '../src/transports/codex-conductor-holder-control.js';
import { captureCodexConductorPeer, snapshotCodexConductorSocket } from '../src/transports/codex-conductor-peer.js';
import { snapshotCodexConductorHostSelf } from '../src/transports/codex-conductor-host-self.js';
import { isObject } from '../src/transports/structured.js';
import * as containment from '../src/transports/codex-conductor-containment.js';
import * as controlSockets from '../src/transports/codex-conductor-control-socket.js';

const key = Buffer.alloc(32, 17);
const threadId = 'fixture-thread';
const turnId = 'fixture-turn';
const question = { id: 71, method: 'item/tool/requestUserInput', params: {
  threadId, turnId, itemId: 'fixture-item', isBlocking: true, questions: [{ id: 'q', header: 'Choose', question: 'Choose one?', options: [{ label: 'A', description: 'First' }, { label: 'B', description: 'Second' }] }],
} };
const refresh = { id: 42, method: 'thread/contextRefresh/request', params: {
  threadId, turnId: null, windowId: 'fixture-window', reason: 'resume', sourceId: 'rac.console',
} };
const exactAnswer = { answers: { q: { answers: ['B'] } } };
const loggerSentinel = 'synthetic-secret-sentinel-never-retained';
const launchLog = 'boot.json';
const answersLog = 'answer.json';
const requestLog = 'native-requests.log';
const roots: string[] = [];
const holders: CodexConductorHostHolder[] = [];
const peers: Socket[] = [];
const writeProbes: Array<() => void> = [];
const initialize = { clientInfo: { name: 'fixture', version: '1' }, capabilities: { experimentalApi: true } };
// keep the exact callback names while varying model-facing schema and semantics
const descriptors = (type: 'string' | 'number') => [{ type: 'namespace', name: 'rac', description: 'fixture', tools: [{
  type: 'function', name: 'report', description: 'report fixture data',
  inputSchema: { type: 'object', properties: { data: { type } }, additionalProperties: false },
}] }];
const actualCandidate = process.env.RAC_CODEX_CONDUCTOR_METADATA_CANDIDATE;
// run host qualification only where the actual kernel accepts the namespaces
const available = process.platform === 'linux' && spawnSync('/usr/bin/bwrap', [
  '--unshare-all', '--as-pid-1', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
  '--', '/usr/bin/true',
], { timeout: 5000 }).status === 0;

const fixtureScript = `
import json,os,sys
from pathlib import Path
tid,turn,question,refresh,private,mode,catalog=sys.argv[1:]
question=json.loads(question)
refresh=json.loads(refresh)
Path("${launchLog}").write_text(json.dumps({"pid":os.getpid(),"privateVisible":Path(private).exists(),"home":os.environ.get("HOME"),"racKey":"RAC_SESSION_SECRET" in os.environ}))
print("${loggerSentinel}",file=sys.stderr,flush=True)
def send(v):
    print(json.dumps(v),flush=True)
for line in sys.stdin:
    rpc=json.loads(line)
    method,request=rpc.get("method"),rpc.get("id")
    with open("${requestLog}","a") as ledger:
        ledger.write(json.dumps({"method":method,"request":request})+"\\n")
    if method=="initialize":
        send({"id":request,"result":{"codexHome":"/role/home"}})
    elif method=="thread/start":
        send({"id":request,"result":{"thread":{"id":tid}}})
    elif method=="thread/resume":
        resume=request
        send(refresh)
    elif request==refresh["id"] and mode.startswith("resume"):
        Path("/role/home/fixture-native-catalog.json").write_text(catalog)
        send({"method":"thread/contextRefresh/applied","params":{**refresh["params"],"requestId":request,"generation":rpc["result"]["generation"]}})
        send({"id":resume,"result":{"thread":{"id":tid}}})
    elif method=="turn/start":
        send({"id":request,"result":{"turn":{"id":turn,"status":"inProgress"}}})
        send(question)
    elif request==question["id"]:
        Path("${answersLog}").write_text(json.dumps(rpc["result"]))
        send({"method":"serverRequest/resolved","params":{"threadId":tid,"requestId":request}})
        send({"method":"turn/completed","params":{"threadId":tid,"turn":{"id":turn,"status":"completed"}}})
    elif method=="config/read" and mode=="oversize":
        print("x"*4194305,flush=True)
    elif method=="config/read":
        send({"id":request,"result":{"config":{"approvalPolicy":"never"}}})
`;

// retire only the fixture holders and dispose their bounded temporary inputs
afterEach(async () => {
  // close each test client before retiring its origin
  for (const socket of peers.splice(0)) socket.destroy();
  // keep fixture cleanup tied to the returned exact holder
  for (const holder of holders.splice(0)) await holder.stop();
  // disarm only the spies on fixture-native pipe methods
  for (const restore of writeProbes.splice(0)) restore();
  // these paths were created exclusively by the fixture
  for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true });
});

// construct one harmless synthetic process and host holder attempt
async function fixture(mode: 'start' | 'resume' | 'resume-drift' | 'oversize' | 'candidate' = 'start') {
  const tmp = await mkdtemp('/tmp/rac-codex-host-');
  roots.push(tmp);
  const directory = join(tmp, 'owner');
  const cwd = join(tmp, 'workspace');
  const home = join(tmp, 'home');
  const temp = join(tmp, 'tmp');
  // separate private storage from the role's writable project
  for (const path of [directory, cwd, home, temp]) await mkdir(path, { mode: 0o700 });
  const marker = join(cwd, launchLog);
  const log = join(cwd, requestLog);
  const journal = join(directory, 'holder.json');
  const answerFile = join(cwd, answersLog);
  // read only the fixture's private diagnostics
  const record = async () => JSON.parse(await readFile(journal, 'utf8')) as Record<string, unknown>;
  // storage inputs contain no real credentials or operator configuration
  const file = async (name: string, value: string) => {
    const path = join(tmp, name);
    await writeFile(path, value, { mode: 0o600 });
    return { path, sha256: createHash('sha256').update(value).digest('hex') };
  };
  let executable: string;
  // metadata smoke uses the exact separately selected binary, not the fixture
  if (mode === 'candidate') executable = await realpath(actualCandidate!);
  else {
    executable = join(tmp, 'fixture-program');
    await copyFile(await realpath('/usr/bin/python3'), executable);
  }
  const hash = createHash('sha256');
  // hash the actual candidate without buffering its binary in the test client
  for await (const bytes of createReadStream(executable)) hash.update(bytes);
  const resume = mode.startsWith('resume');
  const approved = resume ? descriptors('string') : [];
  const retainedCatalog = mode === 'resume-drift' ? descriptors('number') : approved;
  const controllerBirth = snapshotCodexConductorHostSelf('/proc');
  const options: CodexConductorHostHolderOptions = {
    directory,
    containment: {
      program: { path: executable, sha256: hash.digest('hex') },
      config: await file('config', 'default_permissions = "rac-conductor"\napproval_policy = "never"\n[permissions.rac-conductor.filesystem]\n":root" = "read"\n'),
      requirements: await file('requirements', ''),
      egress: await file('policy', '{"schema":"codex-application-egress/v1","origins":[]}'),
      cwd, homeSource: home, tempSource: temp, network: 'private-fixture', readOnlyPaths: [], hiddenPaths: [],
      args: mode === 'candidate' ? ['app-server', '--strict-config', '--listen', 'stdio://'] : ['-I', '-S', '-B', '-c', fixtureScript, threadId, turnId, JSON.stringify(question), JSON.stringify(refresh), directory, mode, JSON.stringify(retainedCatalog)],
    },
    control: {
      holderId: 'fixture-holder', generation: randomUUID(), key, toolCatalog: resume ? [{ name: 'report', namespace: 'rac' }] : [],
      approvedCatalog: approved,
      ...(resume ? { approvedResume: { threadId, catalogSha256: codexConductorCatalogFingerprint(approved) } } : {}),
      selection: resume ? { method: 'thread/resume', params: { threadId, contextRefreshSource: 'rac.console' } }
        : { method: 'thread/start', params: { cwd, contextRefreshSource: 'rac.console', permissions: 'rac-conductor', approvalPolicy: 'never' } },
    },
    // this fixture authorizes only its actual connected controller in this test process
    attestPeer: async (socket, signal) => {
      const local = snapshotCodexConductorSocket(socket);
      const evidence = await captureCodexConductorPeer({ clientSocketInode: local.clientSocketInode,
        expectedHolderBirth: { pid: controllerBirth.hostPid, startTime: controllerBirth.startTime, bootId: controllerBirth.bootId },
        expectedNetNamespace: controllerBirth.namespaces.net });
      // neither a disconnected accepted fd nor a replaced controller fd is still current
      const current = () => !signal.aborted && local.stillCurrent()
        && readlinkSync(`/proc/self/fd/${evidence.holderFd}`) === `socket:[${evidence.peerSocketInode}]`;
      return current() ? { current } : undefined;
    },
    admitObservation: vi.fn(() => true),
    admitActivation: vi.fn(() => true),
    // the fixture admits only its own request while making the actual enqueue
    withAdmittedNativeWrite: vi.fn((_request: CodexConductorNativeWrite, enqueue: () => undefined) => { enqueue(); return true; }),
    // read what the separate fixture process actually persisted, not the approved input catalog
    readRestoredCatalog: resume ? ({ holder }) => JSON.parse(readFileSync(`/proc/${holder.active.birth.pid}/root/role/home/fixture-native-catalog.json`, 'utf8')) as unknown : undefined,
    revoke: vi.fn(() => undefined),
  };
  // keep fixture ownership only for holders that successfully activate their private listener
  const start = async (override?: Partial<CodexConductorHostHolderOptions>): Promise<CodexConductorHostHolder> => {
    const holder = await startCodexConductorHostHolder({ ...options, ...override });
    holders.push(holder);
    return holder;
  };
  return { options, marker, log, answerFile, record, journal, start };
}

// count exact native writes while leaving the contained pipe connected to the real fixture
async function startWithWriteProbe(start: () => Promise<CodexConductorHostHolder>) {
  let stdin: Writable | undefined;
  const prepare = containment.prepareCodexConductorContainment;
  const installed = vi.spyOn(containment, 'prepareCodexConductorContainment').mockImplementationOnce(async (...args) => {
    const prepared = await prepare(...args);
    stdin = prepared.stdin;
    return prepared;
  });
  try {
    const holder = await start();
    // no fixture can claim a zero-write result without observing the actual pipe
    if (stdin === undefined) throw new Error('fixture native pipe unavailable');
    const write = vi.spyOn(stdin, 'write');
    writeProbes.push(() => { write.mockRestore(); });
    return { holder, write };
  } finally {
    installed.mockRestore();
  }
}

// make one authenticated controller or reconnect from a previously acknowledged cursor
async function controller(path: string, after = 0) {
  const socket = connect(path);
  peers.push(socket);
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  socket.on('error', () => undefined);
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  // parse only complete holder responses from this fixture's exact socket
  const read = async () => {
    const line = await lines.next();
    // termination is a failed operation unless explicitly expected by a test
    if (line.done) throw new Error('fixture controller closed unexpectedly');
    return JSON.parse(line.value) as Record<string, unknown>;
  };
  // one bounded test message follows the authenticated controller envelope
  const send = (value: unknown) => socket.write(JSON.stringify(value) + '\n');
  send({ type: 'challenge', nonce: randomUUID(), after });
  const challenge = (await read()).challenge as CodexConductorChallenge;
  send({ type: 'authenticate', challengeId: challenge.challengeId, mac: codexConductorControllerMac(key, challenge) });
  const attached = await read();
  let seq = 0;
  return {
    socket, attached, read, send,
    // acknowledge this exact replay cut before opening mutations
    activate: async () => {
      send({ type: 'ack', sequence: attached.cut });
      send({ type: 'activate', cut: attached.cut });
      expect(await read()).toEqual({ type: 'active', epoch: attached.epoch });
    },
    // encode holder epoch request identities rather than numeric cursors
    rpc: (method: string, params?: unknown) => {
      const id = codexConductorRequestId({ epoch: Number(attached.epoch) }, ++seq);
      send({ type: 'rpc', line: JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) }) });
      return id;
    },
  };
}

// read only framed native data from the authenticated stream
async function wire(peer: Awaited<ReturnType<typeof controller>>) {
  const frame = await peer.read();
  expect(frame.type).toBe('frame');
  return { sequence: Number(frame.sequence), payload: JSON.parse(String(frame.line)) as Record<string, unknown> };
}

// match one response while retaining the fact that native startup can emit notices
async function response(peer: Awaited<ReturnType<typeof controller>>, id: string) {
  // only a bounded number of legitimate metadata notices may precede the response
  for (let count = 0; count < 24; count++) {
    const { payload } = await wire(peer);
    // never mistake an unrelated membership or pending callback for the receipt
    if (payload.id === id) return payload;
    expect(payload.id).toBeUndefined();
    expect(typeof payload.method).toBe('string');
  }
  throw new Error('native metadata response unavailable');
}

// wait for actual socket closure after an explicit action or refusal
async function disconnect(socket: Socket, action: () => void): Promise<void> {
  const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
  action();
  await closed;
}

// terminal proof is a refused connection, not disappearance of a pathname
async function refusedConnect(path: string): Promise<unknown> {
  return await new Promise(resolve => {
    const socket = connect(path);
    socket.once('error', resolve);
    socket.once('connect', () => { socket.destroy(); resolve('unexpected live endpoint'); });
  });
}

// initialize a fixture exclusively through the selected controller
async function handshake(peer: Awaited<ReturnType<typeof controller>>) {
  await peer.activate();
  const id = peer.rpc('initialize', initialize);
  const value = await wire(peer);
  expect(value.payload).toMatchObject({ id, result: { codexHome: '/role/home' } });
  peer.send({ type: 'rpc', line: '{"method":"initialized"}' });
}

// send one metadata request that must hold the holder rather than acknowledge a write
async function refusedInitialize(holder: CodexConductorHostHolder) {
  const owner = await controller(holder.path);
  await owner.activate();
  await disconnect(owner.socket, () => owner.rpc('initialize', initialize));
  expect(holder.observe()).toBeUndefined();
}

describe.runIf(available)('real contained Codex Conductor host holder', () => {
  // source admission must precede even credential or metadata reads by the native executable
  it('refuses staged source drift without booting the role program', async () => {
    const value = await fixture();
    const admitPrepared = vi.fn(async () => false);
    await expect(value.start({ admitPrepared })).rejects.toThrow();
    expect(admitPrepared).toHaveBeenCalledOnce();
    expect(existsSync(value.marker)).toBe(false);
  });

  // an admitted stage can still lose authority during asynchronous executable hashing
  it('rechecks final release admission before sending the native exec byte', async () => {
    const value = await fixture();
    const admitPrepared = vi.fn(async () => true);
    const admitRelease = vi.fn(() => false);
    await expect(value.start({ admitPrepared, admitRelease })).rejects.toThrow();
    expect(admitPrepared).toHaveBeenCalledOnce();
    expect(admitRelease).toHaveBeenCalledOnce();
    expect(existsSync(value.marker)).toBe(false);
  });

  // same-live reconnect retains native birth and the acknowledged but unanswered question
  it('keeps native stdio alive across disconnect and requires fresh explicit operator confirmation', async () => {
    const f = await fixture();
    const confirm = vi.fn<NonNullable<CodexConductorHostHolderOptions['confirmQuestion']>>(() => false);
    const holder = await f.start({ confirmQuestion: confirm });
    const proof = holder.observe()!;
    expect(proof.active.birth).toEqual(proof.prepared.init.birth);
    expect(proof.active.namespacePid).toBe(1);
    expect((await stat(f.journal)).mode & 0o777).toBe(0o600);
    expect(await f.record()).toMatchObject({ phase: 'active', owner: { pid: process.pid }, active: { birth: proof.active.birth } });
    // a concurrent launch cannot replace the reserved holder even with matching bootstrap inputs
    await expect(f.start()).rejects.toThrow(/startup refused/u);
    expect(holder.observe()).toBe(proof);
    const owner = await controller(holder.path);
    await handshake(owner);
    const selected = owner.rpc('thread/start', f.options.control.selection.params);
    expect((await wire(owner)).payload).toEqual({ id: selected, result: { thread: { id: threadId } } });
    const turn = owner.rpc('turn/start', { threadId, input: [{ type: 'text', text: 'synthetic' }] });
    expect((await wire(owner)).payload).toMatchObject({ id: turn, result: { turn: { id: turnId } } });
    const ask = await wire(owner);
    expect(ask.payload).toEqual(question);
    owner.send({ type: 'ack', sequence: ask.sequence });
    await disconnect(owner.socket, () => owner.send({ type: 'release' }));
    expect(holder.observe()).toBe(proof);
    expect(JSON.parse(await readFile(f.marker, 'utf8'))).toEqual({ pid: 1, privateVisible: false, home: '/role/home', racKey: false });

    const next = await controller(holder.path, ask.sequence);
    expect(next.attached).toMatchObject({ epoch: 2, replay: [], questions: [{ sequence: ask.sequence, request: question }] });
    await next.activate();
    // an authenticated writer cannot answer a question without explicit external confirmation
    await disconnect(next.socket, () => next.send({ type: 'answer', sequence: ask.sequence, result: exactAnswer }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(existsSync(f.answerFile)).toBe(false);

    const replaying = await controller(holder.path, ask.sequence);
    await replaying.activate();
    // replaying the predecessor's mutating id is not a fresh native turn
    await disconnect(replaying.socket, () => replaying.send({ type: 'rpc', line: JSON.stringify({ id: turn, method: 'turn/start',
      params: { threadId, input: [{ type: 'text', text: 'synthetic' }] },
    }) }));
    confirm.mockReturnValueOnce(true);
    const finalOwner = await controller(holder.path, ask.sequence);
    await finalOwner.activate();
    finalOwner.send({ type: 'answer', sequence: ask.sequence, result: exactAnswer });
    expect((await wire(finalOwner)).payload).toMatchObject({ method: 'serverRequest/resolved' });
    expect((await wire(finalOwner)).payload).toMatchObject({ method: 'turn/completed' });
    expect(JSON.parse(await readFile(f.answerFile, 'utf8'))).toEqual(exactAnswer);
    const dispatched = (await readFile(f.log, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { method: string | null });
    expect(dispatched.filter(value => value.method === 'turn/start')).toHaveLength(1);
    // durable retirement is reported after both exact process and endpoint are gone
    const terminal = await holder.stop();
    expect(await holder.waitForExit()).toBe(terminal);
    expect(terminal).toMatchObject({ phase: 'retired', nativeStderrObserved: true });
    expect((await stat(holder.path)).isSocket()).toBe(true);
    expect(await refusedConnect(holder.path)).toMatchObject({ code: 'ECONNREFUSED' });
    expect(existsSync(`/proc/${proof.active.birth.pid}/ns/pid`)).toBe(false);
    const durable = await readFile(f.journal, 'utf8');
    expect(durable).not.toContain(loggerSentinel);
    expect(durable).not.toContain(key.toString('hex'));
    expect(durable).not.toContain('Choose one?');
    await expect(f.start()).rejects.toThrow(/startup refused/u);
  }, 30_000);

  // native cold context completion stays on the same authenticated wire before resume returns
  it('carries exact cold refresh request and matching applied-generation receipt', async () => {
    const f = await fixture('resume');
    const holder = await f.start();
    const owner = await controller(holder.path);
    await handshake(owner);
    const id = owner.rpc('thread/resume', f.options.control.selection.params);
    const pending = await wire(owner);
    expect(pending.payload).toEqual(refresh);
    owner.send({ type: 'result', sequence: pending.sequence, result: { generation: 'fixture-generation', context: { kind: 'application', value: 'safe snapshot' } } });
    expect((await wire(owner)).payload).toEqual({ method: 'thread/contextRefresh/applied', params: { ...refresh.params, requestId: refresh.id, generation: 'fixture-generation' } });
    expect((await wire(owner)).payload).toEqual({ id, result: { thread: { id: threadId } } });
    expect(holder.observe()).toBeDefined();
  }, 30_000);

  // names alone cannot approve an altered active catalog on either startup or resume
  it('refuses new selection schema drift with unchanged callback names', async () => {
    const f = await fixture();
    await expect(f.start({ control: {
      ...f.options.control, approvedCatalog: descriptors('string'), toolCatalog: [{ name: 'report', namespace: 'rac' }],
      selection: { method: 'thread/start', params: { ...f.options.control.selection.params, dynamicTools: descriptors('number') } },
    } })).rejects.toThrow(/inputs refused/u);
    expect(existsSync(f.marker)).toBe(false);
    expect(existsSync(f.journal)).toBe(false);
  }, 30_000);

  // a native success with same-name persisted schema drift must never leave the holder
  it('holds cold resume before successful response when the native catalog does not match', async () => {
    const f = await fixture('resume-drift');
    const holder = await f.start();
    const owner = await controller(holder.path);
    await handshake(owner);
    owner.rpc('thread/resume', f.options.control.selection.params);
    const pending = await wire(owner);
    expect(pending.payload).toEqual(refresh);
    const closed = new Promise<void>(resolve => owner.socket.once('close', () => resolve()));
    owner.send({ type: 'result', sequence: pending.sequence, result: { generation: 'fixture-generation', context: { kind: 'application', value: 'safe snapshot' } } });
    expect((await wire(owner)).payload).toMatchObject({ method: 'thread/contextRefresh/applied' });
    await closed;
    await expect(owner.read()).rejects.toThrow(/closed unexpectedly/u);
    expect(holder.observe()).toBeUndefined();
    await vi.waitFor(async () => expect(await f.record()).toMatchObject({ phase: 'held', reason: 'native-catalog-unproved' }));
  }, 30_000);

  // approving the request envelope is not proof of the persisted native catalog
  it('requires the independent cold native catalog reader', async () => {
    const f = await fixture('resume');
    await expect(f.start({ readRestoredCatalog: undefined })).rejects.toThrow(/inputs refused/u);
    expect(existsSync(f.marker)).toBe(false);
  }, 30_000);

  // rejected framing is held and never converted to a fabricated terminal result
  it('holds oversized native output without recycling the process', async () => {
    const f = await fixture('oversize');
    const holder = await f.start();
    const proof = holder.observe()!;
    const owner = await controller(holder.path);
    await handshake(owner);
    await disconnect(owner.socket, () => owner.rpc('config/read', { includeLayers: false }));
    expect(holder.observe()).toBeUndefined();
    expect(existsSync(`/proc/${proof.active.birth.pid}/ns/pid`)).toBe(true);
    await vi.waitFor(async () => expect(await f.record()).toMatchObject({ phase: 'held', reason: 'native-frame-refused' }));
    await expect(f.start()).rejects.toThrow(/startup refused/u);
    expect(await holder.stop()).toMatchObject({ phase: 'retired' });
  }, 30_000);

  // a valid socket key cannot stand in for the synchronous write transaction
  it.each(['missing', 'denied', 'throws', 'no-enqueue'])('does not write without admitted metadata enqueue: %s', async mode => {
    const f = await fixture();
    // an affirmative return alone cannot stand in for performing the exact enqueue
    const gate = mode === 'missing' ? undefined : vi.fn(() => {
      // a failing admission cannot leak a gate exception to the controller
      if (mode === 'throws') throw new Error('fixture gate refused');
      return mode === 'no-enqueue';
    });
    const { holder, write } = await startWithWriteProbe(() => f.start({ withAdmittedNativeWrite: gate }));
    await refusedInitialize(holder);
    expect(write).not.toHaveBeenCalled();
    expect(existsSync(f.log)).toBe(false);
    await vi.waitFor(async () => expect(await f.record()).toMatchObject({ phase: 'held', reason: 'native-write-refused' }));
  }, 30_000);

  // yielding past the transaction cannot leave a callable native write capability
  it('holds an accidental async admission and refuses its late enqueue', async () => {
    const f = await fixture();
    let continueGate!: () => void;
    let finished!: () => void;
    const suspended = new Promise<void>(resolve => { continueGate = resolve; });
    const lateAttempt = new Promise<void>(resolve => { finished = resolve; });
    const gate = vi.fn(async (_request: unknown, enqueue: () => undefined) => {
      await suspended;
      try { enqueue(); } finally { finished(); }
      return true;
    }) as unknown as NonNullable<CodexConductorHostHolderOptions['withAdmittedNativeWrite']>;
    const { holder, write } = await startWithWriteProbe(() => f.start({ withAdmittedNativeWrite: gate }));
    await refusedInitialize(holder);
    continueGate();
    await lateAttempt;
    expect(write).not.toHaveBeenCalled();
    await vi.waitFor(async () => expect(await f.record()).toMatchObject({ phase: 'held', reason: 'native-write-refused' }));
  }, 30_000);

  // revalidate the exact local holder while the gate owns the transaction
  it('does not enqueue when the holder drifts after admission and before the callback', async () => {
    const f = await fixture();
    const { holder, write } = await startWithWriteProbe(() => f.start({ withAdmittedNativeWrite: (_request, enqueue) => {
      const original = readFileSync(f.journal);
      writeFileSync(f.journal, '{}');
      // restoring before the gate returns cannot hide a drift at the effect boundary
      try { enqueue(); } finally { writeFileSync(f.journal, original); }
      return true;
    } }));
    await refusedInitialize(holder);
    expect(write).not.toHaveBeenCalled();
    await vi.waitFor(async () => expect(await f.record()).toMatchObject({ phase: 'held', reason: 'native-write-refused' }));
  }, 30_000);

  // the actual connected peer proof must also survive the factory's transaction
  it('does not enqueue after peer authority is lost inside admission', async () => {
    const f = await fixture();
    let revoked = false;
    const { holder, write } = await startWithWriteProbe(() => f.start({
      // retain real kernel evidence but allow the fixture to revoke its current use
      async attestPeer(socket, signal) {
        const proof = await f.options.attestPeer(socket, signal);
        return proof === undefined ? undefined : { current: () => !revoked && proof.current() === true };
      },
      withAdmittedNativeWrite(_request, enqueue) {
        revoked = true;
        enqueue();
        return true;
      },
    }));
    await refusedInitialize(holder);
    expect(write).not.toHaveBeenCalled();
    await vi.waitFor(async () => expect(await f.record()).toMatchObject({ phase: 'held', reason: 'native-write-refused' }));
  }, 30_000);

  // one enqueued effect is ambiguous after a failed transaction and cannot be replayed
  it.each(['twice', 'false-after-write', 'drift-after-write'])('holds the native effect without replay on %s', async mode => {
    const f = await fixture();
    const { holder, write } = await startWithWriteProbe(() => f.start({ withAdmittedNativeWrite: (_request, enqueue) => {
      enqueue();
      // even a gate swallowing a duplicate callback cannot report success
      if (mode === 'twice') {
        try { enqueue(); } catch { /* intentionally mask the duplicate */ }
        return true;
      }
      // loss of local proof is fatal even when the effect already reached the pipe
      if (mode === 'drift-after-write') {
        const original = readFileSync(f.journal);
        writeFileSync(f.journal, '{}');
        queueMicrotask(() => { writeFileSync(f.journal, original); });
        return true;
      }
      return false;
    } }));
    await refusedInitialize(holder);
    await vi.waitFor(async () => expect(await f.record()).toMatchObject({ phase: 'held', reason: 'native-write-refused' }));
    await vi.waitFor(async () => expect((await readFile(f.log, 'utf8')).trim().split('\n').map(line => JSON.parse(line)))
      .toEqual([{ method: 'initialize', request: expect.any(String) }]));
    expect(write).toHaveBeenCalledTimes(1);
    expect(await refusedConnect(holder.path)).toMatchObject({ code: 'ECONNREFUSED' });
  }, 30_000);

  // no key challenge or protected replay is released without separate disclosure admission
  it('requires live proof and observation authority before returning socket data', async () => {
    const f = await fixture();
    const authorize = vi.fn(() => true);
    const holder = await f.start({ admitObservation: authorize });
    const original = await readFile(f.journal, 'utf8');
    await writeFile(f.journal, '{}');
    const socket = connect(holder.path);
    peers.push(socket);
    const received = vi.fn();
    socket.on('data', received);
    try {
      await disconnect(socket, () => socket.write(JSON.stringify({ type: 'challenge', nonce: randomUUID(), after: 0 }) + '\n'));
      expect(received).not.toHaveBeenCalled();
      expect(authorize).not.toHaveBeenCalled();
      expect(holder.observe()).toBeUndefined();
    } finally {
      // restore this fixture's exact record so its owner can retire cleanly
      await writeFile(f.journal, original);
    }
    const denied = await fixture();
    const deniedHolder = await denied.start({ admitObservation: undefined });
    const deniedPeer = connect(deniedHolder.path);
    peers.push(deniedPeer);
    deniedPeer.on('data', received);
    await disconnect(deniedPeer, () => deniedPeer.write(JSON.stringify({ type: 'challenge', nonce: randomUUID(), after: 0 }) + '\n'));
    expect(received).not.toHaveBeenCalled();
  }, 30_000);

  // disk labels cannot adopt a different live holder or turn absence into permission
  it('does not overwrite a preexisting unknown holder record', async () => {
    const f = await fixture();
    const foreign = JSON.stringify({ phase: 'retired', fabricated: true });
    await writeFile(f.journal, foreign, { mode: 0o600 });
    await expect(f.start()).rejects.toThrow(/startup refused/u);
    expect(await readFile(f.journal, 'utf8')).toBe(foreign);
    expect(existsSync(f.marker)).toBe(false);
  }, 30_000);

  // the staged native mount view must actually exclude the private control state
  it('refuses a model-visible holder directory before the program can boot', async () => {
    const f = await fixture();
    const directory = join(f.options.containment.cwd, 'unmasked-holder');
    await mkdir(directory, { mode: 0o700 });
    await expect(f.start({ directory })).rejects.toThrow(/startup refused/u);
    expect(existsSync(f.marker)).toBe(false);
    const stopped = JSON.parse(await readFile(join(directory, 'holder.json'), 'utf8')) as { prepared: { init: { birth: { pid: number } }; monitor: { pid: number } } };
    expect(stopped).toMatchObject({ phase: 'retired', reason: 'startup-refused', monitorExit: expect.any(Object) });
    expect(verifyCodexConductorUnreleasedStartup(stopped, key)).toBe(true);
    expect(verifyCodexConductorUnreleasedStartup(stopped, Buffer.alloc(32, 18))).toBe(false);
    expect(existsSync(`/proc/${stopped.prepared.init.birth.pid}`)).toBe(false);
    expect(existsSync(`/proc/${stopped.prepared.monitor.pid}`)).toBe(false);
  }, 30_000);

  // a failure after real native exec can retire physically but cannot attest nonexecution
  it('does not sign no effect when the released native loses its endpoint', async () => {
    const f = await fixture();
    const refuse = vi.spyOn(controlSockets, 'listenCodexConductorControl').mockRejectedValueOnce(new Error('fixture endpoint refused'));
    try { await expect(f.start()).rejects.toThrow(/startup refused/u); }
    finally { refuse.mockRestore(); }
    const stopped = await f.record();
    expect(stopped).toMatchObject({ phase: 'retired', reason: 'startup-refused' });
    expect(stopped).not.toHaveProperty('unreleasedMac');
    expect(verifyCodexConductorUnreleasedStartup(stopped, key)).toBe(false);
  }, 30_000);

  // optional operator-selected real binary metadata smoke, never inference or real credentials
  it.runIf(actualCandidate !== undefined)('queries the retained native candidate through the same gated holder', async () => {
    const f = await fixture('candidate');
    const holder = await f.start();
    const owner = await controller(holder.path);
    await handshake(owner);
    const id = owner.rpc('config/read', { includeLayers: false });
    const config = await response(owner, id);
    expect(config.id).toBe(id);
    expect(config.result).toMatchObject({ config: { approval_policy: 'never' } });
    expect(isObject(config.result)).toBe(true);
    expect(holder.observe()?.active.namespacePid).toBe(1);
    const selected = await response(owner, owner.rpc('thread/start', f.options.control.selection.params));
    expect(isObject(selected.result) && isObject(selected.result.thread)).toBe(true);
    const nativeThread = (selected.result as { thread: { id: string } }).thread.id;
    expect(typeof nativeThread).toBe('string');
    const name = 'Synthetic metadata-only Conductor';
    const renamed = await response(owner, owner.rpc('thread/name/set', { threadId: nativeThread, name }));
    expect(renamed.result).toEqual({});
    const observed = await response(owner, owner.rpc('thread/read', { threadId: nativeThread, includeTurns: false }));
    expect(observed.result).toMatchObject({ thread: { id: nativeThread, name } });
  }, 45_000);
  // the wrapper cannot re-adopt another endpoint after the socket verified its imported fd
  it('refuses socket path replacement between listener bootstrap and active publication', async () => {
    const f = await fixture();
    const original = controlSockets.listenCodexConductorControl;
    let foreign: Server | undefined;
    let path: string | undefined;
    let inode: number | undefined;
    const hooked = vi.spyOn(controlSockets, 'listenCodexConductorControl').mockImplementationOnce(async options => {
      const listener = await original(options);
      path = listener.path;
      expect(Object.isFrozen(listener.endpoint)).toBe(true);
      await rename(path, path + '.owned');
      foreign = createServer(socket => socket.destroy());
      await new Promise<void>((resolve, reject) => { foreign!.once('error', reject); foreign!.listen(path, resolve); });
      // keep the replacement otherwise indistinguishable by uid and permissions
      const permissions = await import('node:fs/promises');
      await permissions.chmod(path, 0o600);
      inode = (await stat(path)).ino;
      return listener;
    });
    try {
      await expect(f.start()).rejects.toThrow();
      expect(f.options.withAdmittedNativeWrite).not.toHaveBeenCalled();
      expect((await stat(path!)).ino).toBe(inode);
    } finally {
      hooked.mockRestore();
      // only the synthetic replacement server is closed by this fixture
      if (foreign !== undefined) await new Promise<void>(resolve => foreign!.close(() => resolve()));
    }
  });

});
