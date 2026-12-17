import { randomUUID } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectCodexConductorChannel, type CodexConductorChannel, type CodexConductorChannelFrame, type CodexConductorChannelOptions } from '../src/transports/codex-conductor-channel.js';
import { listenCodexConductorControl, type CodexConductorControlSocket } from '../src/transports/codex-conductor-control-socket.js';
import { CodexConductorHolderControl, type CodexConductorLease } from '../src/transports/codex-conductor-holder-control.js';

const key = Buffer.alloc(32, 42);
const holderId = 'fixture-holder';
const generation = 'fixture-birth';
const threadId = 'thread-fixture';
const turnId = 'turn-fixture';
const selection = { method: 'thread/start' as const, params: { cwd: '/fixture', permissions: 'rac-conductor', approvalPolicy: 'never', contextRefreshSource: 'rac.console' } };
const initialize = { clientInfo: { name: 'fixture', version: '1' }, capabilities: { experimentalApi: true } };
const opened: CodexConductorChannel[] = [];
const holders: CodexConductorControlSocket[] = [];
const listeners: Server[] = [];
const sockets: Socket[] = [];
const directories: string[] = [];

// close only the synthetic controllers, holders and endpoints owned by these tests
afterEach(async () => {
  for (const channel of opened.splice(0)) channel.close();
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const holder of holders.splice(0)) await holder.close();
  for (const listener of listeners.splice(0)) await new Promise<void>(resolve => listener.close(() => resolve()));
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

// pause one trusted callback without adding an operator question timeout
function barrier() {
  let arrived!: () => void;
  let resume!: () => void;
  const entered = new Promise<void>(resolve => { arrived = resolve; });
  const released = new Promise<void>(resolve => { resume = resolve; });
  return { entered, resume,
    // stop exactly after the test action crossed its synchronous boundary
    async wait() { arrived(); await released; }
  };
}

// create the real holder socket transport backed by a controllable synthetic native peer
async function fixture(admit = true) {
  const directory = await mkdtemp(join(tmpdir(), 'rac-codex-channel-'));
  directories.push(directory);
  const control = new CodexConductorHolderControl({ holderId, generation, key, selection, toolCatalog: [{ name: 'fixture_tool' }] });
  const writeNative = vi.fn<(line: string, lease: CodexConductorLease) => undefined>();
  const confirmQuestion = vi.fn(() => true);
  const holderRevoke = vi.fn<(_lease: CodexConductorLease) => undefined>();
  const listener = await listenCodexConductorControl({ directory, control, attestPeer: () => ({ current: () => true }), writeNative, admitObservation: () => true,
    admitActivation: () => admit, confirmQuestion, revoke: holderRevoke });
  holders.push(listener);
  return { listener, writeNative, holderRevoke, confirmQuestion, control };
}

// attach through the new actual client API with an injected test-only positive peer proof
async function client(path: string, overrides: Partial<CodexConductorChannelOptions> = {}) {
  const frames: CodexConductorChannelFrame[] = [];
  const revoke = vi.fn<CodexConductorChannelOptions['revoke']>();
  const attestPeer = vi.fn<CodexConductorChannelOptions['attestPeer']>(() => ({ current: () => true }));
  const channel = await connectCodexConductorChannel({ path, holderId, generation, key, after: 0, attestPeer, revoke,
    observe(frame) { frames.push(frame); return undefined; }, ...overrides });
  opened.push(channel);
  return { channel, frames, revoke, attestPeer };
}

// complete one exact client RPC using actual native bytes on the holder's side
async function reply(f: Awaited<ReturnType<typeof fixture>>, index: number, method: string, result: unknown) {
  await vi.waitFor(() => expect(f.writeNative.mock.calls.length).toBeGreaterThan(index));
  const request = JSON.parse(f.writeNative.mock.calls[index]![0]) as { id: string; method: string };
  expect(request.method).toBe(method);
  expect(f.listener.observeNative(JSON.stringify({ id: request.id, result }))).toBe(true);
  return request.id;
}

// initialize and select the exact starting conversation through the active authenticated socket
async function active(f: Awaited<ReturnType<typeof fixture>>, options: Partial<CodexConductorChannelOptions> = {}) {
  const result = await client(f.listener.path, options);
  expect(await result.channel.activate(() => true)).toBe(true);
  const init = result.channel.request('initialize', initialize);
  await reply(f, 0, 'initialize', { version: 'fixture' });
  await init;
  result.channel.initialized();
  const start = result.channel.request(selection.method, selection.params);
  await reply(f, 2, 'thread/start', { thread: { id: threadId } });
  await start;
  return result;
}

// start one fixture role turn and obtain its actual native acknowledgment
async function turn(f: Awaited<ReturnType<typeof fixture>>, channel: CodexConductorChannel) {
  const result = channel.request('turn/start', { threadId, input: [{ type: 'text', text: 'synthetic input' }] });
  await reply(f, f.writeNative.mock.calls.length, 'turn/start', { turn: { id: turnId } });
  await result;
}

// define only the fixture's native question; no operator input is synthesized by the channel
function question() {
  return JSON.stringify({ id: 41, method: 'item/tool/requestUserInput', params: { threadId, turnId, itemId: 'fixture-item', isBlocking: false,
    questions: [{ id: 'pick_color', header: 'Fixture', question: 'Select a synthetic color', options: [{ label: 'Blue', description: 'Fixture choice' }] }] } });
}

// inspect malformed peers only in these disposable test sockets, never in production
async function fake(handler: (socket: Socket, value: Record<string, unknown>) => void = () => undefined) {
  const directory = await mkdtemp(join(tmpdir(), 'rac-codex-fake-channel-'));
  directories.push(directory);
  const path = join(directory, 'test.sock');
  const seen: Record<string, unknown>[] = [];
  const server = createServer(socket => {
    sockets.push(socket);
    const lines = createInterface({ input: socket });
    socket.on('error', () => undefined);
    lines.on('line', line => { const value = JSON.parse(line) as Record<string, unknown>; seen.push(value); handler(socket, value); });
  });
  listeners.push(server);
  await new Promise<void>(resolve => server.listen(path, resolve));
  return { path, seen };
}

// implement only fixed test metadata so malformed replay can exercise the real client decoder
function mockWire(extra: (socket: Socket, value: Record<string, unknown>) => void, initial: readonly unknown[] = []) {
  return (socket: Socket, value: Record<string, unknown>): void => {
    // the fake server supplies labels, never genuine peer attestation
    const answer = value.type === 'challenge' ? { type: 'challenge', challenge: { holderId, generation, controllerNonce: value.nonce,
      challengeId: randomUUID(), after: value.after, epoch: 1 } }
      : value.type === 'authenticate' ? { type: 'attached', epoch: 1, cut: initial.length, replay: initial, questions: [] }
        : value.type === 'catchup' ? { type: 'catchup', cut: value.cut, replay: [], questions: [] }
          : value.type === 'activate' ? { type: 'active', epoch: 1 } : undefined;
    if (answer !== undefined) socket.write(JSON.stringify(answer) + '\n');
    extra(socket, value);
  };
}

describe('Codex Conductor Unix controller channel', () => {
  // no nonce or HMAC may be supplied before independent exact connected-peer proof
  it('sends no frame to a peer whose independent attestation fails', async () => {
    const endpoint = await fake(mockWire(() => undefined));
    await expect(client(endpoint.path, { attestPeer: () => undefined })).rejects.toThrow('attachment unavailable');
    expect(endpoint.seen).toEqual([]);
  });

  // asynchronous attestation cannot reopen a socket after its controller was revoked
  it('revokes synchronously and discards a late peer proof after cancellation', async () => {
    const endpoint = await fake();
    const wait = barrier();
    const lifetime = new AbortController();
    let attached!: Socket;
    const revoke = vi.fn(() => { expect(attached.destroyed).toBe(false); return undefined; });
    const pending = client(endpoint.path, { signal: lifetime.signal, revoke,
      async attestPeer(peer) { attached = peer.socket; await wait.wait(); return { current: () => true }; } });
    void pending.catch(() => undefined);
    await wait.entered;
    lifetime.abort();
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(attached.destroyed).toBe(true);
    wait.resume();
    await expect(pending).rejects.toThrow('attachment unavailable');
    expect(endpoint.seen).toEqual([]);
  });

  // even physical peer proof does not permit a challenge addressed to some other holder generation
  it('does not mac a challenge with the wrong expected holder identity', async () => {
    const endpoint = await fake((socket, value) => {
      if (value.type === 'challenge') socket.write(JSON.stringify({ type: 'challenge', challenge: { holderId,
        generation: 'foreign', controllerNonce: value.nonce, challengeId: randomUUID(), epoch: 1, after: value.after } }) + '\n');
    });
    await expect(client(endpoint.path)).rejects.toThrow();
    expect(endpoint.seen.map(frame => frame.type)).toEqual(['challenge']);
  });

  // detached observer reads resolve through catchup, not a direct live replay frame
  it('pumps the real observer read queue, acknowledges its cut and continues with active RPCs', async () => {
    const f = await fixture();
    const first = await active(f);
    first.channel.close();
    await vi.waitFor(() => expect(f.holderRevoke).toHaveBeenCalledTimes(1));
    const second = await client(f.listener.path);
    // nominal reads with valid parameters cannot touch credentials, catalogs or policy before activation
    for (const [method, params] of [
      ['account/read', { refreshToken: true }],
      ['account/read', { refreshToken: false }],
      ['account/read', undefined],
      ['model/list', {}],
      ['config/read', { includeLayers: false }],
      ['experimentalFeature/list', { threadId }],
      ['thread/read', { threadId, includeTurns: true }],
    ] as const) {
      await expect(second.channel.read(method, params)).rejects.toThrow('observer request unavailable');
    }
    expect(f.writeNative).toHaveBeenCalledTimes(3);
    const read = second.channel.read('thread/read', { threadId, includeTurns: false });
    const id = await reply(f, 3, 'thread/read', { thread: { id: threadId } });
    expect(id).toBe('rac-conductor-2-1');
    await expect(read).resolves.toEqual({ thread: { id: threadId } });
    const readFrame = second.frames.find(frame => frame.message.kind === 'response' && frame.message.id === id);
    expect(readFrame?.origin).toBe('observer');
    const admitted = vi.fn(() => true);
    expect(await second.channel.activate(admitted)).toBe(true);
    expect(admitted).toHaveBeenCalledWith(expect.objectContaining({ epoch: 2, cut: readFrame!.sequence }));
    const request = second.channel.request('thread/loaded/list');
    const currentId = await reply(f, 4, 'thread/loaded/list', { data: [threadId] });
    expect(currentId).toBe('rac-conductor-2-2');
    await expect(request).resolves.toEqual({ data: [threadId] });
    expect(second.frames.at(-1)?.origin).toBe('live');
    // the exact same metadata remains available after activation
    const account = second.channel.request('account/read', { refreshToken: false });
    expect(await reply(f, 5, 'account/read', { account: null })).toBe('rac-conductor-2-3');
    await expect(account).resolves.toEqual({ account: null });
  });

  // movement across reconciliation is detected before attempting the exact cut activation
  it('requires a fresh confirmation when the holder advances during an awaited reconciliation', async () => {
    const f = await fixture();
    const sample = await client(f.listener.path);
    const wait = barrier();
    const pending = sample.channel.activate(async () => { await wait.wait(); return true; });
    await wait.entered;
    expect(f.listener.observeNative('{"method":"warning","params":{"message":"fixture"}}')).toBe(true);
    wait.resume();
    expect(await pending).toBe(false);
    expect(sample.channel.snapshot().cut).toBe(1);
    expect(await sample.channel.activate(() => true)).toBe(true);
    expect(f.writeNative).not.toHaveBeenCalled();
  });

  // callback confirmation survives an already acknowledged frame only as pending metadata
  it('reattaches to a pending acknowledged question with no automatic answer and independent confirmation', async () => {
    const f = await fixture();
    const first = await active(f);
    await turn(f, first.channel);
    expect(f.listener.observeNative(question())).toBe(true);
    await vi.waitFor(() => expect(first.channel.snapshot().questions).toHaveLength(1));
    const offered = first.channel.snapshot().questions[0]!;
    // a later RPC write proves the holder consumed the preceding ack on this socket
    const read = first.channel.request('thread/loaded/list');
    await reply(f, 4, 'thread/loaded/list', { data: [threadId] });
    await read;
    first.channel.close();
    await vi.waitFor(() => expect(f.holderRevoke).toHaveBeenCalledTimes(1));
    const second = await client(f.listener.path, { after: offered.sequence });
    const questionAgain = second.channel.snapshot().questions[0]!;
    expect(questionAgain.sequence).toBe(offered.sequence);
    expect(second.frames.map(frame => frame.sequence)).not.toContain(offered.sequence);
    expect(second.channel.answer(questionAgain, { pick_color: 'Blue' })).toBe(false);
    expect(await second.channel.activate(() => true)).toBe(true);
    expect(second.channel.answer(offered, { pick_color: 'Blue' })).toBe(false);
    expect(second.channel.result(questionAgain, { answers: { pick_color: ['Blue'] } })).toBe(false);
    expect(f.confirmQuestion).not.toHaveBeenCalled();
    expect(second.channel.answer(questionAgain, { pick_color: 'Blue' })).toBe(true);
    expect(second.channel.answer(questionAgain, { pick_color: 'Blue' })).toBe(false);
    await vi.waitFor(() => expect(f.confirmQuestion).toHaveBeenCalledTimes(1));
    expect(JSON.parse(f.writeNative.mock.calls[5]![0])).toEqual({ id: 41, result: { answers: { pick_color: { answers: ['Blue'] } } } });
  });

  // no old tool callback can acquire authority by being visible in observer restoration
  it('surfaces pre-cut tools only as data and refuses activation over an unreconciled callback', async () => {
    const f = await fixture();
    const first = await active(f);
    await turn(f, first.channel);
    expect(f.listener.observeNative(JSON.stringify({ id: 4, method: 'item/tool/call', params: { threadId, turnId, callId: 'fixture-call', tool: 'fixture_tool', arguments: {} } }))).toBe(true);
    await vi.waitFor(() => expect(first.frames.at(-1)?.callback).toBeDefined());
    const previouslyLive = first.frames.at(-1)!.callback!;
    first.channel.close();
    await vi.waitFor(() => expect(f.holderRevoke).toHaveBeenCalledTimes(1));
    const second = await client(f.listener.path);
    expect(second.frames.at(-1)).toMatchObject({ origin: 'observer', message: { method: 'item/tool/call' } });
    expect(second.frames.at(-1)?.callback).toBeUndefined();
    expect(second.channel.result(previouslyLive, { success: true, contentItems: [{ type: 'inputText', text: 'result' }] })).toBe(false);
    await expect(second.channel.activate(() => true)).rejects.toThrow();
    expect(f.writeNative).toHaveBeenCalledTimes(4);
  });

  // the journal's exact reserved frame consumes one id and cannot be routed through generic request
  it('prepares only a reviewed active write before its durable admission without sending bytes', async () => {
    const f = await fixture();
    const sample = await active(f);
    expect(sample.channel.reserveRequest('thread/shellCommand' as never, { threadId })).toBeUndefined();
    expect(sample.channel.reserveRequest('thread/compact/start' as never, { threadId })).toBeUndefined();
    const params = { threadId, input: [{ type: 'text', text: 'synthetic prepared input' }] };
    const prepared = sample.channel.reserveRequest('turn/start', params)!;
    expect(JSON.parse(prepared.line)).toEqual({ id: 'rac-conductor-1-3', method: 'turn/start', params });
    expect(f.writeNative).toHaveBeenCalledTimes(3);
    expect(sample.channel.reserveRequest('thread/name/set', { threadId, name: 'Concurrent' })).toBeUndefined();
    await expect(sample.channel.request('thread/loaded/list')).rejects.toThrow('held');
    expect(sample.channel.writeReserved(prepared.line)).toBeUndefined();
    expect(await reply(f, 3, 'turn/start', { turn: { id: turnId } })).toBe(prepared.id);
    await expect(prepared.response).resolves.toEqual({ turn: { id: turnId } });
    expect(() => sample.channel.writeReserved(prepared.line)).toThrow();
    sample.channel.close();
    expect(sample.revoke.mock.calls[0]![0].attemptedCompactionId).toBeUndefined();
  });

  // the journal's exact reserved compact frame retains its separate admission surface
  it('freezes the allocator, reuses a canceled unused id, and writes one exact compact frame', async () => {
    const f = await fixture();
    const sample = await active(f);
    const unused = sample.channel.reserveCompaction(threadId)!;
    expect(unused.id).toBe('rac-conductor-1-3');
    await expect(sample.channel.request('thread/compact/start', { threadId })).rejects.toThrow();
    await expect(sample.channel.request('thread/loaded/list')).rejects.toThrow('held');
    expect(sample.channel.cancelReserved({ ...unused })).toBe(false);
    expect(sample.channel.cancelReserved(unused)).toBe(true);
    await expect(unused.response).rejects.toThrow('unused');
    const exact = sample.channel.reserveCompaction(threadId)!;
    expect(exact.id).toBe(unused.id);
    expect(() => sample.channel.writeReserved(exact.line + ' ')).toThrow();
    expect(f.writeNative).toHaveBeenCalledTimes(3);
    expect(sample.channel.writeReserved(exact.line)).toBeUndefined();
    expect(() => sample.channel.writeReserved(exact.line)).toThrow();
    expect(await reply(f, 3, 'thread/compact/start', {})).toBe(exact.id);
    await expect(exact.response).resolves.toEqual({});
    expect(f.writeNative.mock.calls[3]?.[0]).toBe(exact.line);
    expect(f.writeNative).toHaveBeenCalledTimes(4);
  });

  // the allocator freeze does not block the separate exact native callback envelopes
  it('can refuse a live refresh while an unused compact id is reserved', async () => {
    const f = await fixture();
    const sample = await active(f);
    await turn(f, sample.channel);
    const reserved = sample.channel.reserveCompaction(threadId)!;
    expect(f.listener.observeNative(JSON.stringify({ id: 17, method: 'thread/contextRefresh/request',
      params: { threadId, turnId, sourceId: 'rac.console', windowId: 'fixture-window' } }))).toBe(true);
    await vi.waitFor(() => expect(sample.frames.at(-1)?.callback).toBeDefined());
    const callback = sample.frames.at(-1)!.callback!;
    expect(await sample.channel.refuseRefresh({ ...callback })).toBe(false);
    expect(await sample.channel.refuseRefresh(callback)).toBe(true);
    expect(await sample.channel.refuseRefresh(callback)).toBe(false);
    await vi.waitFor(() => expect(f.writeNative.mock.calls.length).toBe(5));
    expect(JSON.parse(f.writeNative.mock.calls[4]![0])).toMatchObject({ id: 17, error: { code: -32000 } });
    expect(sample.channel.cancelReserved(reserved)).toBe(false);
    await expect(reserved.response).rejects.toThrow('closed');
  });

  // failure after the actual outbound compact attempt can never allocate or write another id
  it('reports the exact uncertain compact attempt when the holder writer fails', async () => {
    const f = await fixture();
    const sample = await active(f);
    f.writeNative.mockImplementationOnce(() => { throw new Error('native write potentially started'); });
    const reserved = sample.channel.reserveCompaction(threadId)!;
    sample.channel.writeReserved(reserved.line);
    await expect(reserved.response).rejects.toThrow('closed');
    expect(sample.revoke).toHaveBeenCalledWith(expect.objectContaining({ attemptedCompactionId: reserved.id }));
    expect(sample.channel.reserveCompaction(threadId)).toBeUndefined();
    expect(() => sample.channel.writeReserved(reserved.line)).toThrow();
    expect(f.writeNative).toHaveBeenCalledTimes(4);
  });

  // malformed replay or an unallocated live response cannot execute callbacks or settle requests
  it('rejects replay gaps and bogus live response ids', async () => {
    const gap = await fake(mockWire(() => undefined, [{ sequence: 2, line: '{"method":"warning"}' }]));
    const observe = vi.fn<CodexConductorChannelOptions['observe']>();
    await expect(client(gap.path, { observe })).rejects.toThrow();
    expect(observe).not.toHaveBeenCalled();
    let wired!: Socket;
    const forged = await fake(mockWire((socket, value) => { if (value.type === 'activate') wired = socket; }));
    const sample = await client(forged.path, { observe });
    expect(await sample.channel.activate(() => true)).toBe(true);
    wired.write(JSON.stringify({ type: 'frame', sequence: 1, line: '{"id":"rac-conductor-1-55","result":{}}' }) + '\n');
    await vi.waitFor(() => expect(sample.revoke).toHaveBeenCalledTimes(1));
    expect(observe).not.toHaveBeenCalled();
  });

  // controller metadata deadlines must not answer or cancel an active native question
  it('leaves a native question unanswered beyond the metadata timer', async () => {
    const f = await fixture();
    const sample = await active(f, { metadataMs: 150 });
    await turn(f, sample.channel);
    expect(f.listener.observeNative(question())).toBe(true);
    await vi.waitFor(() => expect(sample.channel.snapshot().questions).toHaveLength(1));
    await sleep(190);
    expect(sample.channel.snapshot().questions).toHaveLength(1);
    expect(sample.revoke).not.toHaveBeenCalled();
    expect(f.confirmQuestion).not.toHaveBeenCalled();
    expect(f.writeNative).toHaveBeenCalledTimes(4);
  });

  // a proof revocation fences already connected actions synchronously without any native stop
  it('stops new actions and rejects outstanding RPCs when exact peer proof is withdrawn', async () => {
    const f = await fixture();
    const proof = new AbortController();
    const sample = await active(f, { attestPeer: () => ({ current: () => true, revoked: proof.signal }) });
    const pending = sample.channel.request('thread/loaded/list');
    void pending.catch(() => undefined);
    await vi.waitFor(() => expect(f.writeNative).toHaveBeenCalledTimes(4));
    proof.abort();
    expect(sample.revoke).toHaveBeenCalledTimes(1);
    await expect(pending).rejects.toThrow('closed');
    await expect(sample.channel.request('thread/loaded/list')).rejects.toThrow();
    expect(f.writeNative).toHaveBeenCalledTimes(4);
  });

  // activation and the first live frame may share a single socket read
  it('processes a coalesced live frame only after activation and rejects a duplicate cursor', async () => {
    let wired!: Socket;
    const line = '{"method":"warning","params":{"message":"fixture"}}';
    const endpoint = await fake(mockWire((socket, value) => {
      if (value.type === 'activate') {
        wired = socket;
        socket.write(JSON.stringify({ type: 'frame', sequence: 1, line }) + '\n');
      }
    }));
    const sample = await client(endpoint.path);
    expect(await sample.channel.activate(() => true)).toBe(true);
    await vi.waitFor(() => expect(sample.frames).toHaveLength(1));
    expect(sample.frames[0]).toMatchObject({ origin: 'live', sequence: 1 });
    wired.write(JSON.stringify({ type: 'frame', sequence: 1, line }) + '\n');
    await vi.waitFor(() => expect(sample.revoke).toHaveBeenCalledTimes(1));
    expect(sample.frames).toHaveLength(1);
  });
});
