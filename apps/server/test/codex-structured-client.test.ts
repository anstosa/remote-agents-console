import { describe, expect, it, vi } from 'vitest';
import { CodexLineClient, CodexRpcRequestError, StockOmxSandboxProbeRpcError, nativeCodexAnswers, nativeCodexApproval, nativeCodexApprovalDecision, nativeCodexQuestion, parseCodexRpcLine, type CodexServerRequest } from '../src/transports/codex.js';
import type { LineChannel } from '../src/transports/structured.js';

// exercise both protocol directions without using an account or a real model
function fixture(diagnoseStockSandboxProbe = false, replayingHolder?: () => boolean) {
  const request = vi.fn<(value: CodexServerRequest) => void>();
  const notification = vi.fn();
  const failed = vi.fn();
  const sent: string[] = [];
  let receive = (_line: string): void => {};
  let disconnected = (): void => {};
  const channel: LineChannel = {
    send: line => { sent.push(line); },
    onLine: listener => { receive = listener; },
    onClose: listener => { disconnected = listener; },
    close: () => {}
  };
  const client = new CodexLineClient(channel, { request, notification, failed, ...(diagnoseStockSandboxProbe ? { diagnoseStockSandboxProbe: true } : {}), ...(replayingHolder === undefined ? {} : { replayingHolder }) });
  return { client, channel, request, notification, failed, sent, receive: (value: unknown) => receive(JSON.stringify(value)), disconnect: () => disconnected(), raw: (line: string) => receive(line) };
}

const params = { threadId: 'thread-a', turnId: 'turn-a', itemId: 'item-a', isBlocking: false, autoResolutionMs: null, questions: [{ id: 'first', header: 'Choice', question: 'Choose', options: [{ label: 'One', description: '' }, { label: 'Two', description: '' }] }, { id: 'second', header: '', question: 'Describe', options: null }] };
const native = { id: 0, method: 'item/tool/requestUserInput', params };
const completeAnswer = { answers: { first: { answers: ['One'] }, second: { answers: ['fixture'] } } };
const fixedSandboxProbe = { command: ['/usr/bin/pwd'], cwd: '/repo', outputBytesCap: 4096, timeoutMs: 10000 };
const noFailureFlags = { permissionDenied: false, sandboxSetup: false, namespaceFailure: false, bubblewrapFailure: false, missingFile: false };

describe('Codex structured protocol feasibility client', () => {
  // retain only the known native refusal boundary and bounded content-free classification
  it.each([
    [-32603, 'local environment is not configured', 'local-environment-unavailable'],
    [-32603, 'exec failed: /private', 'exec-build-failed'],
    [-32603, 'failed to start managed network proxy: /private', 'managed-proxy-failed'],
    [-32603, 'failed to spawn command: /private', 'exec-start-failed'],
    [-32602, 'private malformed input', 'invalid-params'],
    [-32601, 'private unsupported method', 'other'],
  ])('classifies exact fixture refusal as %s %s → %s', async (code, message, boundary) => {
    const f = fixture(true);
    const pending = f.client.request('command/exec', fixedSandboxProbe);
    f.receive({ id: JSON.parse(f.sent[0]!).id, error: { code, message, data: 'secret-data' } });
    const refusal = await pending.catch(value => value);
    expect(refusal).toBeInstanceOf(StockOmxSandboxProbeRpcError);
    expect(refusal.rpcRefusal).toEqual({ boundary, code, classification: noFailureFlags });
    expect(String(refusal)).toBe('Error: Codex app-server rejected the request');
    expect(JSON.stringify(refusal)).not.toMatch(/private|secret|message|data/u);
  });

  // the new full-access probe retains only the same exact bounded refusal projection
  it('classifies the fixed unsandboxed execution refusal', async () => {
    const f = fixture(true);
    const pending = f.client.request('command/exec', { ...fixedSandboxProbe, sandboxPolicy: { type: 'dangerFullAccess' } });
    f.receive({ id: JSON.parse(f.sent[0]!).id, error: { code: -32603, message: 'failed to spawn command: /private permission denied', data: 'secret-data' } });
    const refusal = await pending.catch(value => value);
    expect(refusal).toBeInstanceOf(StockOmxSandboxProbeRpcError);
    expect(refusal.rpcRefusal).toEqual({ boundary: 'exec-start-failed', code: -32603, classification: { ...noFailureFlags, permissionDenied: true } });
    expect(JSON.stringify(refusal)).not.toMatch(/private|secret|message|data/u);
  });

  // project bounded known flags without treating arbitrary error data as an observation
  it('projects only bounded refusal text and omits oversized RPC codes', async () => {
    const f = fixture(true);
    const pending = f.client.request('command/exec', fixedSandboxProbe);
    f.receive({ id: JSON.parse(f.sent[0]!).id, error: { code: Number.MAX_SAFE_INTEGER, message: 'failed to spawn command: /private no such file; bwrap: creating new namespace: operation not permitted; sandbox setup' } });
    const refusal = await pending.catch(value => value);
    expect(refusal.rpcRefusal).toEqual({ boundary: 'exec-start-failed', classification: {
      permissionDenied: true, sandboxSetup: true, namespaceFailure: true, bubblewrapFailure: true, missingFile: true,
    } });
    const next = f.client.request('command/exec', fixedSandboxProbe);
    f.receive({ id: JSON.parse(f.sent[1]!).id, error: { code: -32603, message: 'exec failed: permission denied'.padEnd(4097, 'x'), data: 'permission denied' } });
    const oversized = await next.catch(value => value);
    expect(oversized.rpcRefusal).toEqual({ boundary: 'other', code: -32603, classification: noFailureFlags });
  });

  // ordinary clients and non-exact requests keep the original error shape
  it.each([
    [false, 'command/exec', fixedSandboxProbe],
    [true, 'thread/read', fixedSandboxProbe],
    [true, 'command/exec', { ...fixedSandboxProbe, command: ['/usr/bin/other'] }],
    [true, 'command/exec', { ...fixedSandboxProbe, cwd: 'relative' }],
    [true, 'command/exec', { ...fixedSandboxProbe, timeoutMs: 10001 }],
    [false, 'command/exec', { ...fixedSandboxProbe, sandboxPolicy: { type: 'dangerFullAccess' } }],
    [true, 'command/exec', { ...fixedSandboxProbe, sandboxPolicy: { type: 'workspaceWrite' } }],
    [true, 'command/exec', { ...fixedSandboxProbe, sandboxPolicy: { type: 'dangerFullAccess', extra: true } }],
    [true, 'command/exec', { ...fixedSandboxProbe, sandboxPolicy: { type: 'dangerFullAccess' }, env: {} }],
  ] as const)('does not project refusals outside the exact injected request (mode=%s method=%s)', async (enabled, method, probeParams) => {
    const f = fixture(enabled);
    const pending = f.client.request(method, probeParams);
    f.receive({ id: JSON.parse(f.sent[0]!).id, error: { code: -32603, message: 'exec failed: /private', data: 'secret-data' } });
    const refusal = await pending.catch(value => value);
    expect(refusal).toBeInstanceOf(CodexRpcRequestError);
    expect(refusal).not.toBeInstanceOf(StockOmxSandboxProbeRpcError);
    expect(JSON.stringify(refusal)).toBe('{"code":-32603}');
  });

  // server requests are not client responses, even when ids overlap
  it('routes both request namespaces by envelope shape', async () => {
    const f = fixture();
    const result = f.client.request('initialize');
    const id = JSON.parse(f.sent[0]!).id;
    f.receive({ ...native, id });
    expect(f.request).toHaveBeenCalledWith(expect.objectContaining({ kind: 'request', id }));
    f.receive({ id, result: { connected: true } });
    await expect(result).resolves.toEqual({ connected: true });
    f.receive(native);
    expect(f.request).toHaveBeenCalledTimes(2);
    expect(f.sent).toHaveLength(1);
  });

  // long native conversations return one bounded history envelope
  it.each(['thread/resume', 'thread/read'])('accepts an oversized matching %s history response', async method => {
    const f = fixture();
    const pending = f.client.request(method, { threadId: 'thread-a' });
    const id = JSON.parse(f.sent[0]!).id;
    const result = { thread: { id: 'thread-a', turns: [{ id: 'turn-a', items: [{ type: 'commandExecution', aggregatedOutput: 'x'.repeat(9 * 1024 * 1024) }] }] } };
    f.receive({ id, result });
    await expect(pending).resolves.toEqual(result);
    expect(f.failed).not.toHaveBeenCalled();
  });

  it('accepts an oversized matching turn page and preserves only a rejected RPC code', async () => {
    const f = fixture();
    const pending = f.client.request('thread/turns/list', { threadId: 'thread-a', itemsView: 'full' });
    const id = JSON.parse(f.sent[0]!).id;
    const result = { data: [{ id: 'turn-a', itemsView: 'full', items: [{ type: 'commandExecution', aggregatedOutput: 'x'.repeat(9 * 1024 * 1024) }] }], nextCursor: null };
    f.receive({ id, result });
    await expect(pending).resolves.toEqual(result);

    const rejected = f.client.request('thread/turns/list', { threadId: 'thread-a' });
    const rejectedId = JSON.parse(f.sent[1]!).id;
    f.receive({ id: rejectedId, error: { code: -32601, message: 'private path and token', data: { secret: true } } });
    const error = await rejected.catch(value => value);
    expect(error).toBeInstanceOf(CodexRpcRequestError);
    expect(error).toMatchObject({ code: -32601, message: 'Codex app-server rejected the request' });
    expect(JSON.stringify(error)).not.toMatch(/private|secret|token/u);
  });

  // the larger budget cannot authorize unrelated responses or interactive requests
  it.each(['response', 'request'])('rejects oversized %s during a pending history read', async kind => {
    const f = fixture();
    const history = f.client.request('thread/resume', { threadId: 'thread-a' });
    const historyRejected = expect(history).rejects.toThrow(/protocol could not be reconciled/);
    const other = f.client.request('model/list');
    const otherRejected = expect(other).rejects.toThrow(/protocol could not be reconciled/);
    const id = JSON.parse(f.sent[1]!).id;
    const large = 'x'.repeat(4 * 1024 * 1024 + 1);
    // neither a different response id nor a server request can use history's allowance
    f.receive(kind === 'response' ? { id, result: { thread: { turns: [], padding: large } } } : { ...native, params: { ...params, padding: large } });
    await historyRejected;
    await otherRejected;
    expect(f.request).not.toHaveBeenCalled();
    expect(f.failed).toHaveBeenCalledOnce();
  });

  const oldClientId = 'rac-33149b57-40b1-4fb2-9a93-e3b488d814c9-1';
  const largeReplay = 'x'.repeat(5 * 1024 * 1024);

  // retained history can be discarded without consuming the current request
  it.each([
    ['thread snapshot', { thread: { id: 'thread-a', turns: [], padding: largeReplay } }],
    ['turn page', { data: [largeReplay] }]
  ])('ignores an oversized prior-client %s while replaying', async (_label, result) => {
    const f = fixture(false, () => true);
    const pending = f.client.request('thread/resume');
    const id = JSON.parse(f.sent[0]!).id;
    f.receive({ id: oldClientId, result });
    f.receive({ id, result: { thread: { id: 'thread-a' } } });
    await expect(pending).resolves.toEqual({ thread: { id: 'thread-a' } });
    expect(f.failed).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.notification).not.toHaveBeenCalled();
  });

  // the prior-client class grants no wider large frame budget
  it.each(['fresh client', 'foreign id', 'malformed history', 'error', 'callback', 'current non-history', 'unknown current id'])('rejects oversized %s during recovery', async scenario => {
    const f = fixture(false, scenario === 'fresh client' ? undefined : () => true);
    const pending = f.client.request('model/list');
    const rejected = expect(pending).rejects.toThrow(/protocol could not be reconciled/);
    const currentId = JSON.parse(f.sent[0]!).id as string;
    const result = { thread: { id: 'thread-a', turns: [], padding: largeReplay } };
    const frame = scenario === 'foreign id' ? { id: 'unrelated-1', result }
      : scenario === 'malformed history' ? { id: oldClientId, result: { padding: largeReplay } }
      : scenario === 'error' ? { id: oldClientId, error: { code: -32601, message: largeReplay } }
      : scenario === 'callback' ? { ...native, id: oldClientId, params: { ...params, padding: largeReplay } }
      : scenario === 'current non-history' ? { id: currentId, result }
      : scenario === 'unknown current id' ? { id: currentId.replace(/-1$/u, '-2'), result }
      : { id: oldClientId, result };
    f.receive(frame);
    await rejected;
    expect(f.failed).toHaveBeenCalledOnce();
    expect(f.request).not.toHaveBeenCalled();
  });

  // preserve an absolute transport bound even for a matched history request
  it('rejects a frame beyond the holder history budget before parsing', () => {
    expect(() => parseCodexRpcLine('x'.repeat(64 * 1024 * 1024 + 1), () => true)).toThrow(/line exceeds the limit/);
  });

  // the same observed question may be replayed but not answered twice
  it('deduplicates identical pending replay and fences responses', () => {
    const f = fixture();
    f.receive(native);
    f.receive(native);
    expect(f.request).toHaveBeenCalledTimes(1);
    const observed = f.request.mock.calls[0]![0];
    expect(() => f.client.respondToQuestion({ ...observed }, completeAnswer)).toThrow(/no longer current/);
    expect(() => f.client.respondToQuestion(observed, { answers: { first: { answers: ['One'] } } })).toThrow(/incomplete/);
    expect(() => f.client.refuse(observed)).toThrow(/cannot be automatically refused/);
    expect(f.sent).toEqual([]);
    f.client.respondToQuestion(observed, completeAnswer);
    expect(JSON.parse(f.sent[0]!)).toEqual({ id: 0, result: completeAnswer });
    expect(() => f.client.respondToQuestion(observed, completeAnswer)).toThrow(/no longer current/);
    f.receive({ method: 'serverRequest/resolved', params: { requestId: 0, threadId: 'thread-a' } });
    expect(() => f.client.respondToQuestion(observed, completeAnswer)).toThrow(/no longer current/);
  });

  it('preserves reserved and numeric-looking native field ids in one exact response', () => {
    const f = fixture();
    const exactParams = { ...params, questions: [
      { id: '__proto__', header: '', question: 'Reserved field', options: null },
      { id: '2', header: '', question: 'Second field', options: null },
      { id: '1', header: '', question: 'First field', options: null }
    ] };
    const exactRequest = { ...native, id: 9, params: exactParams };
    const supplied = Object.fromEntries([['__proto__', 'reserved'], ['2', 'two'], ['1', 'one']]);
    f.receive(exactRequest);
    const observed = f.request.mock.calls[0]![0];
    const answers = nativeCodexAnswers(observed, supplied);

    expect(answers).toBeDefined();
    expect(Object.keys(answers!)).toEqual(['1', '2', '__proto__']);
    expect(Object.hasOwn(answers!, '__proto__')).toBe(true);
    f.client.respondToQuestion(observed, { answers });
    expect(JSON.parse(f.sent[0]!).result.answers).toEqual(answers);
    expect(() => f.client.respondToQuestion(observed, { answers })).toThrow(/no longer current/);
  });

  // changed payload under one id is not a replay of the same question
  it('fails closed on conflicting replay', () => {
    const f = fixture();
    f.receive(native);
    f.receive({ ...native, params: { ...params, turnId: 'other-turn' } });
    expect(f.failed).toHaveBeenCalledOnce();
    expect(f.sent).toEqual([]);
  });

  // disconnect cannot create an answer or grant permission
  it('rejects outstanding calls without answering on disconnect', async () => {
    const f = fixture();
    f.receive(native);
    const call = f.client.request('thread/read');
    f.disconnect();
    await expect(call).rejects.toThrow(/closed/);
    expect(f.sent).toHaveLength(1);
    expect(f.failed).toHaveBeenCalledOnce();
  });

  // expire one local read without changing any other request or the channel
  it('drops the exact expired read and ignores its late response', async () => {
    const f = fixture();
    const controller = new AbortController();
    const observeExpired = vi.fn();
    const expired = f.client.request('thread/read', {}, observeExpired, { signal: controller.signal });
    const regular = f.client.request('thread/read');
    const expiredId = JSON.parse(f.sent[0]!).id;
    const regularId = JSON.parse(f.sent[1]!).id;
    controller.abort();
    await expect(expired).rejects.toThrow(/read expired/);
    await expect(f.client.request('thread/read', {}, undefined, { signal: controller.signal })).rejects.toThrow(/read expired/);
    expect(f.sent).toHaveLength(2);
    f.receive({ id: expiredId, result: 'old' });
    expect(observeExpired).not.toHaveBeenCalled();
    f.receive({ id: regularId, result: 'current' });
    await expect(regular).resolves.toBe('current');
    expect(f.failed).not.toHaveBeenCalled();
  });

  // the feasibility client refuses unsupported approvals rather than granting them
  it('does not allow native question handling to answer other methods', () => {
    const f = fixture();
    f.receive({ id: 4, method: 'item/commandExecution/requestApproval', params: {} });
    const observed = f.request.mock.calls[0]![0];
    expect(() => f.client.respondToQuestion(observed, { decision: 'accept' })).toThrow(/not native user input/);
    f.client.refuse(observed);
    expect(JSON.parse(f.sent[0]!)).toMatchObject({ id: 4, error: { code: -32601 } });
  });

  // installed command approvals expose only one-shot accept, decline, and cancel decisions
  it('parses and responds to one-shot command approval without session grants', () => {
    const f = fixture();
    f.receive({ id: 5, method: 'item/commandExecution/requestApproval', params: { itemId: 'command-a', startedAtMs: 1, threadId: 'thread-a', turnId: 'turn-a', command: 'printf ok', kind: 'command' } });
    const observed = f.request.mock.calls[0]![0];
    expect(nativeCodexApproval(observed)).toMatchObject({ approval: 'command', detail: 'printf ok', questions: [{ id: 'decision' }] });
    expect(nativeCodexApprovalDecision(observed, { decision: 'Approve once' })).toBe('grant');
    expect(() => f.client.refuse(observed)).toThrow(/cannot be automatically refused/);
    expect(() => f.client.respondToApproval(observed, { decision: 'acceptForSession' })).toThrow(/invalid/);
    f.client.respondToApproval(observed, { decision: 'accept' });
    expect(JSON.parse(f.sent[0]!)).toEqual({ id: 5, result: { decision: 'accept' } });
    expect(() => f.client.respondToApproval(observed, { decision: 'decline' })).toThrow(/no longer current/);
  });

  // session-wide file roots and generic permission callbacks remain unsupported
  it('rejects file session grants and arbitrary permission profiles', () => {
    const file = { kind: 'request' as const, id: 6, method: 'item/fileChange/requestApproval', params: { itemId: 'file-a', startedAtMs: 1, threadId: 'thread-a', turnId: 'turn-a', grantRoot: '/tmp' } };
    const generic = { kind: 'request' as const, id: 7, method: 'item/permissions/requestApproval', params: { permissions: { network: true } } };
    expect(nativeCodexApproval(file)).toBeUndefined();
    expect(nativeCodexApproval(generic)).toBeUndefined();
  });

  // an uncertain response write cannot be reported as successful
  it('throws and fails closed when a native response write is uncertain', () => {
    const f = fixture();
    f.receive(native);
    const observed = f.request.mock.calls[0]![0];
    const send = vi.spyOn(f.channel, 'send').mockImplementation(() => {
      // simulate loss after the response attempt starts
      throw new Error('pipe lost');
    });

    expect(() => f.client.respondToQuestion(observed, completeAnswer)).toThrow(/outcome is unknown/);
    expect(f.failed).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
  });

  // an invalid envelope is not surfaced as a usable request
  it.each(['{', '[]', '{"id":null,"method":"tool"}', '{"id":1,"result":{},"error":{}}', '{"method":"x","result":true}'])('rejects malformed line %s', line => {
    const f = fixture();
    f.raw(line);
    expect(f.failed).toHaveBeenCalledOnce();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.sent).toEqual([]);
  });

  // the installed schema allows null options and a null or omitted deadline
  it('parses ordered questions without accepting an auto-resolution deadline', () => {
    const parsed = parseCodexRpcLine(JSON.stringify(native)) as CodexServerRequest;
    expect(nativeCodexQuestion(parsed)).toMatchObject({ threadId: 'thread-a', questions: [{ id: 'first' }, { id: 'second', options: [] }] });
    expect(nativeCodexQuestion({ ...parsed, params: { ...params, autoResolutionMs: 1000 } })).toBeUndefined();
    expect(nativeCodexQuestion({ ...parsed, params: { ...params, questions: [params.questions[0], params.questions[0]] } })).toBeUndefined();
  });
});
