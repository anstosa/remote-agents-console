import { bindCodexConductorBrowserAnswer, createCodexConductorBrowserAuthority, type CodexConductorBrowserAnswer } from '../src/auth/codex-conductor-answer.js';
import { ControlService } from '../src/auth/control.js';
import { CodexConductorAcceptedAnswers } from '../src/transports/codex-conductor-accepted-answers.js';
import { testAuthService, testPassword } from './helpers/auth.js';
import { mkdirSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { codexConductorQuestionPresentation } from '../src/transports/codex-conductor-accepted-answers.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectCodexConductorAgent, type CodexConductorAgentOptions, type CodexConductorRoleCallbackWrite,
  type CodexConductorRoleCompact, type CodexConductorRoleContinuityPort, type CodexConductorSelectionReader, type CodexConductorRoleWrite } from '../src/transports/codex-conductor-agent.js';
import { createHash } from 'node:crypto';
import { listenCodexConductorControl, type CodexConductorControlSocketOptions } from '../src/transports/codex-conductor-control-socket.js';
import { CodexConductorHolderControl } from '../src/transports/codex-conductor-holder-control.js';
import { CodexConductorChannel } from '../src/transports/codex-conductor-channel.js';
import type { StructuredConnection, StructuredEvent } from '../src/transports/structured.js';

const holderId = '12345678-1234-1234-1234-123456789abc';
const generation = 'physical-generation';
const threadId = 'role-thread';
const turnId = 'native-turn-a';
const holderKey = Buffer.alloc(32, 13);
// this isolated role fixture injects authorization while the journal suite tests actual browser capabilities
const fixtureCapability = Object.freeze({}) as CodexConductorBrowserAnswer;
const model = { model: 'role-model', effort: 'medium' };
const metadata = { id: model.model, name: 'Fixture model', provider: 'openai', efforts: [model.effort] };
const selection = { cwd: '/fixture', permissions: 'rac-conductor', approvalPolicy: 'never', contextRefreshSource: 'rac.console' };
const thread = { id: threadId, model: model.model, reasoningEffort: model.effort };
const historical = JSON.stringify({ version: 1, standingDecisions: ['Synthetic historical decision'], openQuestions: [], currentWork: [],
  nextSteps: [], promises: [], watchIds: [], workerIds: [] });
const source = { at: new Date('2026-10-01T00:00:00Z'), workers: [], dispatches: [], busy: [],
  watches: [{ id: 'watch-0123456789ab', kind: 'command', description: 'tool-provided text must not reach developer context' }] };
const cleanup: Array<() => Promise<void>> = [];

// keep test-controlled asynchronous outcomes compatible with the es2022 target
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  // retain settlement hooks without requiring newer promise constructors
  const promise = new Promise<T>((accept, decline) => { resolve = accept; reject = decline; });
  return { promise, resolve, reject };
}

// retire only test-owned controllers, Unix holders and fixture directories
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

// use the real production channel and holder protocol, with synthetic native stdio only
async function fixture(config: { resume?: boolean; admit?: boolean; sandboxTransition?: boolean } = {}) {
  const directory = await mkdtemp('/tmp/rac-role-agent-test-');
  // register cleanup before validating or opening the fixture holder
  cleanup.push(async () => { await rm(directory, { recursive: true, force: true }); });
  const writes: Array<{ id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown }> = [];
  const wireLines: string[] = [];
  const restoreGeneration = '22345678-1234-1234-1234-123456789abc';
  const coldSelection = { contextRefreshSource: 'rac.console' as const, threadId,
    ...(config.sandboxTransition !== true ? {} : { racSandboxTransition: { previousPolicySha256: 'a'.repeat(64),
      nextPolicySha256: 'b'.repeat(64), holderId, restoreGeneration } }) };
  const params = config.resume ? coldSelection : selection;
  const control = new CodexConductorHolderControl({ holderId, generation, key: holderKey,
    selection: { method: config.resume ? 'thread/resume' : 'thread/start', params }, toolCatalog: [{ name: 'fixture_tool', namespace: 'rac' }],
    ...(config.sandboxTransition !== true ? {} : { coldRestore: { generation: restoreGeneration, checkpointSha256: null } }) });
  const confirmQuestion = vi.fn<CodexConductorControlSocketOptions['confirmQuestion']>(() => true);
  const retire = vi.fn(() => undefined);
  const detach = vi.fn(() => undefined);
  const nativeWrite = vi.fn<(line: string, clientRevocations: number) => void>();
  const socket = await listenCodexConductorControl({ directory, control, attestPeer: () => ({ current: () => true }), admitObservation: () => true,
    admitActivation: () => config.admit !== false, confirmQuestion, revoke: retire,
    // retain exact synthetic transport values at the native boundary
    writeNative(line) {
      wireLines.push(line);
      writes.push(JSON.parse(line));
      nativeWrite(line, detach.mock.calls.length);
      return undefined;
    },
  });
  cleanup.push(async () => { await socket.close(); });
  const events: StructuredEvent[] = [];
  let current = true;
  const options: CodexConductorAgentOptions = {
    channel: { path: socket.path, holderId, generation, key: holderKey, after: 0, attestPeer: () => ({ current: () => true }), revoke: detach },
    selection: config.resume ? { kind: 'resume', params: coldSelection } : { kind: 'start', params: selection },
    questionScope: { placeId: 'fixture-place', projectId: 'fixture-project', native: { pid: 27182, startTime: '100', bootId: '11111111-1111-4111-8111-111111111111' } },
    conductorId: 'fixture-conductor', model, catalog: [metadata], current: () => current,
    activate: () => true, verifySelection: () => true, capture: () => source,
    // only the fixture's injected authorization can invoke a checked writer
    async withReleased(owner, enqueue, write, _verified, operator) { operator?.beforeGrant(owner, write); enqueue(); return true; },
    // nominate exactly the one checked callback reply in this isolated fixture
    withCallbackReply(_owner, _callback, _write, enqueue) { enqueue(); return true; },
    async dispatch(call) {
      expect(call).toMatchObject({ holderId, generation, threadId, turnId, name: 'fixture_tool', namespace: 'rac' });
      return call.canDispatch() && call.enqueue({ success: true, contentItems: [{ type: 'inputText', text: 'synthetic result' }] });
    },
    async answer(_question, _fields, send, capability) { if (capability !== fixtureCapability) return false; send(); return true; },
    resolveAnswer: () => true,
    emit(event) { events.push(event); }
  };
  // attach with ephemeral independent fixture proof, not a claim of kernel qualification
  function connect(changes: Partial<CodexConductorAgentOptions> = {}): Promise<StructuredConnection> {
    const pending = connectCodexConductorAgent({ ...options, ...changes });
    void pending.then(agent => { cleanup.push(async () => { agent.close(); }); }, () => undefined);
    return pending;
  }
  // emit one ordered synthetic native frame
  function native(message: unknown) { expect(socket.observeNative(JSON.stringify(message))).toBe(true); }
  // inspect actual stdio output independently of the structured facade
  async function sent(index: number, method?: string) {
    await vi.waitFor(() => expect(writes.length).toBeGreaterThan(index));
    const request = writes[index];
    if (method !== undefined) expect(request.method).toBe(method);
    return request;
  }
  // correlate a synthetic native response to the holder's exact request id
  async function reply(index: number, method: string, result: unknown) {
    const request = await sent(index, method);
    native({ id: request.id, result });
    return request;
  }
  // establish exactly one initialize/selection lifecycle
  async function start(changes: Partial<CodexConductorAgentOptions> = {}) {
    const pending = connect(changes);
    await reply(0, 'initialize', { codexHome: '/role/home' });
    expect(await sent(1, 'initialized')).toEqual({ method: 'initialized' });
    await reply(2, 'thread/start', { thread });
    return await pending;
  }
  // drive one prompt to native in-progress state without simulating transcript delivery
  async function begin(agent: StructuredConnection) {
    const index = writes.length;
    const pending = agent.deliver('synthetic operator input', { clientUserMessageId: 'operator-msg' });
    const request = await reply(index, 'turn/start', { turn: { id: turnId, status: 'inProgress' } });
    expect(await pending).toBe('started');
    return request;
  }
  return { start, connect, begin, reply, sent, native, writes, wireLines, nativeWrite, events, confirmQuestion, retire, detach, options,
    // retire local effect admission without mutating the native fixture
    revoke: () => { current = false; } };
}

// build a fixed synthetic callback, with real native identifiers and no ambient effects
function question() {
  return { id: 41, method: 'item/tool/requestUserInput', params: { threadId, turnId, itemId: 'question-a', isBlocking: false,
    questions: [{ id: 'color', header: 'Fixture', question: 'Choose a synthetic color', options: [{ label: 'Blue', description: 'Synthetic choice' }] }] } };
}

// build an isolated native tool request independently of its eventual response
function toolRequest(id = 29) {
  return { id, method: 'item/tool/call', params: { threadId, turnId, callId: 'fixture-call', tool: 'fixture_tool', namespace: 'rac', arguments: {} } };
}

// reproduce the pinned runtime's native dynamic tool terminal item
function toolCompleted(callId: string, success = true, args: unknown = {}) {
  return { method: 'item/completed', params: { threadId, turnId,
    item: { type: 'dynamicToolCall', id: callId, namespace: 'rac', tool: 'fixture_tool', arguments: args,
      status: success ? 'completed' : 'failed', success } } };
}

// represent more native turns than the protected reader is allowed to request
function longHistory(active = true) {
  return Array.from({ length: 300 }, (_, index) => ({
    id: index === 0 ? turnId : `older-${index}`, status: index === 0 && active ? 'inProgress' : 'completed', items: [],
  }));
}

// feed native newest-first pages over the actual selected-thread request channel
async function sendHistoryTail(f: Awaited<ReturnType<typeof fixture>>, first: number, turns: ReturnType<typeof longHistory>) {
  for (let page = 0; page < 8; page++) {
    const request = await f.reply(first + page, 'thread/turns/list', { data: turns.slice(page * 32, (page + 1) * 32), nextCursor: `older-page-${page + 1}` });
    expect(request.params).toEqual({ threadId, sortDirection: 'desc', itemsView: 'full', limit: 32,
      ...(page === 0 ? {} : { cursor: `older-page-${page}` }) });
  }
}

// compare the committed digest directly to the string at the physical native write boundary
function exactReply(id: number, line: string): CodexConductorRoleCallbackWrite {
  return { method: null, id, lineSha256: createHash('sha256').update(line).digest('hex') };
}

// report an exact native terminal observation, not a transport acknowledgment
function terminal(turn: string, status = 'completed') { return { method: 'turn/completed', params: { threadId, turn: { id: turn, status, error: null } } }; }

describe('dedicated Codex Conductor role connection', () => {
  // attribution requires both the real correlated native response and the proper user-item frame
  it.each(['ack-first', 'echo-first', 'lost-ack', 'substituted-client-id'] as const)('binds operator provenance using %s', async scenario => {
    const f = await fixture();
    const clientId = 'm'.repeat(43);
    const commit = vi.fn(() => true);
    const agent = await f.start({ promptProvenance: { plan: () => ({ clientId, reserve: () => ({ clientId, commit }) }) } });
    const wire = { id: 'native-user-1', type: 'userMessage', clientId: scenario === 'substituted-client-id' ? 's'.repeat(43) : clientId,
      content: [{ type: 'text', text: 'signed browser input', text_elements: [] }] };
    const input = agent.deliver('signed browser input', { clientUserMessageId: 'queue-id', operatorPrompt: { promptId: 'queue-id', proof: 'fixture' } });
    const request = await f.sent(3, 'turn/start');
    expect(request.params?.clientUserMessageId).toBe(clientId);
    const acknowledge = () => f.native({ id: request.id, result: { turn: { id: turnId, status: 'inProgress' } } });
    if (scenario === 'ack-first') acknowledge();
    else f.native({ method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress' } } });
    f.native({ method: 'item/completed', params: { threadId, turnId, item: wire } });
    // without a turn/started notice the coalesced item can precede transcript projection
    if (scenario !== 'ack-first') await vi.waitFor(() => expect(f.events.some(event => event.type === 'transcript')).toBe(true));
    if (scenario === 'lost-ack') {
      expect(commit).not.toHaveBeenCalled();
      agent.close();
      expect(await input).toBe('refused');
      return;
    }
    if (scenario !== 'ack-first') {
      expect(commit).not.toHaveBeenCalled();
      acknowledge();
    }
    expect(await input).toBe('started');
    if (scenario === 'substituted-client-id') expect(commit).not.toHaveBeenCalled();
    else await vi.waitFor(() => expect(commit).toHaveBeenCalledExactlyOnceWith(turnId, wire));
  });

  // allocator refusal before an actual native write slot cannot consume the accepted queue proof
  it('keeps the operator reservation unused when the native allocator refuses', async () => {
    const f = await fixture();
    const clientId = 'p'.repeat(43);
    const reserve = vi.fn(() => ({ clientId, commit: () => true }));
    const agent = await f.start({ promptProvenance: { plan: () => ({ clientId, reserve }) } });
    const blocked = vi.spyOn(CodexConductorChannel.prototype, 'reserveRequest').mockImplementationOnce(() => undefined);
    const prompt = { clientUserMessageId: 'queue-id', operatorPrompt: { promptId: 'queue-id', proof: 'fixture' } };
    try {
      expect(await agent.deliver('same signed browser input', prompt)).toBe('refused');
      expect(reserve).not.toHaveBeenCalled();
      expect(f.writes).toHaveLength(3);
    } finally { blocked.mockRestore(); }
    const restarted = agent.deliver('same signed browser input', prompt);
    await f.reply(3, 'turn/start', { turn: { id: turnId, status: 'inProgress' } });
    expect(await restarted).toBe('started');
    expect(reserve).toHaveBeenCalledOnce();
  });

  // an old callback cannot turn an opaque refusal into permission to retry the same queued input
  it('rejects a deferred no-grant marker outside its synchronous election', async () => {
    const f = await fixture();
    const clientId = 'q'.repeat(43);
    const reserve = vi.fn(() => ({ clientId, commit: () => true }));
    const agent = await f.start({ promptProvenance: { plan: () => ({ clientId, reserve }) },
      async withReleased(owner, _enqueue, write, _verified, operator) {
        await Promise.resolve();
        expect(() => operator?.notGranted(owner, write)).toThrow('held or unavailable');
        return false;
      },
    });
    expect(await agent.deliver('signed browser input', { clientUserMessageId: 'queue-id',
      operatorPrompt: { promptId: 'queue-id', proof: 'fixture' } })).toBe('refused');
    expect(reserve).not.toHaveBeenCalled();
    expect(f.writes).toHaveLength(3);
  });

  // one selected cache read may remain pending alongside the actual native question
  it('reads only the owned selected thread and never times out or answers a pending question', async () => {
    const f = await fixture();
    let port!: CodexConductorRoleContinuityPort;
    const agent = await f.start({ channel: { ...f.options.channel, metadataMs: 300 },
      installContinuity(owned) { port = owned; } });
    await f.begin(agent);
    f.native(question());
    await vi.waitFor(() => expect(f.events.some(event => event.type === 'question')).toBe(true));
    expect(port.position()).toMatchObject({ threadId, epoch: 1 });
    const read = port.read();
    const held = expect(read).rejects.toThrow('held or unavailable');
    expect(await f.sent(4, 'thread/contextRefresh/readback')).toMatchObject({ params: { threadId } });
    await expect(port.read()).rejects.toThrow('held or unavailable');
    await held;
    // a timed-out caller cannot issue another read until the actual native response drains
    await expect(port.read()).rejects.toThrow('held or unavailable');
    expect(f.writes).toHaveLength(5);
    expect(f.events.some(event => event.type === 'question-closed')).toBe(false);
    expect(port.current()).toBe(true);
    expect(await agent.deliver('still blocked by the same question')).toBe('busy');
    const initialCut = port.position().cut;
    await f.reply(4, 'thread/contextRefresh/readback', { status: 'available' });
    await vi.waitFor(() => expect(port.position().cut).toBeGreaterThan(initialCut));
    await expect(Reflect.apply(port.read, port, [{ threadId: 'foreign-thread' }])).rejects.toThrow('held or unavailable');
    const next = port.read();
    await f.reply(5, 'thread/contextRefresh/readback', { status: 'available', snapshot: {} });
    expect(await next).toEqual({ status: 'available', snapshot: {} });
    // closing the controller retires an outstanding read without exposing any late snapshot
    const retired = expect(port.read()).rejects.toThrow();
    await f.sent(6, 'thread/contextRefresh/readback');
    agent.close();
    await retired;
    expect(port.current()).toBe(false);
    expect(() => port.position()).toThrow('held or unavailable');
    await expect(port.read()).rejects.toThrow('held or unavailable');
    expect(f.writes).toHaveLength(7);
    expect(f.writes.filter(frame => frame.id === 41)).toEqual([]);
  });

  // a socket read or presentation is not a durable cursor while a callback remains unresolved
  it('advances the cursor only after the exact accepted turn terminal', async () => {
    const f = await fixture();
    const observeCursor = vi.fn<(sequence: number) => void>();
    const agent = await f.start({ observeCursor });
    await f.begin(agent);
    f.native(question());
    await vi.waitFor(() => expect(f.events.some(event => event.type === 'question')).toBe(true));
    f.native({ method: 'serverRequest/resolved', params: { threadId: 'foreign', requestId: 41 } });
    expect(observeCursor).not.toHaveBeenCalled();
    f.native({ method: 'serverRequest/resolved', params: { threadId, requestId: 41 } });
    await vi.waitFor(() => expect(f.events.some(event => event.type === 'question-closed')).toBe(true));
    expect(observeCursor).not.toHaveBeenCalled();
    f.native(terminal(turnId));
    await vi.waitFor(() => expect(observeCursor.mock.calls).toEqual([[7]]));
  });

  // a terminal can retire local tool delivery without proving the outstanding callback resolved
  it('does not checkpoint over a tool without an exact native resolution', async () => {
    const f = await fixture();
    const observeCursor = vi.fn<(sequence: number) => void>();
    const dispatch = vi.fn(f.options.dispatch);
    const agent = await f.start({ observeCursor, dispatch });
    await f.begin(agent);
    const callbackIndex = f.writes.length;
    f.native(toolRequest());
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
    expect(await f.sent(callbackIndex)).toMatchObject({ id: 29, result: { success: true } });
    f.native(terminal(turnId));
    await vi.waitFor(() => expect(f.events.some(event => event.type === 'turn' && event.turn.type === 'settled')).toBe(true));
    const before = f.writes.length;
    expect(await agent.deliver('next turn')).toBe('refused');
    expect(f.writes).toHaveLength(before);
    expect(observeCursor).not.toHaveBeenCalled();
  });

  // the native controller cannot start without its checked release boundary
  it('refuses startup without mandatory callback admission', async () => {
    const f = await fixture();
    await expect(f.connect({ withCallbackReply: undefined })).rejects.toThrow('held or unavailable');
    expect(f.wireLines).toEqual([]);
  });

  // even a syntactically valid callback result cannot bypass the one-use synchronous latch
  it.each(['deny', 'no-enqueue', 'late', 'duplicate', 'drift', 'throw', 'promise'] as const)(
    'writes no callback bytes for invalid synchronous admission: %s', async mode => {
      const f = await fixture();
      let retained: (() => undefined) | undefined;
      const grant = vi.fn<CodexConductorAgentOptions['withCallbackReply']>((_owner, _callback, _write, enqueue) => {
        retained = enqueue;
        // never nominate a reply when proving a missing synchronous enqueue
        if (mode === 'no-enqueue' || mode === 'late') return true;
        // the actual role callback cannot complete through a promise, even if it later nominates
        if (mode === 'promise') return Promise.resolve().then(enqueue) as unknown as boolean;
        enqueue();
        // all denial and drift cases occur after the latch, but before any transport bytes
        if (mode === 'deny') return false;
        if (mode === 'drift') f.revoke();
        if (mode === 'throw') throw new Error('synthetic grant failure');
        // a factory that swallows its duplicate error still cannot acquire a writer
        if (mode === 'duplicate') expect(() => enqueue()).toThrow('held or unavailable');
        return true;
      });
      const agent = await f.start({ withCallbackReply: grant });
      await f.begin(agent);
      const before = f.wireLines.length;
      f.native(toolRequest());
      await vi.waitFor(() => expect(f.detach).toHaveBeenCalledTimes(1));
      expect(grant).toHaveBeenCalledTimes(1);
      expect(f.wireLines).toHaveLength(before);
      // an escaped nomination is never usable once its synchronous factory has returned
      expect(() => retained!()).toThrow('held or unavailable');
      expect(await agent.deliver('no retry')).toBe('refused');
      expect(f.wireLines).toHaveLength(before);
    });

  // mutation of caller-owned nested result data during admission cannot change the native bytes
  it('grants the exact frozen tool response without carrying raw result text in admission metadata', async () => {
    const f = await fixture();
    const original = 'immutable synthetic result';
    const mutable = { success: true, contentItems: [{ type: 'inputText', text: original }] };
    let retained: (() => undefined) | undefined;
    const grant = vi.fn<CodexConductorAgentOptions['withCallbackReply']>((_owner, _callback, write, enqueue) => {
      expect(write).toEqual(exactReply(29, JSON.stringify({ id: 29, result: mutable })));
      expect(JSON.stringify(write)).not.toContain(original);
      expect(Object.isFrozen(write)).toBe(true);
      mutable.contentItems[0]!.text = 'changed by provider after hash';
      retained = enqueue;
      enqueue();
      return true;
    });
    const agent = await f.start({ withCallbackReply: grant,
      // hand the actual adapter a caller-owned mutable nested result
      async dispatch(call) { return call.enqueue(mutable); } });
    await f.begin(agent);
    const before = f.wireLines.length;
    f.native(toolRequest());
    expect(await f.sent(before)).toMatchObject({ id: 29, result: { contentItems: [{ text: original }] } });
    expect(grant).toHaveBeenCalledWith(expect.objectContaining({ holderId, generation, epoch: 1, threadId }),
      expect.objectContaining({ sequence: expect.any(Number), request: expect.objectContaining({ id: 29, method: 'item/tool/call' }) }),
      exactReply(29, f.wireLines[before]!), expect.any(Function));
    expect(f.wireLines[before]).not.toContain(mutable.contentItems[0]!.text);
    expect(() => retained!()).toThrow('held or unavailable');
    await vi.waitFor(() => expect(f.detach).toHaveBeenCalledTimes(1));
    expect(f.wireLines).toHaveLength(before + 1);
  });

  // a terminal turn without a tool receipt revokes dispatch but cannot authorize a successor
  it.each([false, true])('fences the next turn after an unresolved tool callback (late rejection=%s)', async reject => {
    const f = await fixture();
    const barrier = deferred<void>();
    const grant = vi.fn(f.options.withCallbackReply);
    const dispatch = vi.fn<CodexConductorAgentOptions['dispatch']>(async call => {
      await barrier.promise;
      expect(call.canDispatch()).toBe(false);
      // exercise both completion and rejection after native retirement
      if (reject) throw new Error('synthetic retired gateway rejection');
      return call.enqueue({ success: true, contentItems: [{ type: 'inputText', text: 'late fixture result' }] });
    });
    const agent = await f.start({ withCallbackReply: grant, dispatch });
    await f.begin(agent);
    const before = f.wireLines.length;
    f.native(toolRequest());
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
    f.native({ method: 'serverRequest/resolved', params: { threadId: 'foreign', requestId: 29 } });
    f.native({ method: 'serverRequest/resolved', params: { threadId, requestId: 30 } });
    f.native({ method: 'thread/tokenUsage/updated', params: { threadId, turnId,
      tokenUsage: { last: { totalTokens: 800 }, modelContextWindow: 1000 } } });
    await vi.waitFor(() => expect(f.events.filter(event => event.type === 'usage')).toHaveLength(1));
    expect(dispatch.mock.calls[0]![0].canDispatch()).toBe(true);
    f.native({ method: 'serverRequest/resolved', params: { threadId, requestId: 29 } });
    f.native({ method: 'thread/tokenUsage/updated', params: { threadId, turnId,
      tokenUsage: { last: { totalTokens: 900 }, modelContextWindow: 1000 } } });
    await vi.waitFor(() => expect(f.events.filter(event => event.type === 'usage')).toHaveLength(2));
    expect(dispatch.mock.calls[0]![0].canDispatch()).toBe(true);
    f.native(terminal(turnId));
    await vi.waitFor(() => expect(f.events.some(event => event.type === 'turn' && event.turn.type === 'settled')).toBe(true));
    barrier.resolve();
    // a late rejection must not close the controller through its asynchronous error handler
    if (reject) await expect(dispatch.mock.results[0]!.value).rejects.toThrow('retired gateway rejection');
    else await expect(dispatch.mock.results[0]!.value).resolves.toBe(false);
    expect(grant).not.toHaveBeenCalled();
    expect(f.wireLines).toHaveLength(before);
    expect(await agent.models()).toEqual([metadata]);
    expect(await agent.deliver('next synthetic turn after unresolved tool')).toBe('refused');
    expect(f.wireLines).toHaveLength(before);
  });

  // a real failure on the currently held tool must still retire the connection without writing
  it('closes on a current tool gateway rejection without granting a reply', async () => {
    const f = await fixture();
    const grant = vi.fn(f.options.withCallbackReply);
    const agent = await f.start({ withCallbackReply: grant,
      // reject while the exact native callback is still pending
      async dispatch() { throw new Error('synthetic current gateway rejection'); } });
    await f.begin(agent);
    const before = f.wireLines.length;
    f.native(toolRequest());
    await vi.waitFor(() => expect(f.detach).toHaveBeenCalledTimes(1));
    expect(grant).not.toHaveBeenCalled();
    expect(f.wireLines).toHaveLength(before);
  });

  // non-json or oversized results fail before presenting any digest or invoking a serialization hook
  it.each(['accessor', 'cycle', 'oversized'] as const)('rejects an unbounded or non-json callback result: %s', async mode => {
    const f = await fixture();
    const grant = vi.fn(f.options.withCallbackReply);
    const serialize = vi.fn(() => { throw new Error('caller serialization must not run'); });
    const result: Record<string, unknown> = { success: true, contentItems: [{ type: 'inputText', text: 'synthetic' }] };
    // construct only test-owned malformed values
    if (mode === 'accessor') Object.defineProperty(result, 'toJSON', { enumerable: true, get: serialize });
    if (mode === 'cycle') result.self = result;
    if (mode === 'oversized') result.large = 'x'.repeat(4 * 1024 * 1024);
    const agent = await f.start({ withCallbackReply: grant,
      // attempt to send the malformed value through the sole tool writer
      async dispatch(call) { return call.enqueue(result); } });
    await f.begin(agent);
    const before = f.wireLines.length;
    f.native(toolRequest());
    await vi.waitFor(() => expect(f.detach).toHaveBeenCalledTimes(1));
    expect(grant).not.toHaveBeenCalled();
    expect(serialize).not.toHaveBeenCalled();
    expect(f.wireLines).toHaveLength(before);
  });
  // the durable head receives exact future native bytes before a single stdin write is possible
  it('binds the exact reserved native id and digest before asynchronous release', async () => {
    const f = await fixture();
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    let prepared: CodexConductorRoleWrite | undefined;
    const agent = await f.start({
      // pause only the fixture admission and preserve its exact one-use writer
      async withReleased(_owner, enqueue, write) { prepared = write; await barrier; enqueue(); return true; }
    });
    const prompt = 'synthetic reserved input not stored in admission metadata';
    const delivered = agent.deliver(prompt);
    await vi.waitFor(() => expect(prepared).toBeDefined());
    expect(prepared).toMatchObject({ method: 'turn/start', id: 'rac-conductor-1-3' });
    expect(JSON.stringify(prepared)).not.toContain(prompt);
    expect(f.writes).toHaveLength(3);
    release();
    const request = await f.reply(3, 'turn/start', { turn: { id: turnId, status: 'inProgress' } });
    expect(await delivered).toBe('started');
    expect(prepared!.lineSha256).toBe(createHash('sha256').update(JSON.stringify(request)).digest('hex'));
  });

  // initial admission must inspect native metadata through the same selected protected channel
  it('bounds the selection reader by method, thread and verifier lifetime', async () => {
    const f = await fixture();
    let reader: CodexConductorSelectionReader | undefined;
    const starting = f.start({
      // the verifier consumes only actual responses, not startup-envelope echoes
      async verifySelection(_snapshot, binding, selected) {
        reader = selected;
        expect(selected.kind).toBe('start');
        expect(binding.threadId).toBe(threadId);
        await expect(selected.read('account/read', { refreshToken: true })).rejects.toThrow();
        await expect(selected.read('experimentalFeature/list', { threadId: 'foreign-thread' })).rejects.toThrow();
        await expect(selected.read('turn/start' as never, { threadId })).rejects.toThrow();
        const config = selected.read('config/read', { includeLayers: false });
        await expect(selected.read('model/list', { limit: 32 })).rejects.toThrow();
        expect(await config).toEqual({ config: 'actual fixture readback' });
        expect(await selected.read('experimentalFeature/list', { limit: 64 })).toEqual({ data: [], nextCursor: null });
        return true;
      }
    });
    await f.reply(3, 'config/read', { config: 'actual fixture readback' });
    const features = await f.reply(4, 'experimentalFeature/list', { data: [], nextCursor: null });
    expect(features.params).toEqual({ threadId, limit: 64 });
    const agent = await starting;
    await expect(reader!.read('account/read', { refreshToken: false })).rejects.toThrow();
    expect(f.writes).toHaveLength(5);
    expect(await agent.models()).toEqual([metadata]);
  });

  // an unanswered metadata rpc detaches the controller without answering any native question
  it('bounds a selection metadata response without retaining its reader after timeout', async () => {
    const f = await fixture();
    let reader: CodexConductorSelectionReader | undefined;
    const starting = f.start({ channel: { ...f.options.channel, metadataMs: 250 },
      // deliberately withhold only the metadata response in this fixture
      async verifySelection(_snapshot, _binding, selected) { reader = selected; await selected.read('config/read'); return true; }
    });
    void starting.catch(() => undefined);
    await f.sent(3, 'config/read');
    await expect(starting).rejects.toThrow();
    await expect(reader!.read('model/list')).rejects.toThrow();
    expect(f.writes).toHaveLength(4);
    expect(f.confirmQuestion).not.toHaveBeenCalled();
  });

  // a successful verifier must have actually awaited all of its native observations
  it('does not become ready when a verifier leaves a metadata read outstanding', async () => {
    const f = await fixture();
    const starting = f.start({
      // intentionally abandon a handled read to exercise the ready-state fence
      async verifySelection(_snapshot, _binding, reader) { void reader.read('config/read').catch(() => undefined); return true; }
    });
    await expect(starting).rejects.toThrow();
    expect(f.events.some(event => event.type === 'model')).toBe(false);
    expect(f.writes.some(value => value.method === 'turn/start')).toBe(false);
    expect(f.confirmQuestion).not.toHaveBeenCalled();
  });

  // bounded discovery cannot become an unlimited metadata request pump
  it('holds an exhausted selection reader even if its verifier ignores the refusal', async () => {
    const f = await fixture();
    const starting = f.start({
      // consume the finite legitimate budget and deliberately ignore only its final refusal
      async verifySelection(_snapshot, _binding, reader) {
        // sequential responses cannot allocate a ninety-seventh request
        for (let count = 0; count < 96; count++) await reader.read('config/read', { includeLayers: false });
        await expect(reader.read('config/read', { includeLayers: false })).rejects.toThrow();
        return true;
      }
    });
    void starting.catch(() => undefined);
    // drive actual ordered fixture responses rather than mocking the bounded reader
    for (let count = 0; count < 96; count++) await f.reply(3 + count, 'config/read', {});
    await expect(starting).rejects.toThrow();
    expect(f.writes).toHaveLength(99);
    expect(f.confirmQuestion).not.toHaveBeenCalled();
  }, 20_000);

  // naming changes metadata only and waits for the actual selected thread's readback
  it('renames only an idle selected conversation after durable release and readback', async () => {
    const f = await fixture();
    const agent = await f.start();
    let settled = false;
    const named = agent.renameConversation('Synthetic role name').then(result => { settled = true; return result; });
    const request = await f.reply(3, 'thread/name/set', {});
    expect(request.params).toEqual({ threadId, name: 'Synthetic role name' });
    expect(settled).toBe(false);
    expect(await agent.deliver('metadata change is still pending')).toBe('busy');
    await f.reply(4, 'thread/read', { thread: { ...thread, name: 'Synthetic role name' } });
    expect(await named).toBe(true);
    expect(f.events).toContainEqual({ type: 'conversation', id: threadId, name: 'Synthetic role name' });
    expect(f.writes).toHaveLength(5);
  });

  // an uncertain metadata write closes this controller rather than asserting success
  it('refuses an unproved rename and preserves idle, busy and revoked fences', async () => {
    const f = await fixture();
    const agent = await f.start();
    expect(await agent.renameConversation('bad\nname')).toBe(false);
    await f.begin(agent);
    expect(await agent.renameConversation('busy name')).toBe(false);
    f.native(terminal(turnId));
    await vi.waitFor(() => expect(f.events.some(event => event.type === 'turn' && event.turn.type === 'settled')).toBe(true));
    const next = f.writes.length;
    const named = agent.renameConversation('Intended name');
    await f.reply(next, 'thread/name/set', {});
    await f.reply(next + 1, 'thread/read', { thread: { ...thread, name: 'Different native name' } });
    expect(await named).toBe(false);
    expect(await agent.deliver('held after mismatched native readback')).toBe('refused');
    expect(f.events).not.toContainEqual({ type: 'conversation', id: threadId, name: 'Intended name' });
    f.revoke();
    expect(await agent.renameConversation('revoked name')).toBe(false);
  });

  // a durable admission cannot keep a callable writer after the metadata operation returns
  it('never sends a denied rename or lets its saved writer run later', async () => {
    const f = await fixture();
    let retained: (() => undefined) | undefined;
    const agent = await f.start({
      // retain the test writer deliberately but do not authorize its effect
      async withReleased(_owner, write) { retained = write; return false; }
    });
    expect(await agent.renameConversation('Not admitted')).toBe(false);
    expect(retained).toBeTypeOf('function');
    expect(() => retained!()).toThrow();
    expect(f.writes).toHaveLength(3);
  });

  // loss after the exact native write is held even when the name itself is harmless
  it('closes an uncertain rename rather than sending a readback or retry', async () => {
    const f = await fixture();
    const agent = await f.start({
      // simulate a lost durable settlement after the sole checked writer ran
      async withReleased(_owner, write) { write(); return false; }
    });
    expect(await agent.renameConversation('Unknown outcome')).toBe(false);
    expect(await f.sent(3, 'thread/name/set')).toMatchObject({ params: { threadId, name: 'Unknown outcome' } });
    expect(await agent.renameConversation('Unknown outcome')).toBe(false);
    expect(await agent.deliver('must remain held')).toBe('refused');
    expect(f.writes).toHaveLength(4);
  });

  // shared usage normalization retains the role's exact live thread and turn fence
  it('reports native context usage only from its authenticated live turn', async () => {
    const f = await fixture();
    const agent = await f.start();
    const tokenUsage = { last: { totalTokens: 81_000 }, modelContextWindow: 180_000 };
    f.native({ method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage } });
    await f.begin(agent);
    f.native({ method: 'thread/tokenUsage/updated', params: { threadId: 'other-thread', turnId, tokenUsage } });
    f.native({ method: 'thread/tokenUsage/updated', params: { threadId, turnId: 'other-turn', tokenUsage } });
    f.native({ method: 'thread/tokenUsage/updated', params: { threadId, tokenUsage } });
    f.native({ method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage: { last: { totalTokens: -1 } } } });
    f.native({ method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage } });
    await vi.waitFor(() => expect(f.events.filter(event => event.type === 'usage')).toEqual([
      { type: 'usage', usage: { cost: 0, contextTokens: 81_000, contextPercent: 45 } }
    ]));
    f.native(terminal(turnId));
    await vi.waitFor(() => expect(f.events.some(event => event.type === 'turn' && event.turn.type === 'settled')).toBe(true));
    f.native({ method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage } });
    const next = f.writes.length;
    const delivered = agent.deliver('next synthetic input');
    await f.reply(next, 'turn/start', { turn: { id: 'next-native-turn', status: 'inProgress' } });
    expect(await delivered).toBe('started');
    expect(f.events.filter(event => event.type === 'usage')).toHaveLength(1);
  });

  // genuine native frames stream normal transcript progress without creating effects
  it('streams only the live selected turn and clears unfinished thinking at its exact terminal', async () => {
    const f = await fixture();
    const dispatch = vi.fn(f.options.dispatch);
    const agent = await f.start({ dispatch });
    await f.begin(agent);
    const item = (method: 'item/started' | 'item/completed', value: unknown) => f.native({ method, params: { threadId, turnId, item: value } });
    const delta = (method: string, itemId: string, delta: string, nativeThread = threadId, nativeTurn = turnId) =>
      f.native({ method, params: { threadId: nativeThread, turnId: nativeTurn, itemId, delta } });
    item('item/started', { id: 'live-thought', type: 'reasoning' });
    delta('item/reasoning/summaryTextDelta', 'live-thought', 'synthetic thinking');
    delta('item/reasoning/textDelta', 'live-thought', 'foreign thread', 'different-thread');
    delta('item/reasoning/textDelta', 'live-thought', 'foreign turn', threadId, 'different-turn');
    delta('item/agentMessage/delta', 'assistant-stream', 'synthetic ');
    delta('item/agentMessage/delta', 'assistant-stream', 'output');
    item('item/started', { id: 'live-command', type: 'commandExecution', command: 'echo fixture', status: 'inProgress' });
    delta('item/commandExecution/outputDelta', 'unknown-command', 'not a tool');
    delta('item/commandExecution/outputDelta', 'live-command', 'synthetic command output');
    await vi.waitFor(() => {
      expect(f.events).toContainEqual({ type: 'transcript', item: { id: 'live-thought', kind: 'thinking', text: 'synthetic thinking', live: true } });
      expect(f.events).toContainEqual({ type: 'transcript', item: { id: 'assistant-stream', kind: 'message', role: 'assistant', text: 'synthetic output' } });
      expect(f.events).toContainEqual({ type: 'transcript', item: { id: 'live-command', kind: 'tool', name: 'Run', summary: 'echo fixture',
        state: 'running', output: 'synthetic command output' } });
    });
    item('item/completed', { id: 'live-command', type: 'commandExecution', command: 'echo fixture', status: 'completed' });
    delta('item/commandExecution/outputDelta', 'live-command', 'late command');
    item('item/completed', { id: 'assistant-stream', type: 'agentMessage', phase: 'final_answer', text: 'authoritative answer' });
    delta('item/agentMessage/delta', 'assistant-stream', 'late answer');
    f.native(terminal(turnId));
    await vi.waitFor(() => expect(f.events).toContainEqual({ type: 'turn', turn: { type: 'settled', message: 'authoritative answer' } }));
    expect(f.events.filter(event => event.type === 'transcript' && event.item.id === 'live-command').at(-1))
      .toMatchObject({ item: { state: 'done', output: 'synthetic command output' } });
    expect(f.events.filter(event => event.type === 'transcript' && event.item.id === 'live-thought').at(-1))
      .toEqual({ type: 'transcript', item: { id: 'live-thought', kind: 'thinking', text: 'synthetic thinking' } });
    expect(f.events.filter(event => event.type === 'transcript' && event.item.id === 'assistant-stream').at(-1))
      .toMatchObject({ item: { text: 'authoritative answer' } });
    expect(JSON.stringify(f.events)).not.toMatch(/foreign (thread|turn)|late (command|answer)|not a tool/u);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('opens once, sends bounded application context, and dispatches only the exact live native call', async () => {
    const f = await fixture();
    const dispatch = vi.fn(f.options.dispatch);
    const agent = await f.start({ dispatch });
    const request = await f.begin(agent);
    expect(JSON.stringify(request.params)).not.toContain(source.watches[0].description);
    expect(request.params).toMatchObject({ threadId, clientUserMessageId: 'operator-msg',
      additionalContext: { 'rac.console': { kind: 'application', value: expect.stringContaining('watch-0123456789ab') } } });
    expect(await agent.deliver('not a second turn')).toBe('busy');
    const index = f.writes.length;
    f.native({ id: 29, method: 'item/tool/call', params: { threadId, turnId, callId: 'model-call', tool: 'fixture_tool', namespace: 'rac', arguments: { synthetic: true } } });
    expect(await f.sent(index)).toMatchObject({ id: 29, result: { success: true } });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0][0]).toMatchObject({ nativeRequestId: 29, callId: 'model-call', arguments: { synthetic: true } });
    f.native(toolCompleted('model-call', true, { synthetic: true }));
    f.native({ method: 'item/completed', params: { threadId, turnId, item: { id: 'assistant-a', type: 'agentMessage', phase: 'final_answer', text: 'synthetic reply' } } });
    f.native(terminal(turnId));
    await vi.waitFor(() => expect(f.events).toContainEqual({ type: 'turn', turn: { type: 'settled', message: 'synthetic reply' } }));
    expect(await agent.models()).toEqual([metadata]);
    expect(await agent.setModel({ model: 'other' })).toBe(false);
    expect(await agent.newConversation()).toBe(false);
    expect(await agent.steer('not admitted')).toBe(false);
    expect(f.writes.filter(request => request.method !== undefined).map(request => request.method)).toEqual(['initialize', 'initialized', 'thread/start', 'turn/start']);
  });

  it('will not handshake before activation or send a turn after authority drifts during durable admission', async () => {
    const refused = await fixture();
    await expect(refused.connect({ activate: () => false })).rejects.toThrow('held or unavailable');
    expect(refused.writes).toEqual([]);
    const f = await fixture();
    const agent = await f.start({ async withReleased(_owner, write) { await Promise.resolve(); f.revoke(); write(); return true; } });
    expect(await agent.deliver('no stale delivery')).toBe('refused');
    expect(f.writes.map(request => request.method)).toEqual(['initialize', 'initialized', 'thread/start']);
  });

  it('requires an explicit complete operator answer, blocks new tools while held and closes on native resolution', async () => {
    const f = await fixture();
    const authorize = vi.fn(f.options.answer);
    const dispatch = vi.fn(f.options.dispatch);
    const grant = vi.fn(f.options.withCallbackReply);
    const agent = await f.start({ answer: authorize, dispatch, withCallbackReply: grant });
    await f.begin(agent);
    f.native(question());
    await vi.waitFor(() => expect(f.events.some(event => event.type === 'question')).toBe(true));
    const asked = f.events.find(event => event.type === 'question')!;
    expect(asked.question).not.toHaveProperty('expiresAt');
    const index = f.writes.length;
    expect(await agent.answerNative?.(asked.question.id, { color: 'Blue' })).toBe(false);
    expect(await agent.answerNative?.(asked.question.id, { color: 'Blue' }, true)).toBe(false);
    expect(await agent.answerConductorNative?.(asked.question.id, { color: 'not a native choice' }, fixtureCapability)).toBe(false);
    expect(await agent.answerConductorNative?.(asked.question.id, { color: 'Blue' }, {} as CodexConductorBrowserAnswer)).toBe(false);
    expect(await agent.answer(asked.question.id, { dismiss: true }, true)).toBe(false);
    expect(await agent.cancel()).toBeUndefined();
    expect(await agent.deliver('blocked')).toBe('busy');
    expect(f.writes).toHaveLength(index);
    f.native({ id: 42, method: 'item/tool/call', params: { threadId, turnId, callId: 'post-question', tool: 'fixture_tool', namespace: 'rac', arguments: {} } });
    expect(await f.sent(index)).toMatchObject({ id: 42, result: { success: false } });
    expect(dispatch).not.toHaveBeenCalled();
    expect(grant.mock.calls[0]![2]).toEqual(exactReply(42, f.wireLines[index]!));
    f.native(toolCompleted('post-question', false));
    expect(await agent.answerConductorNative?.(asked.question.id, { color: 'Blue' }, fixtureCapability)).toBe(true);
    expect(await f.sent(index + 1)).toMatchObject({ id: 41, result: { answers: { color: { answers: ['Blue'] } } } });
    expect(await agent.answerConductorNative?.(asked.question.id, { color: 'Blue' }, fixtureCapability)).toBe(false);
    expect(f.events.some(event => event.type === 'question-closed')).toBe(false);
    expect(authorize).toHaveBeenCalledTimes(2);
    const observed = authorize.mock.calls[1]![0];
    expect(authorize.mock.calls[1]![4]).toBe(grant.mock.calls[1]![2]);
    expect(authorize.mock.calls[1]![4]).toEqual(exactReply(41, f.wireLines[index + 1]!));
    expect(JSON.stringify(grant.mock.calls[1]![2])).not.toContain('Blue');
    const { questionId, ...display } = observed.observation;
    expect(codexConductorQuestionPresentation(display, observed.request)).toBe(questionId);
    expect(observed).toMatchObject({ id: asked.question.id, nativeRequestId: 41, observation: { ownerAgentId: 'fixture-conductor', epoch: 1, cut: 0 } });
    expect(f.confirmQuestion).toHaveBeenCalledTimes(1);
    f.native({ method: 'serverRequest/resolved', params: { threadId, requestId: 41 } });
    await vi.waitFor(() => expect(f.events).toContainEqual({ type: 'question-closed', id: asked.question.id }));
  });

  // a parent authorization failure after the first actual socket write has uncertain disposition
  it('retires a question controller after an attempted authorized write fails without retrying', async () => {
    const f = await fixture();
    const index = 4;
    const agent = await f.start({
      // fail only after the fixture's native writer has physically received the reply
      async answer(_question, _answers, enqueue) {
        enqueue();
        await f.sent(index);
        throw new Error('synthetic after-write failure');
      }
    });
    await f.begin(agent);
    f.native(question());
    await vi.waitFor(() => expect(f.events.some(event => event.type === 'question')).toBe(true));
    const asked = f.events.find(event => event.type === 'question')!;
    expect(await agent.answerConductorNative?.(asked.question.id, { color: 'Blue' }, fixtureCapability)).toBe(false);
    await vi.waitFor(() => expect(f.detach).toHaveBeenCalledTimes(1));
    expect(await agent.answerConductorNative?.(asked.question.id, { color: 'Blue' }, fixtureCapability)).toBe(false);
    expect(f.wireLines).toHaveLength(index + 1);
    expect(f.confirmQuestion).toHaveBeenCalledTimes(1);
    expect(f.events.some(event => event.type === 'question-closed')).toBe(false);
  });

  // native resolution retires the old parent writer before allowing another turn
  it('ignores a delayed parent answer rejection after native resolution and a new turn starts', async () => {
    const f = await fixture();
    const completion = deferred<boolean>();
    const resolved = vi.fn(() => true);
    const agent = await f.start({ resolveAnswer: resolved,
      // keep only the synthetic parent outcome pending after its exact physical write
      async answer(_question, _answers, enqueue) { enqueue(); return await completion.promise; }
    });
    await f.begin(agent);
    f.native(question());
    await vi.waitFor(() => expect(f.events.some(event => event.type === 'question')).toBe(true));
    const asked = f.events.find(event => event.type === 'question')!;
    const before = f.wireLines.length;
    const answer = agent.answerConductorNative?.(asked.question.id, { color: 'Blue' }, fixtureCapability);
    expect(await f.sent(before)).toMatchObject({ id: 41, result: { answers: { color: { answers: ['Blue'] } } } });
    f.native({ method: 'serverRequest/resolved', params: { threadId, requestId: 41 } });
    f.native(terminal(turnId));
    await vi.waitFor(() => expect(f.events.some(event => event.type === 'turn' && event.turn.type === 'settled')).toBe(true));
    expect(resolved).toHaveBeenCalledTimes(1);
    const successor = 'successor-turn';
    const next = agent.deliver('new synthetic turn');
    await f.reply(before + 1, 'turn/start', { turn: { id: successor, status: 'inProgress' } });
    expect(await next).toBe('started');
    completion.reject(new Error('late synthetic parent failure'));
    expect(await answer).toBe(false);
    expect(f.detach).not.toHaveBeenCalled();
    expect(f.wireLines).toHaveLength(before + 2);
    f.native(terminal(successor));
    await vi.waitFor(() => expect(f.events.filter(event => event.type === 'turn' && event.turn.type === 'settled')).toHaveLength(2));
  });

  // exercise the real opaque browser decision, role channel and independent durable host consumer together
  it('delivers one browser-authorized native answer through independently reconstructed host provenance', async () => {
    const f = await fixture();
    const root = await mkdtemp('/tmp/rac-role-browser-');
    cleanup.push(async () => { await rm(root, { recursive: true, force: true }); });
    const path = join(root, 'accepted');
    mkdirSync(path, { mode: 0o700 });
    const pinned = statSync(path, { bigint: true });
    const directory = { path, device: String(pinned.dev), inode: String(pinned.ino), uid: Number(pinned.uid) };
    const auth = await testAuthService();
    const control = new ControlService();
    const session = (await auth.login(testPassword, auth.bootstrap()))!;
    expect(await control.claimInitial(session.id)).toBe(true);
    const expected = new URL('https://agents.example.com');
    const issuer = createCodexConductorBrowserAuthority(auth, control, expected);
    const scope = { ...f.options.questionScope, ownerAgentId: f.options.conductorId, holderId, generation };
    const parent = new CodexConductorAcceptedAnswers(directory, holderKey, scope, issuer.authority);
    const host = new CodexConductorAcceptedAnswers(directory, holderKey, scope);
    cleanup.push(async () => { parent.close(); host.close(); });
    // host coordinates are measured by its own callback tracker, never supplied by the browser
    f.confirmQuestion.mockImplementation((request, result, lease, projection) => {
      const fields = (result as { answers: Record<string, { answers: string[] }> }).answers;
      const answers = Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, value.answers[0]!]));
      const display = { ...scope, epoch: lease.epoch, cut: projection.cut, frame: projection.frame };
      const questionId = codexConductorQuestionPresentation(display, request)!;
      return host.consumeDispatch({ ...display, questionId }, request, answers, () => true);
    });
    const agent = await f.start({
      // the role cannot replace browser consent with its legacy operator boolean
      answer: (question, answers, enqueue, capability) => parent.acceptAndDispatch(capability, question.observation, question.request, answers, () => true, enqueue),
      resolveAnswer: (question, frame) => parent.resolve(question.observation, question.request, frame, () => true)
    });
    await f.begin(agent);
    f.native(question());
    await vi.waitFor(() => expect(f.events.some(event => event.type === 'question')).toBe(true));
    const asked = f.events.find(event => event.type === 'question')!;
    const answers = { color: 'Blue' };
    const route = { agentId: scope.ownerAgentId, questionId: asked.question.id, answers };
    const cap = issuer.authorize(session, { host: expected.host, origin: expected.origin, cookie: auth.sign(session), csrf: session.csrf }, route)!;
    expect(bindCodexConductorBrowserAnswer(cap, route, scope.placeId, scope.projectId, () => true)).toBe(true);
    const before = f.writes.length;
    expect(await agent.answerNative?.(asked.question.id, answers, true)).toBe(false);
    expect(await agent.answerConductorNative?.(asked.question.id, answers, {} as CodexConductorBrowserAnswer)).toBe(false);
    expect(f.writes).toHaveLength(before);
    expect(await agent.answerConductorNative?.(asked.question.id, answers, cap)).toBe(true);
    expect(await f.sent(before)).toMatchObject({ id: 41, result: { answers: { color: { answers: ['Blue'] } } } });
    expect(readdirSync(path).map(name => name.split('.')[1]).sort()).toEqual(['accepted', 'dispatch-unknown', 'spent']);
    expect(await agent.answerConductorNative?.(asked.question.id, answers, cap)).toBe(false);
    expect(f.events.some(event => event.type === 'question-closed')).toBe(false);
    f.native({ method: 'serverRequest/resolved', params: { threadId, requestId: 41 } });
    await vi.waitFor(() => expect(f.events).toContainEqual({ type: 'question-closed', id: asked.question.id }));
    expect(readdirSync(path).map(name => name.split('.')[1]).sort()).toEqual(['accepted', 'dispatch-unknown', 'resolved', 'spent']);
    expect(f.confirmQuestion).toHaveBeenCalledTimes(1);
  });

  it('reattaches with paginated read-only reconciliation without reinitializing or replaying a tool', async () => {
    const f = await fixture();
    const initialDispatch = vi.fn(f.options.dispatch);
    const first = await f.start({ dispatch: initialDispatch });
    await f.begin(first);
    f.native({ id: 29, method: 'item/tool/call', params: { threadId, turnId, callId: 'precut-operation', tool: 'fixture_tool', namespace: 'rac', arguments: {} } });
    expect(await f.sent(4)).toMatchObject({ id: 29, result: { success: true } });
    expect(initialDispatch).toHaveBeenCalledTimes(1);
    f.native(toolCompleted('precut-operation'));
    f.native(question());
    await vi.waitFor(() => expect(f.events.some(event => event.type === 'question')).toBe(true));
    const asked = f.events.find(event => event.type === 'question')!;
    first.close();
    await vi.waitFor(() => expect(f.retire).toHaveBeenCalledTimes(1));
    const dispatch = vi.fn(f.options.dispatch);
    const activate = vi.fn(async () => true);
    const next = f.connect({ selection: { kind: 'attach', threadId }, activate, dispatch });
    await f.reply(5, 'thread/read', { thread });
    await f.reply(6, 'thread/turns/list', { data: [{ id: turnId, status: 'inProgress', items: [
      { id: 'retained-command', type: 'commandExecution', command: 'echo fixture', status: 'inProgress', aggregatedOutput: 'already seen ' },
    ] }], nextCursor: 'page-2' });
    const page = await f.reply(7, 'thread/turns/list', { data: [{ id: 'prior-turn', status: 'completed', items: [] }], nextCursor: null });
    expect(page.params).toMatchObject({ cursor: 'page-2', itemsView: 'full', sortDirection: 'desc' });
    const second = await next;
    expect(activate).toHaveBeenCalledWith(expect.objectContaining({ questions: [expect.objectContaining({ request: expect.objectContaining({ id: 41 }) })] }), threadId, turnId);
    const displayed = f.events.filter(event => event.type === 'question').map(event => event.question.id);
    expect(displayed).toHaveLength(2);
    expect(displayed[0]).toBe(asked.question.id);
    expect(displayed[1]).not.toBe(asked.question.id);
    // resume a running command's presentation without resurrecting its tool request
    f.native({ method: 'item/commandExecution/outputDelta', params: { threadId, turnId, itemId: 'retained-command', delta: 'continuation' } });
    await vi.waitFor(() => expect(f.events).toContainEqual({ type: 'transcript', item: { id: 'retained-command', kind: 'tool', name: 'Run',
      summary: 'echo fixture', state: 'running', output: 'already seen continuation' } }));
    expect(await second.answerConductorNative?.(asked.question.id, { color: 'Blue' }, fixtureCapability)).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
    expect(f.writes.filter(request => request.method !== undefined).map(request => request.method)).toEqual(['initialize', 'initialized', 'thread/start', 'turn/start', 'thread/read', 'thread/turns/list', 'thread/turns/list']);
    expect(await second.deliver('no extra input')).toBe('busy');
  });

  // a live question remains attached to the newest turn even when the older transcript exceeds the paging ceiling
  it('reattaches to a long conversation with a leading history omission notice and the same pending question', async () => {
    const f = await fixture();
    const initial = await f.start();
    await f.begin(initial);
    f.native(question());
    await vi.waitFor(() => expect(f.events.filter(event => event.type === 'question')).toHaveLength(1));
    initial.close();
    await vi.waitFor(() => expect(f.retire).toHaveBeenCalledTimes(1));
    const active = vi.fn(async () => true);
    const attach = f.connect({ selection: { kind: 'attach', threadId }, activate: active });
    await f.reply(4, 'thread/read', { thread });
    const turns = longHistory();
    await sendHistoryTail(f, 5, turns);
    const next = await attach;
    const history = f.events.find(event => event.type === 'history');
    expect(history?.type === 'history' && history.items[0]).toMatchObject({ kind: 'notice', text: 'Earlier history is not shown.' });
    expect(history?.type === 'history' && history.items[1]).toMatchObject({ id: `${turns[255]!.id}:settled` });
    expect(history?.type === 'history' && history.items).toHaveLength(256);
    expect(active).toHaveBeenCalledWith(expect.objectContaining({ questions: [expect.objectContaining({ request: expect.objectContaining({ id: 41 }) })] }), threadId, turnId);
    expect(f.events.filter(event => event.type === 'question')).toHaveLength(2);
    expect(await next.deliver('preserve the existing question')).toBe('busy');
    expect(f.writes.filter(frame => frame.method === 'turn/start')).toHaveLength(1);
  });

  it('submits one exact interrupt and does not report cancellation before the native terminal', async () => {
    const f = await fixture();
    const agent = await f.start();
    await f.begin(agent);
    let completed = false;
    const pending = agent.cancel().then(result => { completed = true; return result; });
    await f.reply(4, 'turn/interrupt', {});
    expect(completed).toBe(false);
    expect(await agent.cancel()).toBeUndefined();
    f.native(terminal(turnId, 'interrupted'));
    expect(await pending).toEqual([]);
    expect(f.events).toContainEqual({ type: 'turn', turn: { type: 'aborted' } });
  });

  it.each([false, true])('requires the exact null-turn cold applied receipt with sandbox transition %s', async sandboxTransition => {
    const f = await fixture({ resume: true, sandboxTransition });
    const coldGeneration = sandboxTransition ? '22345678-1234-1234-1234-123456789abc' : 'cold-generation';
    const applied = vi.fn(async () => true);
    const grant = vi.fn(f.options.withCallbackReply);
    const restored = f.connect({ restoration: async () => ({ generation: coldGeneration }), applied, withCallbackReply: grant });
    await f.reply(0, 'initialize', { codexHome: '/role/home' });
    await f.sent(1, 'initialized');
    const request = await f.sent(2, 'thread/resume');
    const params = { threadId, turnId: null, sourceId: 'rac.console', windowId: 'cold-window', reason: 'resume' };
    f.native({ id: 17, method: 'thread/contextRefresh/request', params });
    expect(await f.sent(3)).toMatchObject({ id: 17, result: { generation: coldGeneration, context: { kind: 'application' } } });
    expect(grant).toHaveBeenCalledWith(expect.objectContaining({ threadId }),
      expect.objectContaining({ request: expect.objectContaining({ id: 17, params }) }), exactReply(17, f.wireLines[3]!), expect.any(Function));
    expect(JSON.stringify(grant.mock.calls[0]![2])).not.toContain(coldGeneration);
    f.native({ method: 'thread/contextRefresh/applied', params: { ...params, requestId: 17, generation: coldGeneration,
      liveDigest: 'forged-native-live', historicalDigest: 'forged-native-history' } });
    f.native({ id: request.id, result: { thread } });
    await f.reply(4, 'thread/turns/list', { data: [{ id: 'prior-turn', status: 'completed', items: [] }], nextCursor: null });
    expect(await restored).toBeDefined();
    expect(applied).toHaveBeenCalledWith(expect.objectContaining({ threadId }), { ...params, requestId: 17, generation: coldGeneration,
      historicalDigest: undefined, liveDigest: expect.stringMatching(/^[a-f0-9]{64}$/u) }, expect.any(Number));
    expect(f.writes.filter(row => row.method !== undefined).map(row => row.method)).toEqual(['initialize', 'initialized', 'thread/resume', 'thread/turns/list']);
  });

  // malformed policy capabilities never open a native control channel
  it.each(['holder', 'digest', 'unknown'])('rejects a cold transition with invalid %s', async variant => {
    const f = await fixture({ resume: true, sandboxTransition: true });
    const transition = { previousPolicySha256: 'a'.repeat(64), nextPolicySha256: 'b'.repeat(64),
      holderId, restoreGeneration: '22345678-1234-1234-1234-123456789abc' };
    // exercise only an untrusted selector copy rather than changing the sealed holder
    if (variant === 'holder') transition.holderId = '32345678-1234-1234-1234-123456789abc';
    if (variant === 'digest') transition.nextPolicySha256 = transition.previousPolicySha256;
    if (variant === 'unknown') Object.assign(transition, { config: {} });
    await expect(f.connect({ selection: { kind: 'resume', params: { threadId, contextRefreshSource: 'rac.console', racSandboxTransition: transition } },
      restoration: async () => ({ generation: transition.restoreGeneration }), applied: () => true })).rejects.toThrow('held or unavailable');
    expect(f.writes).toEqual([]);
  });

  // a cold sandbox change cannot substitute a generation after the sealed selection
  it('rejects a transition restoration with the wrong generation before callback release', async () => {
    const f = await fixture({ resume: true, sandboxTransition: true });
    const applied = vi.fn(() => true);
    const restored = f.connect({ restoration: async () => ({ generation: 'different-generation' }), applied });
    void restored.catch(() => undefined);
    await f.reply(0, 'initialize', { codexHome: '/role/home' });
    await f.sent(2, 'thread/resume');
    f.native({ id: 17, method: 'thread/contextRefresh/request',
      params: { threadId, turnId: null, sourceId: 'rac.console', windowId: 'cold-window', reason: 'resume' } });
    await expect(restored).rejects.toThrow('held or unavailable');
    expect(await f.sent(3)).toMatchObject({ id: 17, error: { code: -32000 } });
    expect(applied).not.toHaveBeenCalled();
  });

  // the separate fixed pre-write refusal is not a successful result or a grant attempt
  it('keeps the known pre-write refresh refusal separate from callback result admission', async () => {
    const f = await fixture({ resume: true });
    const grant = vi.fn(f.options.withCallbackReply);
    const restored = f.connect({ withCallbackReply: grant, applied: () => true,
      // refuse capture before any callback result can be prepared
      restoration: () => { throw new Error('synthetic restoration unavailable'); } });
    void restored.catch(() => undefined);
    await f.reply(0, 'initialize', { codexHome: '/role/home' });
    await f.sent(2, 'thread/resume');
    f.native({ id: 17, method: 'thread/contextRefresh/request',
      params: { threadId, turnId: null, sourceId: 'rac.console', windowId: 'cold-window', reason: 'resume' } });
    await expect(restored).rejects.toThrow('held or unavailable');
    expect(await f.sent(3)).toMatchObject({ id: 17, error: { code: -32000 } });
    expect(f.nativeWrite).toHaveBeenLastCalledWith(f.wireLines[3], 0);
    expect(f.detach).toHaveBeenCalledTimes(1);
    expect(f.events.some(event => event.type === 'model' || event.type === 'conversation')).toBe(false);
    expect(grant).not.toHaveBeenCalled();
    expect(f.wireLines).toHaveLength(4);
  });

  // terminal refusal retains the physical transport while disabling the role before the acknowledgement
  it('holds all local readiness without revoking the peer before a live native refresh refusal', async () => {
    const f = await fixture();
    const grant = vi.fn(f.options.withCallbackReply);
    const agent = await f.start({ withCallbackReply: grant,
      // refuse before capture can prepare a response or generation
      restoration: () => { throw new Error('synthetic live restoration unavailable'); } });
    await f.begin(agent);
    const during: Array<Promise<unknown>> = [];
    const before = f.wireLines.length;
    f.nativeWrite.mockImplementation((line, clientRevocations) => {
      const message = JSON.parse(line) as { id?: number; error?: unknown };
      // inspect local behavior before the real fixture holder can send the acknowledgement
      if (message.id === 21 && message.error !== undefined) {
        expect(clientRevocations).toBe(0);
        during.push(agent.models(), agent.deliver('must not start during the terminal exchange'), agent.renameConversation('must not rename'));
      }
    });
    f.native({ id: 21, method: 'thread/contextRefresh/request',
      params: { threadId, turnId, sourceId: 'rac.console', windowId: 'live-window' } });
    expect(await f.sent(before)).toMatchObject({ id: 21, error: { code: -32000 } });
    expect(await Promise.all(during)).toEqual([[], 'refused', false]);
    await vi.waitFor(() => expect(f.detach).toHaveBeenCalledTimes(1));
    expect(grant).not.toHaveBeenCalled();
    expect(f.wireLines).toHaveLength(before + 1);
  });

  // helper preparation can refresh actual cached metadata without consuming the next compact id
  it('keeps native compaction unreserved until the helper and its scoped reads finish', async () => {
    const f = await fixture();
    let port!: CodexConductorRoleContinuityPort;
    const prepared = Object.freeze({ marker: 'fixture-helper-result' });
    const compact = vi.fn<NonNullable<CodexConductorAgentOptions['compact']>>(async operation => {
      expect(operation.prepared).toBe(prepared);
      expect(operation.nativeRequestId).toBe('rac-conductor-1-7');
      expect(operation.source?.turns).toEqual([{ id: 'older-turn', status: 'completed', items: [] }]);
      await expect(port.read()).rejects.toThrow('held or unavailable');
      return false;
    });
    const prepareCompact = vi.fn<NonNullable<CodexConductorAgentOptions['prepareCompact']>>(async (owner, request, reader) => {
      expect(owner.threadId).toBe(threadId);
      expect(request.instructions).toBe('fixture focus');
      expect(reader.source).toMatchObject({ threadId, epoch: 1, from: 2, cut: 5 });
      await expect(port.read()).rejects.toThrow('held or unavailable');
      await expect(reader.read('thread/contextRefresh/readback', { threadId: 'other-thread' })).rejects.toThrow('held or unavailable');
      expect(await reader.read('thread/contextRefresh/readback')).toMatchObject({ status: 'available' });
      return prepared;
    });
    const agent = await f.start({ prepareCompact, compact, restoration: () => ({}), applied: () => true,
      installContinuity(owned) { port = owned; } });
    const running = agent.compact({ instructions: 'fixture focus' });
    await f.reply(3, 'thread/read', { thread });
    await f.reply(4, 'thread/turns/list', { data: [{ id: 'older-turn', status: 'completed', items: [] }], nextCursor: null });
    await f.reply(5, 'thread/contextRefresh/readback', { status: 'available' });
    expect(await f.sent(6, 'thread/contextRefresh/readback')).toMatchObject({ id: 'rac-conductor-1-6' });
    expect(await agent.deliver('must wait for helper')).toBe('busy');
    expect(compact).not.toHaveBeenCalled();
    await f.reply(6, 'thread/contextRefresh/readback', { status: 'available' });
    expect(await running).toMatch(/held or unavailable/u);
    expect(compact).toHaveBeenCalledTimes(1);
    expect(f.writes.some(write => write.method === 'thread/compact/start' || write.method === 'turn/start')).toBe(false);
  });

  // the native helper source binds a recent idle tail before the next write can be reserved
  it('prepares long idle histories from exactly eight newest-first pages and marks what was not read', async () => {
    const f = await fixture();
    const turns = longHistory(false);
    const prepared = Object.freeze({});
    const prepareCompact = vi.fn<NonNullable<CodexConductorAgentOptions['prepareCompact']>>(async (_owner, _request, reader) => {
      expect(reader.source).toMatchObject({ threadId, epoch: 1, olderHistoryOmitted: true });
      expect(reader.source.turns).toEqual(turns.slice(0, 256).reverse());
      expect(reader.cached).toEqual({ status: 'available' });
      return prepared;
    });
    const compact = vi.fn<NonNullable<CodexConductorAgentOptions['compact']>>(async operation => {
      expect(operation.prepared).toBe(prepared);
      expect(operation.source?.olderHistoryOmitted).toBe(true);
      return false;
    });
    const agent = await f.start({ prepareCompact, compact, restoration: () => ({}), applied: () => true });
    const running = agent.compact({});
    await f.reply(3, 'thread/read', { thread });
    await sendHistoryTail(f, 4, turns);
    await f.reply(12, 'thread/contextRefresh/readback', { status: 'available' });
    expect(await running).toMatch(/held or unavailable/u);
    expect(prepareCompact).toHaveBeenCalledOnce();
    expect(compact).toHaveBeenCalledOnce();
    expect(f.writes.filter(write => write.method === 'thread/turns/list')).toHaveLength(8);
    expect(f.writes.some(write => write.method === 'thread/compact/start')).toBe(false);
  });

  // observer history changes during pagination cannot be mistaken for a stable native cut
  it('refuses promotion when the actual turn changes between newest-first pages', async () => {
    const f = await fixture();
    const first = await f.start();
    await f.begin(first);
    first.close();
    await vi.waitFor(() => expect(f.retire).toHaveBeenCalledTimes(1));
    const activate = vi.fn(async () => true);
    const attach = f.connect({ selection: { kind: 'attach', threadId }, activate });
    await f.reply(4, 'thread/read', { thread });
    await f.reply(5, 'thread/turns/list', { data: [longHistory()[0]], nextCursor: 'older-page' });
    f.native({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
    await f.reply(6, 'thread/turns/list', { data: [longHistory()[1]], nextCursor: null });
    await expect(attach).rejects.toThrow('held or unavailable');
    expect(activate).not.toHaveBeenCalled();
  });

  it('allows only the journal to consume the reserved compact write and waits for item, terminal and applied evidence', async () => {
    const f = await fixture();
    let expose!: (operation: CodexConductorRoleCompact) => void;
    const selected = new Promise<CodexConductorRoleCompact>(resolve => { expose = resolve; });
    let complete!: (value: boolean) => void;
    const settled = new Promise<boolean>(resolve => { complete = resolve; });
    const observed = vi.fn<NonNullable<CodexConductorAgentOptions['observeLifecycle']>>(() => undefined);
    const applied = vi.fn(async () => true);
    const grant = vi.fn(f.options.withCallbackReply);
    let port!: CodexConductorRoleContinuityPort;
    const agent = await f.start({ compact: async operation => { expose(operation); return await settled; },
      restoration: async () => ({ generation: 'compact-generation', historicalContext: { kind: 'untrusted', value: historical } }),
      // this synthetic capture must read on the exact pending compact refresh before replying
      async capture() { expect(await port.read()).toEqual({ status: 'available' }); return source; },
      applied, observeLifecycle: observed, withCallbackReply: grant, installContinuity(owned) { port = owned; } });
    const result = agent.compact({ instructions: 'synthetic focus' });
    const operation = await selected;
    expect(f.writes).toHaveLength(3);
    expect(await agent.deliver('compaction holds input')).toBe('busy');
    expect(operation.nativeRequestId).toMatch(/^rac-conductor-/u);
    expect(() => operation.writeExact(operation.line + ' ')).toThrow('held or unavailable');
    operation.writeExact(operation.line);
    expect(() => operation.writeExact(operation.line)).toThrow('held or unavailable');
    await f.reply(3, 'thread/compact/start', {});
    await operation.response;
    await expect(port.read()).rejects.toThrow('held or unavailable');
    f.native({ method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress' } } });
    const params = { threadId, turnId, sourceId: 'rac.console', windowId: 'compact-window' };
    f.native({ id: 15, method: 'thread/contextRefresh/request', params });
    expect(await f.reply(4, 'thread/contextRefresh/readback', { status: 'available' })).toMatchObject({ params: { threadId } });
    expect(await f.sent(5)).toMatchObject({ id: 15, result: { generation: 'compact-generation', historicalContext: { kind: 'untrusted', value: historical } } });
    expect(grant.mock.calls[0]![2]).toEqual(exactReply(15, f.wireLines[5]!));
    expect(JSON.stringify(grant.mock.calls[0]![2])).not.toContain(historical);
    // the start observes activity but cannot announce a compacted conversation
    f.native({ method: 'item/started', params: { threadId, turnId, item: { id: 'compacted-item', type: 'contextCompaction' } } });
    f.native({ method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage: { last: { totalTokens: 50 }, modelContextWindow: 100 } } });
    await vi.waitFor(() => expect(f.events.some(event => event.type === 'usage')).toBe(true));
    expect(f.events.some(event => event.type === 'transcript' && event.item.id === 'compacted-item')).toBe(false);
    f.native({ method: 'thread/contextRefresh/applied', params: { ...params, requestId: 15, generation: 'compact-generation' } });
    f.native({ method: 'item/completed', params: { threadId, turnId, item: { id: 'compacted-item', type: 'contextCompaction' } } });
    f.native(terminal(turnId));
    await vi.waitFor(() => expect(observed.mock.calls.map(entry => entry[1].type)).toEqual(['started', 'compacted', 'terminal']));
    expect(f.events).toContainEqual({ type: 'transcript', item: { id: 'compacted-item', kind: 'notice',
      text: 'Codex compacted the conversation', tone: 'info' } });
    complete(true);
    expect(await result).toBeUndefined();
    expect(applied).toHaveBeenCalledTimes(1);
    expect(f.writes.filter(row => row.method === 'thread/compact/start')).toHaveLength(1);
    expect(f.writes.filter(row => row.method === 'turn/start')).toHaveLength(0);
  });
  it('cancels an unused compact reservation but closes after an unknown attempted write, without retry', async () => {
    const ignored = await fixture();
    const first = await ignored.start({ applied: () => true, restoration: () => ({}), compact: async () => true });
    expect(await first.compact({})).toMatch(/held or unavailable/u);
    expect(ignored.writes).toHaveLength(3);
    // the first next prompt proves the unused reservation did not consume an allocator id
    await ignored.begin(first);
    const uncertain = await fixture();
    const second = await uncertain.start({ applied: () => true, restoration: () => ({}), compact: async operation => {
      operation.writeExact(operation.line);
      await uncertain.sent(3, 'thread/compact/start');
      throw new Error('synthetic journal settlement unavailable');
    } });
    expect(await second.compact({})).toMatch(/held or unavailable/u);
    await uncertain.sent(3, 'thread/compact/start');
    expect(await second.compact({})).toMatch(/held or unavailable/u);
    expect(await second.deliver('uncertain history must stay held')).toBe('refused');
    expect(uncertain.writes.filter(row => row.method === 'thread/compact/start')).toHaveLength(1);
  });

});
