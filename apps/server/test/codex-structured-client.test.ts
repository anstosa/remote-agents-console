import { describe, expect, it, vi } from 'vitest';
import { CodexLineClient, nativeCodexAnswers, nativeCodexApproval, nativeCodexApprovalDecision, nativeCodexQuestion, parseCodexRpcLine, type CodexServerRequest } from '../src/transports/codex.js';
import type { LineChannel } from '../src/transports/structured.js';

// exercise both protocol directions without using an account or a real model
function fixture() {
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
  const client = new CodexLineClient(channel, { request, notification, failed });
  return { client, channel, request, notification, failed, sent, receive: (value: unknown) => receive(JSON.stringify(value)), disconnect: () => disconnected(), raw: (line: string) => receive(line) };
}

const params = { threadId: 'thread-a', turnId: 'turn-a', itemId: 'item-a', isBlocking: false, autoResolutionMs: null, questions: [{ id: 'first', header: 'Choice', question: 'Choose', options: [{ label: 'One', description: '' }, { label: 'Two', description: '' }] }, { id: 'second', header: '', question: 'Describe', options: null }] };
const native = { id: 0, method: 'item/tool/requestUserInput', params };
const completeAnswer = { answers: { first: { answers: ['One'] }, second: { answers: ['fixture'] } } };

describe('Codex structured protocol feasibility client', () => {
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
