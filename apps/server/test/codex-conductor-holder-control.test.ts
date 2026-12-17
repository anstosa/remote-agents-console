import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { CodexConductorHolderControl, codexConductorControllerMac, codexConductorRequestId, type CodexConductorLease, type CodexConductorNativeSettlement, takeCodexConductorNativeSettlement } from '../src/transports/codex-conductor-holder-control.js';

const key = Buffer.alloc(32, 93);
const threadId = 'thread-1';
const turnId = 'turn-1';
const sourceId = 'rac.console';
const catalog = [{ name: 'report', namespace: 'console' }];
const threadStart = { cwd: '/project', permissions: 'rac-conductor', approvalPolicy: 'never', contextRefreshSource: sourceId };
const threadResume = { threadId, contextRefreshSource: sourceId };
const initial = { clientInfo: { name: 'rac-conductor', version: '1' }, capabilities: { experimentalApi: true } };
const input = { threadId, input: [{ type: 'text', text: 'fixture', text_elements: [] }] };
const turn = { id: turnId, status: 'inProgress' };
const tool = { threadId, turnId, callId: 'call-1', namespace: 'console', tool: 'report', arguments: {} };
const application = { generation: 'fixture-2', context: { kind: 'application', value: 'current' } };
const window = { threadId, turnId, windowId: 'window-1', sourceId };
const question = {
  threadId, turnId, itemId: 'question-1', isBlocking: true, questions: [
    { id: 'q', header: 'operator', question: 'Choose explicitly', options: [{ label: 'A', description: '' }, { label: 'B', description: '' }] }
  ]
};

// construct an isolated role controller with explicit transport bounds
function fixture(options: { resume?: boolean; replayFrames?: number; replayBytes?: number } = {}) {
  const generation = randomUUID();
  const control = new CodexConductorHolderControl({
    holderId: 'holder-1', generation, key, toolCatalog: catalog,
    selection: options.resume === true ? { method: 'thread/resume', params: threadResume } : { method: 'thread/start', params: threadStart },
    replayFrames: options.replayFrames, replayBytes: options.replayBytes
  });
  const write = vi.fn<(_line: string) => undefined>();
  return { control, generation, write };
}

type Fixture = ReturnType<typeof fixture>;

// bind one connection and freeze the attested replay range
function attach(f: Fixture, connection = Symbol('socket'), after = 0) {
  const challenge = f.control.challenge(connection, randomUUID(), after)!;
  const attached = f.control.acquire(connection, challenge.challengeId, codexConductorControllerMac(key, challenge))!;
  return { ...attached, connection };
}

// make a native-observed frame, independent of the client sender
function native(f: Fixture, message: unknown) {
  return f.control.observeNative(JSON.stringify(message))!;
}

// use this owner's exact client request namespace
function send(f: Fixture, lease: CodexConductorLease, sequence: number, method: string, params: unknown) {
  const id = codexConductorRequestId(lease, sequence);
  return f.control.forward(lease, JSON.stringify({ id, method, params }), f.write);
}

// initialize one elected controller before selecting the fixed thread
function bootstrap(f: Fixture) {
  const attached = attach(f);
  expect(f.control.activate(attached.lease, attached.cut)).toBe(true);
  expect(send(f, attached.lease, 1, 'initialize', initial)).toBe(true);
  native(f, { id: codexConductorRequestId(attached.lease, 1), result: { version: 'fixture' } });
  expect(f.control.forward(attached.lease, '{"method":"initialized"}', f.write)).toBe(true);
  return attached;
}

// choose the ordinary initial role thread and emit its real turn lifecycle
function start(f: Fixture) {
  const attached = bootstrap(f);
  expect(send(f, attached.lease, 2, 'thread/start', threadStart)).toBe(true);
  native(f, { id: codexConductorRequestId(attached.lease, 2), result: { thread: { id: threadId } } });
  expect(send(f, attached.lease, 3, 'turn/start', input)).toBe(true);
  native(f, { method: 'turn/started', params: { threadId, turn } });
  native(f, { id: codexConductorRequestId(attached.lease, 3), result: { turn } });
  return attached;
}

// exercise the holder gate without production sockets or model effects
describe('Codex Conductor holder controller', () => {
  // a sealed policy exception cannot be retargeted or attached to an ordinary resume
  it('accepts only the exact cold holder transition coordinates', () => {
    const holderId = randomUUID();
    const restoreGeneration = randomUUID();
    const racSandboxTransition = { previousPolicySha256: 'a'.repeat(64), nextPolicySha256: 'b'.repeat(64), holderId, restoreGeneration };
    const options = { holderId, generation: randomUUID(), key, toolCatalog: catalog,
      selection: { method: 'thread/resume' as const, params: { ...threadResume, racSandboxTransition } },
      coldRestore: { generation: restoreGeneration, checkpointSha256: null } };
    expect(() => new CodexConductorHolderControl(options)).not.toThrow();
    expect(() => new CodexConductorHolderControl({ ...options, coldRestore: undefined })).toThrow();
    expect(() => new CodexConductorHolderControl({ ...options, holderId: randomUUID() })).toThrow();
    expect(() => new CodexConductorHolderControl({ ...options, coldRestore: { ...options.coldRestore, generation: randomUUID() } })).toThrow();
    expect(() => new CodexConductorHolderControl({ ...options, selection: { ...options.selection,
      params: { ...options.selection.params, racSandboxTransition: { ...racSandboxTransition, config: {} } } } })).toThrow();
  });

  // native receipts are opaque, one-use and owned by the exact physical control instance
  it('issues a source-bound settlement only after an exact successful native rpc response', () => {
    const f = fixture();
    const owner = start(f);
    const other = fixture();
    expect(send(f, owner.lease, 4, 'turn/interrupt', { threadId, turnId })).toBe(true);
    const line = f.write.mock.calls.at(-1)![0];
    const observed = native(f, { id: codexConductorRequestId(owner.lease, 4), result: {} });
    const proof = observed.settlement!;
    expect(proof).toBeDefined();
    expect(Object.keys(proof)).toEqual([]);
    expect(takeCodexConductorNativeSettlement(other.control.nativeSettlementSource(), proof)).toBeUndefined();
    expect(takeCodexConductorNativeSettlement(f.control.nativeSettlementSource(), { ...proof } as CodexConductorNativeSettlement)).toBeUndefined();
    expect(takeCodexConductorNativeSettlement(f.control.nativeSettlementSource(), proof)).toEqual({
      holderId: 'holder-1', generation: f.generation, lease: { epoch: 1, cut: 0 },
      frame: { method: 'turn/interrupt', id: codexConductorRequestId(owner.lease, 4), lineSha256: createHash('sha256').update(line).digest('hex') },
      nativeFrame: observed.frame.sequence, kind: 'rpc-result',
    });
    expect(takeCodexConductorNativeSettlement(f.control.nativeSettlementSource(), proof)).toBeUndefined();
    expect(native(f, { id: codexConductorRequestId(owner.lease, 4), result: {} }).settlement).toBeUndefined();
  });

  // local acceptance, generic turn terminal and unattempted resolution cannot erase uncertain dispatches
  it('settles an attempted question only on its exact native resolved frame', () => {
    const f = fixture();
    const owner = start(f);
    const request = native(f, { id: 7, method: 'item/tool/requestUserInput', params: question }).request!;
    const claim = f.control.claimCallback(owner.lease, request)!;
    expect(f.control.replyToQuestion(owner.lease, claim, { answers: { q: { answers: ['B'] } } }, () => true, f.write)).toBe(true);
    const line = f.write.mock.calls.at(-1)![0];
    expect(native(f, { method: 'serverRequest/resolved', params: { threadId: 'other', requestId: 7 } }).settlement).toBeUndefined();
    expect(native(f, { method: 'serverRequest/resolved', params: { threadId, requestId: 8 } }).settlement).toBeUndefined();
    const observed = native(f, { method: 'serverRequest/resolved', params: { threadId, requestId: 7 } });
    expect(takeCodexConductorNativeSettlement(f.control.nativeSettlementSource(), observed.settlement!)).toEqual({
      holderId: 'holder-1', generation: f.generation, lease: { epoch: 1, cut: 0 }, frame: { method: null, id: 7,
        lineSha256: createHash('sha256').update(line).digest('hex') }, nativeFrame: observed.frame.sequence, kind: 'question-resolved', callbackHigh: 7,
    });
    expect(native(f, { method: 'serverRequest/resolved', params: { threadId, requestId: 7 } }).settlement).toBeUndefined();
  });

  // errors are not presumed to document absence of a logical effect
  it('does not mint settlement for an error response or an unanswered cancelled question', () => {
    const f = fixture();
    const owner = start(f);
    expect(send(f, owner.lease, 4, 'turn/interrupt', { threadId, turnId })).toBe(true);
    expect(native(f, { id: codexConductorRequestId(owner.lease, 4), error: { code: -32000, message: 'synthetic unknown outcome' } }).settlement).toBeUndefined();
    native(f, { id: 7, method: 'item/tool/requestUserInput', params: question });
    expect(native(f, { method: 'serverRequest/resolved', params: { threadId, requestId: 7 } }).settlement).toBeUndefined();
    expect(native(f, { method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } }).settlement).toBeUndefined();
  });

  // a generic success-shaped value is not the typed native acknowledgement for an admitted mutation
  it.each([null, false, { unexpected: true }])('does not settle an invalid native empty acknowledgement %j', result => {
    const f = fixture();
    const owner = start(f);
    expect(send(f, owner.lease, 4, 'turn/interrupt', { threadId, turnId })).toBe(true);
    expect(f.control.observeNative(JSON.stringify({ id: codexConductorRequestId(owner.lease, 4), result }))).toBeUndefined();
    expect(send(f, owner.lease, 5, 'turn/interrupt', { threadId, turnId })).toBe(false);
  });

  // manual settlement needs the independent item, generation, terminal and rpc acknowledgement in either order
  it.each([true, false])('settles a manual compact only after its full native barrier with ack first=%s', ackFirst => {
    const f = fixture();
    const owner = bootstrap(f);
    expect(send(f, owner.lease, 2, 'thread/start', threadStart)).toBe(true);
    native(f, { id: codexConductorRequestId(owner.lease, 2), result: { thread: { id: threadId } } });
    expect(send(f, owner.lease, 3, 'thread/compact/start', { threadId })).toBe(true);
    const line = f.write.mock.calls.at(-1)![0];
    // an rpc result by itself does not erase the manual operation
    if (ackFirst) expect(native(f, { id: codexConductorRequestId(owner.lease, 3), result: {} }).settlement).toBeUndefined();
    native(f, { method: 'turn/started', params: { threadId, turn } });
    native(f, { method: 'item/completed', params: { threadId, turnId, item: { id: 'compact-item', type: 'contextCompaction' } } });
    const request = native(f, { id: 7, method: 'thread/contextRefresh/request', params: window }).request!;
    expect(f.control.reply(owner.lease, f.control.claimCallback(owner.lease, request)!, application, f.write)).toBe(true);
    const refreshLine = f.write.mock.calls.at(-1)![0];
    expect(native(f, { method: 'serverRequest/resolved', params: { threadId, requestId: 7 } }).settlement).toBeUndefined();
    const applied = native(f, { method: 'thread/contextRefresh/applied', params: { ...window, requestId: 7, generation: application.generation } });
    expect(takeCodexConductorNativeSettlement(f.control.nativeSettlementSource(), applied.settlement!)).toMatchObject({
      kind: 'refresh-applied', nativeFrame: applied.frame.sequence, callbackHigh: 7,
      frame: { method: null, id: 7, lineSha256: createHash('sha256').update(refreshLine).digest('hex') },
    });
    let completed = native(f, { method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
    // a delayed rpc acknowledgement must still be observed after the terminal event
    if (!ackFirst) {
      expect(completed.settlement).toBeUndefined();
      completed = native(f, { id: codexConductorRequestId(owner.lease, 3), result: {} });
    }
    expect(takeCodexConductorNativeSettlement(f.control.nativeSettlementSource(), completed.settlement!)).toMatchObject({
      kind: 'compact-completed', nativeFrame: completed.frame.sequence, lease: { epoch: 1, cut: 0 },
      frame: { method: 'thread/compact/start', id: codexConductorRequestId(owner.lease, 3), lineSha256: createHash('sha256').update(line).digest('hex') },
    });
    expect(send(f, owner.lease, 4, 'turn/start', input)).toBe(true);
  });

  // undefined request and execution fields must never compare equal as a same-turn item proof
  it('does not adopt a pre-start compaction item that omits its native turn', () => {
    const f = fixture();
    const owner = bootstrap(f);
    expect(send(f, owner.lease, 2, 'thread/start', threadStart)).toBe(true);
    native(f, { id: codexConductorRequestId(owner.lease, 2), result: { thread: { id: threadId } } });
    expect(send(f, owner.lease, 3, 'thread/compact/start', { threadId })).toBe(true);
    expect(native(f, { method: 'item/completed', params: { threadId, item: { id: 'unbound-item', type: 'contextCompaction' } } }).settlement).toBeUndefined();
    native(f, { id: codexConductorRequestId(owner.lease, 3), result: {} });
    native(f, { method: 'turn/started', params: { threadId, turn } });
    const request = native(f, { id: 7, method: 'thread/contextRefresh/request', params: window }).request!;
    expect(f.control.reply(owner.lease, f.control.claimCallback(owner.lease, request)!, application, f.write)).toBe(true);
    native(f, { method: 'thread/contextRefresh/applied', params: { ...window, requestId: 7, generation: application.generation } });
    expect(f.control.observeNative(JSON.stringify({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } }))).toBeUndefined();
    expect(send(f, owner.lease, 4, 'turn/start', input)).toBe(false);
  });

  // neither an absent item nor a missing installed generation can certify a successful compact
  it.each(['item', 'applied'])('holds a manual terminal missing its %s evidence', missing => {
    const f = fixture();
    const owner = bootstrap(f);
    expect(send(f, owner.lease, 2, 'thread/start', threadStart)).toBe(true);
    native(f, { id: codexConductorRequestId(owner.lease, 2), result: { thread: { id: threadId } } });
    expect(send(f, owner.lease, 3, 'thread/compact/start', { threadId })).toBe(true);
    native(f, { id: codexConductorRequestId(owner.lease, 3), result: {} });
    native(f, { method: 'turn/started', params: { threadId, turn } });
    // supply only the independent half that is not intentionally missing
    if (missing !== 'item') native(f, { method: 'item/completed', params: { threadId, turnId, item: { id: 'compact-item', type: 'contextCompaction' } } });
    // a valid native generation without an item still cannot complete a manual barrier
    if (missing !== 'applied') {
      const request = native(f, { id: 7, method: 'thread/contextRefresh/request', params: window }).request!;
      expect(f.control.reply(owner.lease, f.control.claimCallback(owner.lease, request)!, application, f.write)).toBe(true);
      native(f, { method: 'thread/contextRefresh/applied', params: { ...window, requestId: 7, generation: application.generation } });
    }
    expect(f.control.observeNative(JSON.stringify({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } }))).toBeUndefined();
    expect(send(f, owner.lease, 4, 'turn/start', input)).toBe(false);
  });

  // metadata writes share the selected idle owner without widening the generic rpc surface
  it('admits only one exact idle rename without policy or thread overrides', () => {
    const f = fixture();
    const attached = bootstrap(f);
    expect(send(f, attached.lease, 2, 'thread/start', threadStart)).toBe(true);
    native(f, { id: codexConductorRequestId(attached.lease, 2), result: { thread: { id: threadId } } });
    expect(send(f, attached.lease, 3, 'thread/name/set', { threadId: 'foreign', name: 'Fixture' })).toBe(false);
    expect(send(f, attached.lease, 3, 'thread/name/set', { threadId, name: 'Fixture', permissions: 'full-access' })).toBe(false);
    expect(send(f, attached.lease, 3, 'thread/name/set', { threadId, name: 'bad\nname' })).toBe(false);
    expect(send(f, attached.lease, 3, 'thread/name/set', { threadId, name: 'Fixture' })).toBe(true);
    expect(send(f, attached.lease, 4, 'thread/name/set', { threadId, name: 'Concurrent' })).toBe(false);
    expect(send(f, attached.lease, 4, 'turn/start', input)).toBe(false);
    native(f, { id: codexConductorRequestId(attached.lease, 3), result: {} });
    expect(send(f, attached.lease, 4, 'turn/start', input)).toBe(true);
    native(f, { id: codexConductorRequestId(attached.lease, 4), result: { turn } });
    expect(send(f, attached.lease, 5, 'thread/name/set', { threadId, name: 'Busy' })).toBe(false);
    expect(f.control.release(attached.lease)).toBe(true);
    const observer = attach(f);
    expect(send(f, observer.lease, 1, 'thread/name/set', { threadId, name: 'Observer' })).toBe(false);
  });

  // proofs bind the lease epoch, boot generation, socket and cursor
  it('consumes one exact proof and cannot displace a live writer', () => {
    const f = fixture();
    const owner = Symbol('socket');
    const other = Symbol('other');
    const nonce = randomUUID();
    const challenge = f.control.challenge(owner, nonce, 0)!;
    expect(f.control.challenge(owner, nonce, 0)).toBeUndefined();
    expect(f.control.challenge(other, nonce, 1)).toBeUndefined();
    const mac = codexConductorControllerMac(key, challenge);
    expect(f.control.acquire(other, challenge.challengeId, mac)).toBeUndefined();
    expect(f.control.acquire(owner, challenge.challengeId, codexConductorControllerMac(key, { ...challenge, after: 1 }))).toBeUndefined();
    expect(f.control.acquire(owner, challenge.challengeId, mac)).toBeUndefined();

    const elected = attach(f, owner);
    expect(f.control.challenge(other, randomUUID(), 0)).toBeUndefined();
    f.control.disconnected(other);
    expect(f.control.challenge(other, randomUUID(), 0)).toBeUndefined();
    expect(f.control.release({ epoch: elected.lease.epoch })).toBe(false);
    expect(f.control.release(elected.lease)).toBe(true);
    const successor = attach(f, other);
    expect(successor.lease.epoch).toBe(elected.lease.epoch + 1);
    expect(f.control.release(elected.lease)).toBe(false);
    expect(send(f, elected.lease, 1, 'initialize', initial)).toBe(false);
    expect(JSON.stringify(f.control)).not.toContain(key.toString('hex'));
  });

  // a superseded valid challenge cannot be revived after ownership advances
  it('invalidates all competing challenges when a writer acquires', () => {
    const f = fixture();
    const first = Symbol();
    const second = Symbol();
    const candidate = f.control.challenge(second, randomUUID(), 0)!;
    const active = attach(f, first);
    expect(f.control.release(active.lease)).toBe(true);
    expect(f.control.acquire(second, candidate.challengeId, codexConductorControllerMac(key, candidate))).toBeUndefined();
  });

  // replay must freeze a cut, then catch up if real events arrive during reconcile
  it('requires a contiguous current cut and does not trust claimed future ACKs', () => {
    const f = fixture();
    const first = attach(f);
    expect(f.control.activate(first.lease, 0)).toBe(true);
    const one = native(f, { method: 'warning', params: {} }).frame;
    expect(f.control.acknowledge(first.lease, one.sequence)).toBe(false);
    expect(f.control.offer(first.lease, { ...one })).toBe(false);
    expect(f.control.offer(first.lease, one)).toBe(true);
    expect(f.control.acknowledge(first.lease, one.sequence)).toBe(true);
    f.control.disconnected(first.connection);
    const two = native(f, { method: 'warning', params: {} }).frame;
    const next = attach(f, Symbol(), one.sequence);
    expect(next.cut).toBe(two.sequence);
    expect(next.replay).toEqual([two]);
    const three = native(f, { method: 'warning', params: {} }).frame;
    expect(f.control.activate(next.lease, next.cut)).toBe(false);
    const caught = f.control.catchUp(next.lease, next.cut)!;
    expect(caught.replay).toEqual([three]);
    expect(f.control.catchUp(next.lease, next.cut)).toBeUndefined();
    expect(f.control.activate(next.lease, caught.cut)).toBe(false);
    expect(f.control.acknowledge(next.lease, caught.cut)).toBe(true);
    expect(f.control.activate(next.lease, caught.cut)).toBe(true);
    expect(f.control.offer(first.lease, three)).toBe(false);
  });

  // an evicted prefix is an unavailable recovery, not an empty trace
  it('refuses missing replay coverage and bounded byte overflow', () => {
    const f = fixture({ replayFrames: 1 });
    native(f, { method: 'warning', params: {} });
    native(f, { method: 'warning', params: {} });
    const owner = Symbol();
    const challenge = f.control.challenge(owner, randomUUID(), 0)!;
    expect(f.control.acquire(owner, challenge.challengeId, codexConductorControllerMac(key, challenge))).toBeUndefined();

    const tiny = fixture({ replayBytes: 16 });
    native(tiny, { method: 'warning', params: {} });
    const second = tiny.control.challenge(owner, randomUUID(), 0)!;
    expect(tiny.control.acquire(owner, second.challengeId, codexConductorControllerMac(key, second))).toBeUndefined();
  });

  // observer reads are allowed but explicit writes require activation
  it('lets an observer reconcile the current thread without forwarding mutations', () => {
    const f = fixture();
    const first = start(f);
    f.control.disconnected(first.connection);
    const observer = attach(f);
    const priorWrites = f.write.mock.calls.length;
    expect(send(f, observer.lease, 1, 'turn/interrupt', { threadId, turnId })).toBe(false);
    // the actual holder rejects these even if a client bypasses the channel validator
    for (const [method, params] of [
      ['account/read', { refreshToken: false }],
      ['account/read', undefined],
      ['model/list', {}],
      ['config/read', { includeLayers: false }],
      ['experimentalFeature/list', { threadId }],
      ['thread/read', { threadId, includeTurns: true }],
    ] as const) {
      expect(send(f, observer.lease, 1, method, params)).toBe(false);
    }
    expect(f.write).toHaveBeenCalledTimes(priorWrites);
    expect(send(f, observer.lease, 1, 'thread/read', { threadId, includeTurns: false })).toBe(true);
    native(f, { id: codexConductorRequestId(observer.lease, 1), result: { thread: { id: threadId } } });
    const caught = f.control.catchUp(observer.lease, observer.cut)!;
    expect(f.control.acknowledge(observer.lease, caught.cut)).toBe(true);
    expect(f.control.activate(observer.lease, caught.cut)).toBe(true);
    expect(send(f, observer.lease, 2, 'turn/interrupt', { threadId, turnId })).toBe(true);
  });

  // name allowlisting alone must not permit a role to widen the effect policy
  it('rejects shell, filesystem, account mutation and parameter widening', () => {
    const f = fixture();
    const selected = bootstrap(f);
    expect(send(f, selected.lease, 2, 'thread/start', { ...threadStart, permissions: 'full-access' })).toBe(false);
    expect(send(f, selected.lease, 2, 'thread/resume', threadResume)).toBe(false);
    expect(send(f, selected.lease, 2, 'account/read', { refreshToken: true })).toBe(false);
    expect(send(f, selected.lease, 2, 'config/read', { cwd: '/unreviewed' })).toBe(false);
    expect(send(f, selected.lease, 2, 'model/list', { modelProvider: 'other' })).toBe(false);
    expect(send(f, selected.lease, 2, 'thread/start', threadStart)).toBe(true);
    native(f, { id: codexConductorRequestId(selected.lease, 2), result: { thread: { id: threadId } } });
    // exercise forbidden methods on a genuinely selected role thread
    for (const method of ['thread/shellCommand', 'process/spawn', 'fs/readFile', 'thread/fork', 'thread/inject_items', 'review/start', 'thread/realtime/start', 'config/value/write', 'account/login/start']) {
      expect(send(f, selected.lease, 3, method, { threadId })).toBe(false);
    }
    expect(send(f, selected.lease, 3, 'thread/read', { threadId: 'outside' })).toBe(false);
    expect(send(f, selected.lease, 3, 'turn/start', { ...input, cwd: '/unreviewed' })).toBe(false);
    expect(send(f, selected.lease, 3, 'turn/start', { ...input, sandboxPolicy: { type: 'dangerFullAccess' } })).toBe(false);
    expect(send(f, selected.lease, 3, 'turn/start', { ...input, input: [{ type: 'localImage', path: '/credential' }] })).toBe(false);
    expect(send(f, selected.lease, 3, 'turn/start', { ...input, additionalContext: { 'other.source': { kind: 'application', value: 'bad' } } })).toBe(false);
    expect(send(f, selected.lease, 3, 'turn/start', { ...input, additionalContext: { [sourceId]: application.context } })).toBe(true);
    expect(send(f, selected.lease, 3, 'turn/start', input)).toBe(false);
    expect(send(f, selected.lease, 4, 'thread/compact/start', { threadId })).toBe(false);
  });

  // direct responses do not grant authority and claimed callbacks remain one-shot
  it('validates exact tool names, turn bindings, callback identity and result shape', () => {
    const f = fixture();
    const attached = start(f);
    const observed = native(f, { id: 7, method: 'item/tool/call', params: tool }).request!;
    const item = { type: 'dynamicToolCall', id: tool.callId, namespace: tool.namespace, tool: tool.tool, arguments: tool.arguments,
      status: 'completed', success: true };
    const complete = { method: 'item/completed', params: { threadId, turnId, item } };
    expect(f.control.forward(attached.lease, '{"id":7,"result":{"success":true}}', f.write)).toBe(false);
    expect(f.control.claimCallback(attached.lease, { ...observed })).toBeUndefined();
    const claim = f.control.claimCallback(attached.lease, observed)!;
    expect(f.control.claimCallback(attached.lease, observed)).toBeUndefined();
    expect(f.control.holdsCallback(attached.lease, claim)).toBe(true);
    expect(f.control.reply(attached.lease, claim, { success: true, contentItems: [{ type: 'inputImage', imageUrl: 'http://unauthorized' }] }, f.write)).toBe(false);
    const result = { success: true, contentItems: [{ type: 'inputText', text: 'result' }] };
    expect(f.control.reply(attached.lease, claim, result, f.write)).toBe(true);
    expect(f.control.reply(attached.lease, claim, result, f.write)).toBe(false);
    expect(f.control.holdsCallback(attached.lease, claim)).toBe(false);
    expect(native(f, { method: 'serverRequest/resolved', params: { threadId, requestId: 7 } }).settlement).toBeUndefined();
    expect(native(f, { ...complete, method: 'item/started' }).settlement).toBeUndefined();
    expect(native(f, { ...complete, params: { ...complete.params, threadId: 'other-thread' } }).settlement).toBeUndefined();
    expect(native(f, { ...complete, params: { ...complete.params, turnId: 'other-turn' } }).settlement).toBeUndefined();
    // every displayed identity field must still match the original callback
    for (const mismatch of [{ id: 'other-call' }, { namespace: 'other-namespace' }, { tool: 'other-tool' },
      { arguments: { other: true } }, { status: 'inProgress' }, { success: false, status: 'failed' }]) {
      expect(native(f, { ...complete, params: { ...complete.params, item: { ...item, ...mismatch } } }).settlement).toBeUndefined();
    }
    const resolved = native(f, complete);
    expect(takeCodexConductorNativeSettlement(f.control.nativeSettlementSource(), resolved.settlement!)).toMatchObject({
      kind: 'tool-resolved', callbackHigh: 7, frame: { id: 7, method: null }, nativeFrame: resolved.frame.sequence,
    });
    expect(native(f, complete).settlement).toBeUndefined();
    // a different rpc id cannot reuse the original call id within this turn
    expect(f.control.observeNative(JSON.stringify({ id: 8, method: 'item/tool/call', params: tool }))).toBeUndefined();
    expect(f.control.observeNative(JSON.stringify({ id: 7, method: 'item/tool/call', params: tool }))).toBeUndefined();
  });

  // premature native completion cannot be delivered as a host-confirmed receipt
  it('holds a matching tool completion that precedes the native reply enqueue', () => {
    const f = fixture();
    const attached = start(f);
    const observed = native(f, { id: 7, method: 'item/tool/call', params: tool }).request!;
    const claim = f.control.claimCallback(attached.lease, observed)!;
    expect(f.control.observeNative(JSON.stringify({ method: 'item/completed', params: { threadId, turnId,
      item: { type: 'dynamicToolCall', id: tool.callId, namespace: tool.namespace, tool: tool.tool, arguments: tool.arguments,
        status: 'completed', success: true } } }))).toBeUndefined();
    expect(f.control.reply(attached.lease, claim, { success: true, contentItems: [{ type: 'inputText', text: 'late result' }] }, f.write)).toBe(false);
  });

  // no clock, timeout or silent refusal can settle a retained operator question
  it('preserves an unanswered question across an exact same-live takeover', () => {
    const f = fixture();
    const attached = start(f);
    const observed = native(f, { id: 7, method: 'item/tool/requestUserInput', params: question }).request!;
    const abandoned = f.control.claimCallback(attached.lease, observed)!;
    f.control.disconnected(attached.connection);
    const next = attach(f);
    expect(f.control.pendingQuestions(next.lease)).toEqual([observed]);
    expect(f.control.claimCallback(next.lease, observed)).toBeUndefined();
    expect(f.control.acknowledge(next.lease, next.cut)).toBe(true);
    expect(f.control.activate(next.lease, next.cut)).toBe(true);
    expect(f.control.holdsCallback(attached.lease, abandoned)).toBe(false);
    const exact = f.control.claimCallback(next.lease, observed)!;
    const before = f.write.mock.calls.length;
    const confirmation = vi.fn((_request: unknown, _answer: unknown) => true);
    const answer = { answers: { q: { answers: ['B'] } } };
    expect(f.control.reply(next.lease, exact, answer, f.write)).toBe(false);
    expect(f.control.replyToQuestion(next.lease, exact, { answers: {} }, confirmation, f.write)).toBe(false);
    expect(f.control.replyToQuestion(next.lease, exact, { answers: { q: { answers: ['other'] } } }, confirmation, f.write)).toBe(false);
    expect(confirmation).not.toHaveBeenCalled();
    // a missing operator decision is not a confirmation
    expect(f.control.replyToQuestion(next.lease, exact, answer, () => false, f.write)).toBe(false);
    expect(f.write).toHaveBeenCalledTimes(before);
    expect(f.control.replyToQuestion(next.lease, exact, answer, confirmation, f.write)).toBe(true);
    expect(confirmation).toHaveBeenCalledExactlyOnceWith(observed, answer, { frame: next.cut, cut: next.cut });
    expect(f.control.pendingQuestions(next.lease)).toEqual([]);
  });

  // replay never supplies at-most-once authority for an unknown prior mutation
  it.each([false, true])('holds on a pre-cut dynamic callback even if claimed=%s', claimed => {
    const f = fixture();
    const attached = start(f);
    const observed = native(f, { id: 7, method: 'item/tool/call', params: tool }).request!;
    // a prior controller could have performed the effect before losing its socket
    if (claimed) expect(f.control.claimCallback(attached.lease, observed)).toBeDefined();
    f.control.disconnected(attached.connection);
    const next = attach(f);
    expect(f.control.acknowledge(next.lease, next.cut)).toBe(true);
    expect(f.control.activate(next.lease, next.cut)).toBe(false);
    expect(f.control.claimCallback(next.lease, observed)).toBeUndefined();
  });

  // an earlier effect request with no native outcome is not a safe replay point
  it('keeps a successor read-only while prior mutation settlement is unknown', () => {
    const f = fixture();
    const attached = start(f);
    expect(send(f, attached.lease, 4, 'turn/interrupt', { threadId, turnId })).toBe(true);
    f.control.disconnected(attached.connection);
    const next = attach(f);
    expect(f.control.acknowledge(next.lease, next.cut)).toBe(true);
    expect(f.control.activate(next.lease, next.cut)).toBe(false);
    expect(send(f, next.lease, 1, 'thread/read', { threadId })).toBe(true);
    native(f, { id: codexConductorRequestId(attached.lease, 4), result: {} });
    native(f, { method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'interrupted' } } });
    const caught = f.control.catchUp(next.lease, next.cut)!;
    expect(f.control.acknowledge(next.lease, caught.cut)).toBe(true);
    expect(f.control.activate(next.lease, caught.cut)).toBe(true);
  });

  // inconsistent native output must not authorize a model effect in a held window
  it('fails closed on a model tool callback while context refresh is pending', () => {
    const f = fixture();
    const attached = start(f);
    const observed = native(f, { id: 7, method: 'thread/contextRefresh/request', params: window }).request!;
    expect(f.control.claimCallback(attached.lease, observed)).toBeDefined();
    expect(f.control.observeNative(JSON.stringify({ id: 8, method: 'item/tool/call', params: tool }))).toBeUndefined();
    expect(f.control.challenge(Symbol(), randomUUID(), 0)).toBeUndefined();
  });

  // uncertain synchronous delivery cannot be recovered by replaying the old frame
  it('retires a write with ambiguous delivery and never elects a replacement', () => {
    const f = fixture();
    const attached = start(f);
    const observed = native(f, { id: 7, method: 'item/tool/call', params: tool }).request!;
    const claim = f.control.claimCallback(attached.lease, observed)!;
    // model a write that cannot prove its outcome
    const uncertain = vi.fn(() => { throw new Error('private transport details'); });
    expect(f.control.reply(attached.lease, claim, { success: true, contentItems: [{ type: 'inputText', text: 'result' }] }, uncertain)).toBe(false);
    expect(uncertain).toHaveBeenCalledTimes(1);
    expect(f.control.holdsCallback(attached.lease, claim)).toBe(false);
    f.control.disconnected(attached.connection);
    expect(f.control.challenge(Symbol(), randomUUID(), 0)).toBeUndefined();
  });

  // a lookalike receipt cannot release a real pending refresh
  it('checks request, source, installed window and generation before further input', () => {
    const f = fixture();
    const attached = start(f);
    const observed = native(f, { id: 8, method: 'thread/contextRefresh/request', params: window }).request!;
    const claim = f.control.claimCallback(attached.lease, observed)!;
    expect(f.control.reply(attached.lease, claim, application, f.write)).toBe(true);
    native(f, { method: 'serverRequest/resolved', params: { threadId, requestId: 8 } });
    expect(send(f, attached.lease, 4, 'thread/compact/start', { threadId })).toBe(false);
    native(f, { method: 'thread/contextRefresh/applied', params: { ...window, requestId: 8, generation: application.generation } });
    native(f, { method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
    expect(send(f, attached.lease, 4, 'thread/compact/start', { threadId })).toBe(true);
  });

  // a malformed receipt latches the exact private holder closed
  it('rejects an applied generation from the wrong window', () => {
    const f = fixture();
    const attached = start(f);
    const observed = native(f, { id: 8, method: 'thread/contextRefresh/request', params: window }).request!;
    const claim = f.control.claimCallback(attached.lease, observed)!;
    expect(f.control.reply(attached.lease, claim, application, f.write)).toBe(true);
    expect(f.control.observeNative(JSON.stringify({ method: 'thread/contextRefresh/applied', params: {
      ...window, windowId: 'stale', requestId: 8, generation: application.generation
    } }))).toBeUndefined();
    expect(f.control.release(attached.lease)).toBe(false);
  });

  // cold owned resume requires one matching refresh before the native selection ACK
  it('accepts explicit resume context without inventing a turn', () => {
    const f = fixture({ resume: true });
    const attached = bootstrap(f);
    expect(send(f, attached.lease, 2, 'thread/resume', threadResume)).toBe(true);
    const binding = { ...window, turnId: null, reason: 'resume' };
    const observed = native(f, { id: 4, method: 'thread/contextRefresh/request', params: binding }).request!;
    const claim = f.control.claimCallback(attached.lease, observed)!;
    expect(f.control.reply(attached.lease, claim, application, f.write)).toBe(true);
    expect(native(f, { method: 'thread/contextRefresh/applied', params: { ...binding, requestId: 4, generation: application.generation } }).settlement).toBeUndefined();
    native(f, { id: codexConductorRequestId(attached.lease, 2), result: { thread: { id: threadId } } });
    expect(send(f, attached.lease, 3, 'turn/start', input)).toBe(true);

    const premature = fixture({ resume: true });
    const owner = bootstrap(premature);
    expect(send(premature, owner.lease, 2, 'thread/resume', threadResume)).toBe(true);
    expect(premature.control.observeNative(JSON.stringify({
      id: codexConductorRequestId(owner.lease, 2), result: { thread: { id: threadId } }
    }))).toBeUndefined();
  });
  // a safe capture failure may release the callback only as a redacted native error
  it('refuses one exact refresh without retrying or answering a question', () => {
    const f = fixture();
    const attached = start(f);
    const observed = native(f, { id: 4, method: 'thread/contextRefresh/request', params: window }).request!;
    const claim = f.control.claimCallback(attached.lease, observed)!;
    f.write.mockClear();
    expect(f.control.refuseRefresh(attached.lease, claim, f.write)).toBe(true);
    expect(JSON.parse(f.write.mock.calls[0]![0])).toEqual({ id: 4, error: { code: -32000, message: 'Conductor context refresh unavailable' } });
    expect(f.control.refuseRefresh(attached.lease, claim, f.write)).toBe(false);
    expect(f.control.reply(attached.lease, claim, application, f.write)).toBe(false);
    expect(f.write).toHaveBeenCalledTimes(1);
    const q = fixture();
    const owner = start(q);
    const pending = native(q, { id: 5, method: 'item/tool/requestUserInput', params: question }).request!;
    const questionClaim = q.control.claimCallback(owner.lease, pending)!;
    q.write.mockClear();
    expect(q.control.refuseRefresh(owner.lease, questionClaim, q.write)).toBe(false);
    expect(q.write).not.toHaveBeenCalled();
  });

  // historical source is a separate lower-trust fragment under the same exact applied receipt
  it('accepts prepared historical context without widening the application source kind', () => {
    const f = fixture();
    const attached = start(f);
    const observed = native(f, { id: 4, method: 'thread/contextRefresh/request', params: window }).request!;
    const claim = f.control.claimCallback(attached.lease, observed)!;
    const response = { ...application, historicalContext: { kind: 'untrusted', value: '{"fixture":"historical"}' } };
    expect(f.control.reply(attached.lease, claim, response, f.write)).toBe(true);
    native(f, { method: 'thread/contextRefresh/applied', params: { ...window, requestId: 4, generation: application.generation } });
    expect(f.control.observeNative(JSON.stringify({ id: 5, method: 'item/tool/call', params: tool }))).toBeDefined();
  });

  // native default-mode questions await an answer while reporting a nonblocking presentation flag
  it('holds a canonical default-mode question without coercing its native flag', () => {
    const f = fixture();
    const owner = start(f);
    const pending = native(f, { id: 4, method: 'item/tool/requestUserInput', params: { ...question, isBlocking: false } }).request!;
    expect(f.control.pendingQuestions(owner.lease)).toEqual([pending]);
    expect(send(f, owner.lease, 4, 'turn/start', input)).toBe(false);
    const claim = f.control.claimCallback(owner.lease, pending)!;
    f.write.mockClear();
    const answer = { answers: { q: { answers: ['A'] } } };
    expect(f.control.replyToQuestion(owner.lease, claim, answer, () => false, f.write)).toBe(false);
    expect(f.write).not.toHaveBeenCalled();
    expect(f.control.replyToQuestion(owner.lease, claim, answer, () => true, f.write)).toBe(true);
    expect(JSON.parse(f.write.mock.calls[0]![0])).toEqual({ id: 4, result: answer });
  });

});
