import { describe, expect, it, vi } from 'vitest';
import { codexHistory, codexQuestionId, createCodexAgentClient, type CodexAgentClientOptions } from '../src/transports/codex-agent.js';
import type { ClientContext, LineChannel, StructuredConnection, StructuredEvent } from '../src/transports/structured.js';

type Envelope = { id?: string | number; method?: string; params?: unknown; result?: unknown; error?: unknown };

const nativeParams = {
  threadId: 'thread-a',
  turnId: 'turn-a',
  itemId: 'item-a',
  isBlocking: false,
  autoResolutionMs: null,
  questions: [
    { id: 'color', header: 'Color', question: 'Choose a color', options: [{ label: 'Green', description: 'first' }, { label: 'Blue', description: 'second' }] },
    { id: 'note', header: 'Note', question: 'Add a note', options: null, isOther: true }
  ]
};
const commandApprovalParams = { itemId: 'command-a', startedAtMs: 1, threadId: 'thread-a', turnId: 'turn-a', command: 'printf ok', kind: 'command' };
const fileApprovalParams = { itemId: 'file-a', startedAtMs: 2, threadId: 'thread-a', turnId: 'turn-a', grantRoot: null, reason: 'Apply the reviewed patch' };

// create one deterministic holder channel without a child or model call
function fixture(options: CodexAgentClientOptions = {}, context: ClientContext = { cwd: '/repo', nativeCodex: { kind: 'codex', nonce: 'launch-nonce', runtimeVersion: 'newer' } } as ClientContext, replay: Envelope[] = []) {
  const sent: Envelope[] = [];
  const events: StructuredEvent[] = [];
  let receive = (_line: string): void => {};
  let disconnect = (): void => {};
  let closed = 0;
  const channel: LineChannel = {
    send: line => { sent.push(JSON.parse(line) as Envelope); },
    onLine: listener => {
      receive = listener;
      // replay holder lines synchronously as the production channel may
      for (const message of replay) listener(JSON.stringify(message));
    },
    onClose: listener => { disconnect = listener; },
    close: () => { closed += 1; }
  };
  const connection = createCodexAgentClient(options)(channel, event => events.push(event), context);
  // deliver one app-server envelope to the registered line listener
  const incoming = (value: Envelope): void => receive(JSON.stringify(value));
  // locate the latest unanswered client request by method
  const request = (method: string): Envelope => {
    const found = [...sent].reverse().find(message => message.method === method && message.id !== undefined);
    // make fixture failures point at the missing method
    if (found === undefined) throw new Error(`missing ${method} request`);
    return found;
  };
  // resolve the latest client request by its exact id
  const respond = (method: string, result: unknown): void => incoming({ id: request(method).id, result });
  return { connection, sent, events, incoming, request, respond, disconnect: () => disconnect(), closed: () => closed };
}

// allow promise continuations and async notification callbacks to settle
async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise(resolve => setImmediate(resolve));
}

// provide one native thread response with explicit status and history
function threadResult(id = 'thread-a', status: unknown = { type: 'idle' }, turns: unknown[] = []) {
  return { thread: { id, name: 'Native thread', model: 'gpt-test', reasoningEffort: 'high', status, turns }, model: 'gpt-test', reasoningEffort: 'high' };
}

// complete the one fresh-process handshake and thread selection
async function startFresh(f: ReturnType<typeof fixture>, result: unknown = threadResult()): Promise<void> {
  expect(f.request('initialize').params).toMatchObject({ capabilities: { experimentalApi: true } });
  f.respond('initialize', { userAgent: 'remote-agent-console/newer', codexHome: '/state', platformFamily: 'unix', platformOs: 'linux' });
  await settle();
  expect(f.sent).toContainEqual({ method: 'initialized' });
  f.respond('experimentalFeature/list', { data: [{ name: 'default_mode_request_user_input', enabled: true }] });
  await settle();
  f.respond('thread/start', result);
  await settle();
}

describe('structured Codex agent client', () => {
  it('starts one thread and maps live transcript, turn, and usage events', async () => {
    const f = fixture();
    await startFresh(f);
    expect(f.events).toContainEqual({ type: 'report', report: { loaded: true, sandbox: { engaged: false }, version: 'newer', nonce: 'launch-nonce' } });

    const delivered = f.connection.deliver('hello');
    await settle();
    const start = f.request('turn/start');
    expect(start.params).toMatchObject({ threadId: 'thread-a', input: [{ type: 'text', text: 'hello' }] });
    f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn: { id: 'turn-a', status: 'inProgress', items: [] } } });
    f.respond('turn/start', { turn: { id: 'turn-a', status: 'inProgress', items: [] } });
    await expect(delivered).resolves.toBe('started');

    f.incoming({ method: 'item/started', params: { threadId: 'thread-a', turnId: 'turn-a', item: { id: 'run-a', type: 'commandExecution', command: 'printf ok', status: 'inProgress', aggregatedOutput: null } } });
    f.incoming({ method: 'item/commandExecution/outputDelta', params: { threadId: 'thread-a', turnId: 'turn-a', itemId: 'run-a', delta: 'ok' } });
    f.incoming({ method: 'item/agentMessage/delta', params: { threadId: 'thread-a', turnId: 'turn-a', itemId: 'answer-a', delta: 'done' } });
    f.incoming({ method: 'item/completed', params: { threadId: 'thread-a', turnId: 'turn-a', item: { id: 'answer-a', type: 'agentMessage', text: 'done', phase: 'final_answer' } } });
    f.incoming({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread-a', turnId: 'turn-a', tokenUsage: { last: { totalTokens: 50 }, modelContextWindow: 200 } } });
    f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'turn-a', status: 'completed', items: [] } } });

    expect(f.events.filter(event => event.type === 'turn')).toEqual([
      { type: 'turn', turn: { type: 'started' } },
      { type: 'turn', turn: { type: 'settled', message: 'done' }, previewAnswer: 'done' }
    ]);
    expect(f.events).toContainEqual({ type: 'usage', usage: { cost: 0, contextTokens: 50, contextPercent: 25 } });
    expect(f.events).toContainEqual({ type: 'transcript', item: expect.objectContaining({ id: 'run-a', kind: 'tool', output: 'ok' }) });
  });

  it('blocks a fresh launch when effective native input drifted disabled', async () => {
    const f = fixture();
    f.respond('initialize', { serverInfo: { version: 'newer' } });
    await settle();
    f.respond('experimentalFeature/list', { data: [{ name: 'default_mode_request_user_input', enabled: false }] });
    await settle();

    expect(f.sent.some(message => message.method === 'thread/start')).toBe(false);
    expect(f.events.some(event => event.type === 'report')).toBe(false);
    expect(f.events).toContainEqual({ type: 'exited' });
  });

  // spawned-runtime verification runs after initialization but before native thread creation
  it('rejects a fresh child when full runtime metadata verification fails', async () => {
    const verifyNativeRuntime = vi.fn(async () => false);
    const f = fixture({ verifyNativeRuntime });
    const initialized = { userAgent: 'remote-agent-console/newer', codexHome: '/state', platformFamily: 'unix', platformOs: 'linux' };
    f.respond('initialize', initialized);
    await settle();

    expect(verifyNativeRuntime).toHaveBeenCalledWith(initialized, expect.any(Function));
    expect(f.sent.some(message => message.method === 'experimentalFeature/list' || message.method === 'thread/start')).toBe(false);
    expect(f.events).toContainEqual({ type: 'exited' });
    expect(f.closed()).toBe(1);
  });

  it('revalidates trusted OMX hooks and the maintained skill before reporting live', async () => {
    const context = { cwd: '/repo', nativeCodex: { kind: 'omx', nonce: 'omx-nonce', runtimeVersion: 'newer' } } as ClientContext;
    const f = fixture({ nativeQuestionFeatureNames: ['native_question_stable'] }, context);
    f.respond('initialize', { serverInfo: { version: 'newer' } });
    await settle();
    f.respond('experimentalFeature/list', { data: [{ name: 'native_question_stable', enabled: true }] });
    await settle();
    f.respond('hooks/list', { data: [{ cwd: '/repo', errors: [], hooks: [{ source: 'plugin', pluginId: 'oh-my-codex@local', enabled: true, trustStatus: 'trusted' }] }] });
    f.respond('skills/list', { data: [{ cwd: '/repo', skills: [{ name: 'oh-my-codex:deep-interview', enabled: true }] }] });
    await settle();
    expect(f.events.some(event => event.type === 'report')).toBe(false);
    f.respond('thread/start', threadResult());
    await settle();

    expect(f.events).toContainEqual({ type: 'report', report: { loaded: true, sandbox: { engaged: false }, version: 'newer', nonce: 'omx-nonce' } });
    expect(f.sent.some(message => message.method?.includes('trust'))).toBe(false);
  });

  it('emits a stable opaque aggregate and writes only through durable authority', async () => {
    const onNativeResolution = vi.fn(async () => {});
    const authorizeNativeAnswer = vi.fn<NonNullable<CodexAgentClientOptions['authorizeNativeAnswer']>>(async (identity, answers, submit, operator) => {
      expect(identity).toMatchObject({ threadId: 'thread-a', turnId: 'turn-a', itemId: 'item-a', requestId: 0, questionIds: ['color', 'note'] });
      expect(operator).toBe(true);
      expect(answers).toEqual({ color: { answers: ['Blue'] }, note: { answers: ['explicit'] } });
      submit();
      return true;
    });
    const f = fixture({ authorizeNativeAnswer, onNativeResolution });
    await startFresh(f);
    const request = { id: 0, method: 'item/tool/requestUserInput', params: nativeParams };
    f.incoming(request);

    const opened = f.events.find(event => event.type === 'question');
    expect(opened).toMatchObject({ type: 'question', question: { text: 'Codex asks 2 questions', nativeFields: [{ id: 'color' }, { id: 'note' }] } });
    const id = opened?.type === 'question' ? opened.question.id : '';
    expect(id).toMatch(/^codex-question-[a-f0-9]{32}$/u);
    expect(codexQuestionId(request as never)).toBe(id);
    expect(opened?.type === 'question' ? opened.question.expiresAt : undefined).toBeUndefined();

    await expect(f.connection.answerNative?.(id, { color: 'Blue' }, true)).resolves.toBe(false);
    expect(authorizeNativeAnswer).not.toHaveBeenCalled();
    await expect(f.connection.answerNative?.(id, { color: 'Blue', note: 'explicit' }, false)).resolves.toBe(false);
    expect(authorizeNativeAnswer).not.toHaveBeenCalled();
    await expect(f.connection.answerNative?.(id, { color: 'Blue', note: 'explicit' }, true)).resolves.toBe(true);
    expect(f.sent).toContainEqual({ id: 0, result: { answers: { color: { answers: ['Blue'] }, note: { answers: ['explicit'] } } } });
    expect(f.events).not.toContainEqual({ type: 'question-closed', id });

    f.incoming({ method: 'serverRequest/resolved', params: { requestId: 0, threadId: 'other-thread' } });
    await settle();
    expect(onNativeResolution).not.toHaveBeenCalled();
    f.incoming({ method: 'serverRequest/resolved', params: { requestId: 0, threadId: 'thread-a' } });
    await settle();
    expect(onNativeResolution).toHaveBeenCalledOnce();
    expect(f.events).toContainEqual({ type: 'question-closed', id });
  });

  it('refuses native answer writes when no durable authority callback exists', async () => {
    const f = fixture();
    await startFresh(f);
    f.incoming({ id: 'native-request', method: 'item/tool/requestUserInput', params: nativeParams });
    const event = f.events.find(candidate => candidate.type === 'question');
    const id = event?.type === 'question' ? event.question.id : '';
    const before = f.sent.length;

    await expect(f.connection.answerNative?.(id, { color: 'Green', note: 'answer' }, true)).resolves.toBe(false);
    expect(f.sent).toHaveLength(before);
    expect(f.events).not.toContainEqual({ type: 'question-closed', id });
  });

  it('fails closed when durable authority reports failure after a write attempt', async () => {
    const f = fixture({ authorizeNativeAnswer: async (_identity, _answers, submit) => { submit(); return false; } });
    await startFresh(f);
    f.incoming({ id: 5, method: 'item/tool/requestUserInput', params: nativeParams });
    const event = f.events.find(candidate => candidate.type === 'question');
    const id = event?.type === 'question' ? event.question.id : '';

    await expect(f.connection.answerNative?.(id, { color: 'Green', note: 'answer' }, true)).resolves.toBe(false);
    expect(f.sent).toContainEqual({ id: 5, result: { answers: { color: { answers: ['Green'] }, note: { answers: ['answer'] } } } });
    expect(f.events).toContainEqual({ type: 'exited' });
    expect(f.events).not.toContainEqual({ type: 'question-closed', id });
  });

  it('fails the connection without closing the question when durable resolution recording fails', async () => {
    const onNativeLoss = vi.fn(async () => {});
    const f = fixture({ onNativeResolution: async () => { throw new Error('disk failed'); }, onNativeLoss });
    await startFresh(f);
    f.incoming({ id: 6, method: 'item/tool/requestUserInput', params: nativeParams });
    const event = f.events.find(candidate => candidate.type === 'question');
    const id = event?.type === 'question' ? event.question.id : '';

    f.incoming({ method: 'serverRequest/resolved', params: { requestId: 6, threadId: 'thread-a' } });
    await settle();
    expect(onNativeLoss).toHaveBeenCalledWith(expect.objectContaining({ questionId: id }), 'resolution-callback-failed');
    expect(f.events).not.toContainEqual({ type: 'question-closed', id });
    expect(f.events).toContainEqual({ type: 'exited' });
    expect(f.closed()).toBe(1);
  });

  // command approval is one operator-only aggregate and never creates a session grant
  it('submits one explicit one-shot command approval and waits for exact resolution', async () => {
    let accepted = false;
    const authorizeNativeAnswer = vi.fn<NonNullable<CodexAgentClientOptions['authorizeNativeAnswer']>>(async (identity, answers, submit, operator) => {
      expect(identity).toMatchObject({ method: 'item/commandExecution/requestApproval', requestId: 61, itemId: 'command-a', questionIds: ['decision'] });
      expect(answers).toEqual({ decision: { answers: ['Approve once'] } });
      expect(operator).toBe(true);
      // only the first durable acceptance receives one upstream write capability
      if (!accepted) {
        accepted = true;
        submit();
      }
      return true;
    });
    const f = fixture({ authorizeNativeAnswer });
    await startFresh(f);
    f.incoming({ id: 61, method: 'item/commandExecution/requestApproval', params: commandApprovalParams });
    const opened = f.events.find(event => event.type === 'question');
    expect(opened).toMatchObject({ type: 'question', question: { permission: true, detail: 'printf ok', nativeFields: [{ id: 'decision', options: [{ label: 'Approve once' }, { label: 'Decline' }, { label: 'Cancel' }] }] } });
    const id = opened?.type === 'question' ? opened.question.id : '';
    expect(codexQuestionId({ kind: 'request', id: 61, method: 'item/commandExecution/requestApproval', params: { ...commandApprovalParams, command: 'rm -rf changed' } })).not.toBe(id);

    await expect(f.connection.answerNative?.(id, { decision: 'Approve once' }, false)).resolves.toBe(false);
    expect(authorizeNativeAnswer).not.toHaveBeenCalled();
    await expect(f.connection.answerNative?.(id, { decision: 'acceptForSession' }, true)).resolves.toBe(false);
    expect(authorizeNativeAnswer).not.toHaveBeenCalled();
    await expect(f.connection.answerNative?.(id, { decision: 'Approve once' }, true)).resolves.toBe(true);
    await expect(f.connection.answerNative?.(id, { decision: 'Approve once' }, true)).resolves.toBe(true);
    expect(f.sent.filter(message => message.id === 61)).toEqual([{ id: 61, result: { decision: 'accept' } }]);
    expect(f.events).not.toContainEqual({ type: 'question-closed', id });

    f.incoming({ method: 'serverRequest/resolved', params: { requestId: 61, threadId: 'other-thread' } });
    await settle();
    expect(f.events).not.toContainEqual({ type: 'question-closed', id });
    f.incoming({ method: 'serverRequest/resolved', params: { requestId: 61, threadId: 'thread-a' } });
    await settle();
    expect(f.events).toContainEqual({ type: 'question-closed', id });
  });

  // file changes use the same explicit aggregate and map refusal without granting access
  it('submits an explicit file-change decline', async () => {
    const authorizeNativeAnswer = vi.fn<NonNullable<CodexAgentClientOptions['authorizeNativeAnswer']>>(async (_identity, _answers, submit) => { submit(); return true; });
    const f = fixture({ authorizeNativeAnswer });
    await startFresh(f);
    f.incoming({ id: 62, method: 'item/fileChange/requestApproval', params: fileApprovalParams });
    const opened = f.events.find(event => event.type === 'question');
    const id = opened?.type === 'question' ? opened.question.id : '';

    expect(opened).toMatchObject({ type: 'question', question: { permission: true, detail: 'Apply the reviewed patch' } });
    await expect(f.connection.answerNative?.(id, { decision: 'Decline' }, true)).resolves.toBe(true);
    expect(f.sent).toContainEqual({ id: 62, result: { decision: 'decline' } });
  });

  it('reattaches with thread resume only and republishes after replay reconciliation', async () => {
    const onNativeReplay = vi.fn(async () => true);
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 999, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
    const f = fixture({ onNativeReplay }, context, [{ id: 7, method: 'item/tool/requestUserInput', params: nativeParams }]);
    expect(f.sent.map(message => message.method)).toEqual(['thread/resume']);

    expect(f.events.find(event => event.type === 'question')).toBeUndefined();
    f.incoming({ id: 7, method: 'item/tool/requestUserInput', params: nativeParams });
    f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: ['waitingOnUserInput'] }, [{ id: 'turn-a', status: 'inProgress', items: [] }]));
    await settle();

    expect(onNativeReplay).toHaveBeenCalledWith(expect.objectContaining({ kind: 'omx', requestId: 7, threadId: 'thread-a' }));
    expect(onNativeReplay).toHaveBeenCalledTimes(1);
    expect(f.events.filter(event => event.type === 'question')).toHaveLength(1);
    expect(f.sent.some(message => message.method === 'initialize')).toBe(false);
    expect(f.request('thread/resume').params).toEqual({ threadId: 'thread-a' });
  });

  // an exact request without a durable answer operation is restored unchanged
  it('rehydrates one unanswered pending request through resume reconciliation', async () => {
    const onNativeResume = vi.fn(async () => 'unanswered' as const);
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 1, conversation: 'thread-a' }, nativeCodex: { kind: 'codex', resume: 'thread-a' } };
    const f = fixture({ onNativeResume }, context);
    f.incoming({ id: 70, method: 'item/tool/requestUserInput', params: nativeParams });
    f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: ['waitingOnUserInput'] }, [{ id: 'turn-a', status: 'inProgress', items: [] }]));
    await settle();

    expect(onNativeResume).toHaveBeenCalledWith('thread-a', expect.objectContaining({ requestId: 70, turnId: 'turn-a' }), []);
    expect(f.events.filter(event => event.type === 'question')).toHaveLength(1);
    expect(f.events.some(event => event.type === 'status' && event.key === 'native-answer-recovery')).toBe(false);
  });

  // approval replay requires the installed approval wait flag rather than user-input status
  it('rehydrates one exact pending approval only from waitingOnApproval', async () => {
    const onNativeResume = vi.fn(async () => 'unanswered' as const);
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 1, conversation: 'thread-a' }, nativeCodex: { kind: 'codex', resume: 'thread-a' } };
    const f = fixture({ onNativeResume }, context);
    f.incoming({ id: 69, method: 'item/commandExecution/requestApproval', params: commandApprovalParams });
    f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: ['waitingOnApproval'] }, [{ id: 'turn-a', status: 'inProgress', items: [] }]));
    await settle();

    expect(onNativeResume).toHaveBeenCalledWith('thread-a', expect.objectContaining({ method: 'item/commandExecution/requestApproval', requestId: 69 }), []);
    expect(f.events).toContainEqual({ type: 'question', question: expect.objectContaining({ permission: true }) });
    expect(f.events.some(event => event.type === 'exited')).toBe(false);
  });

  // a mismatched native wait kind cannot rehydrate approval authority
  it('fails closed when approval replay has user-input wait status', async () => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 1, conversation: 'thread-a' }, nativeCodex: { kind: 'codex', resume: 'thread-a' } };
    const f = fixture({ onNativeResume: async () => 'unanswered' }, context);
    f.incoming({ id: 68, method: 'item/commandExecution/requestApproval', params: commandApprovalParams });
    f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: ['waitingOnUserInput'] }, [{ id: 'turn-a', status: 'inProgress', items: [] }]));
    await settle();

    expect(f.events).toContainEqual({ type: 'exited' });
    expect(f.events.some(event => event.type === 'question')).toBe(false);
  });

  // unknown accepted work stays cancellable but cannot render an answer form again
  it('keeps an uncertain replay waiting without republishing or exiting', async () => {
    const onNativeResume = vi.fn(async () => 'unknown' as const);
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 1, conversation: 'thread-a' }, nativeCodex: { kind: 'codex', resume: 'thread-a' } };
    const f = fixture({ onNativeResume }, context);
    f.incoming({ id: 71, method: 'item/tool/requestUserInput', params: nativeParams });
    f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: ['waitingOnUserInput'] }, [{ id: 'turn-a', status: 'inProgress', items: [] }]));
    await settle();

    expect(onNativeResume).toHaveBeenCalledWith('thread-a', expect.objectContaining({ requestId: 71, turnId: 'turn-a' }), []);
    expect(f.events.find(event => event.type === 'question')).toBeUndefined();
    expect(f.events).toContainEqual({ type: 'status', key: 'native-answer-recovery', text: expect.stringContaining('not resent') });
    expect(f.events.some(event => event.type === 'exited')).toBe(false);
    const cancelled = f.connection.cancel();
    await settle();
    expect(f.request('turn/interrupt').params).toEqual({ threadId: 'thread-a', turnId: 'turn-a' });
    f.respond('turn/interrupt', {});
    f.incoming({ method: 'serverRequest/resolved', params: { requestId: 71, threadId: 'thread-a' } });
    f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'turn-a', status: 'interrupted', items: [] } } });
    await expect(cancelled).resolves.toEqual([]);
    expect(f.events).toContainEqual({ type: 'status', key: 'native-answer-recovery' });
  });

  // no pending request lets the durable owner settle a callback lost before restart
  it.each([
    ['active continuation', { type: 'active', activeFlags: [] }, [{ id: 'turn-a', status: 'inProgress', items: [] }]],
    ['settled turn', { type: 'idle' }, [{ id: 'turn-a', status: 'completed', items: [] }]]
  ])('reconciles a missing resolution callback from a non-waiting %s snapshot', async (_label, status, turns) => {
    const onNativeResume = vi.fn(async () => 'unknown' as const);
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 0, conversation: 'thread-a' }, nativeCodex: { kind: 'codex', resume: 'thread-a' } };
    const f = fixture({ onNativeResume }, context);
    f.respond('thread/resume', threadResult('thread-a', status, turns));
    await settle();

    expect(onNativeResume).toHaveBeenCalledWith('thread-a', undefined, []);
    expect(f.events.some(event => event.type === 'question' || event.type === 'exited')).toBe(false);
    expect(f.events).toContainEqual({ type: 'status', key: 'native-answer-recovery', text: expect.stringContaining('outcome unknown') });
  });

  // a replayed native resolution is forwarded even when its request callback is absent
  it('reconciles a replayed orphan resolution before publishing resume state', async () => {
    const onNativeResume = vi.fn(async (_threadId: string, _pending: unknown, resolved: readonly (string | number)[] = []) => resolved.includes(91) ? 'none' as const : 'unknown' as const);
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 1, conversation: 'thread-a' }, nativeCodex: { kind: 'codex', resume: 'thread-a' } };
    const f = fixture({ onNativeResume }, context, [{ method: 'serverRequest/resolved', params: { requestId: 91, threadId: 'thread-a' } }]);
    f.respond('thread/resume', threadResult('thread-a', { type: 'idle' }, [{ id: 'turn-a', status: 'completed', items: [] }]));
    await settle();

    expect(onNativeResume).toHaveBeenCalledWith('thread-a', undefined, [91]);
    expect(f.events.some(event => event.type === 'status' && event.key === 'native-answer-recovery')).toBe(false);
    expect(f.events.some(event => event.type === 'exited')).toBe(false);
  });

  // a delayed exact orphan resolution clears an already-visible unknown state
  it('clears unknown recovery after a matching delayed resolution', async () => {
    const onNativeResume = vi.fn(async () => 'unknown' as const);
    const onNativeResolutionRequest = vi.fn(async () => true);
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 0, conversation: 'thread-a' }, nativeCodex: { kind: 'codex', resume: 'thread-a' } };
    const f = fixture({ onNativeResume, onNativeResolutionRequest }, context);
    f.respond('thread/resume', threadResult('thread-a', { type: 'idle' }, [{ id: 'turn-a', status: 'completed', items: [] }]));
    await settle();
    f.incoming({ method: 'serverRequest/resolved', params: { requestId: 92, threadId: 'thread-a' } });
    await settle();

    expect(onNativeResolutionRequest).toHaveBeenCalledWith('thread-a', 92);
    expect(f.events).toContainEqual({ type: 'status', key: 'native-answer-recovery' });
  });

  // fresh admitted resume applies selection while same-child reattach remains observational
  it('applies selected settings only when a fresh child resumes an exact thread', async () => {
    const context: ClientContext = { cwd: '/repo', model: { model: 'gpt-selected', effort: 'high' }, nativeCodex: { kind: 'codex', nonce: 'fresh-resume', runtimeVersion: 'newer', resume: 'thread-a', approvalPolicy: 'never', sandbox: 'read-only' } };
    const f = fixture({}, context);
    f.respond('initialize', { userAgent: 'remote-agent-console/newer' });
    await settle();
    f.respond('experimentalFeature/list', { data: [{ name: 'default_mode_request_user_input', enabled: true }] });
    await settle();

    expect(f.request('thread/resume').params).toEqual({ threadId: 'thread-a', model: 'gpt-selected', approvalPolicy: 'never', sandbox: 'read-only' });
    f.respond('thread/resume', threadResult());
    await settle();
    expect(f.events).toContainEqual({ type: 'report', report: { loaded: true, sandbox: { engaged: false }, version: 'newer', nonce: 'fresh-resume' } });
  });

  it('fails closed when reattach status has no exact pending request replay', async () => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 999 }, nativeCodex: { kind: 'codex', resume: 'thread-a' } };
    const f = fixture({}, context);
    f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: ['waitingOnUserInput'] }, [{ id: 'turn-a', status: 'inProgress', items: [] }]));
    await settle();

    expect(f.events).toContainEqual({ type: 'exited' });
    expect(f.closed()).toBe(1);
    expect(f.events.find(event => event.type === 'question')).toBeUndefined();
  });

  it('fails closed when reattach omits authoritative thread status', async () => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 0 }, nativeCodex: { kind: 'codex', resume: 'thread-a' } };
    const f = fixture({}, context);
    f.respond('thread/resume', { thread: { id: 'thread-a', turns: [] } });
    await settle();

    expect(f.events).toContainEqual({ type: 'exited' });
    expect(f.closed()).toBe(1);
    expect(f.events.find(event => event.type === 'conversation')).toBeUndefined();
  });

  it('fails closed when durable replay reconciliation rejects the request', async () => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 1 }, nativeCodex: { kind: 'codex', resume: 'thread-a' } };
    const f = fixture({ onNativeReplay: async () => false }, context);
    f.incoming({ id: 8, method: 'item/tool/requestUserInput', params: nativeParams });
    f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: ['waitingOnUserInput'] }, [{ id: 'turn-a', status: 'inProgress', items: [] }]));
    await settle();

    expect(f.events).toContainEqual({ type: 'exited' });
    expect(f.events.find(event => event.type === 'question')).toBeUndefined();
    expect(f.sent.some(message => message.id === 8)).toBe(false);
  });

  // child loss records uncertainty but never fabricates a native resolution event
  it('records process loss for an unresolved native request without closing it locally', async () => {
    const onNativeLoss = vi.fn(async () => {});
    const f = fixture({ onNativeLoss });
    await startFresh(f);
    f.incoming({ id: 81, method: 'item/tool/requestUserInput', params: nativeParams });
    const id = f.events.find(event => event.type === 'question');

    f.disconnect();
    await settle();
    expect(onNativeLoss).toHaveBeenCalledWith(expect.objectContaining({ requestId: 81 }), 'process-lost');
    expect(f.events).toContainEqual({ type: 'exited' });
    expect(f.events).not.toContainEqual({ type: 'question-closed', id: id?.type === 'question' ? id.question.id : '' });
  });

  it('fails closed when a replayed request does not belong to the restored active turn', async () => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 0 }, nativeCodex: { kind: 'codex', resume: 'thread-a' } };
    const f = fixture({ onNativeReplay: async () => true }, context);
    f.incoming({ id: 9, method: 'item/tool/requestUserInput', params: nativeParams });
    f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: ['waitingOnUserInput'] }, [{ id: 'turn-b', status: 'inProgress', items: [] }]));
    await settle();

    expect(f.events).toContainEqual({ type: 'exited' });
    expect(f.events.find(event => event.type === 'question')).toBeUndefined();
    expect(f.closed()).toBe(1);
  });

  it('cancels the exact turn without answering its pending native question', async () => {
    const f = fixture();
    await startFresh(f, threadResult('thread-a', { type: 'active', activeFlags: [] }, [{ id: 'turn-a', status: 'inProgress', items: [] }]));
    f.incoming({ id: 11, method: 'item/tool/requestUserInput', params: nativeParams });
    const cancelled = f.connection.cancel();
    await settle();
    expect(f.request('turn/interrupt').params).toEqual({ threadId: 'thread-a', turnId: 'turn-a' });
    expect(f.sent.some(message => message.id === 11)).toBe(false);
    f.respond('turn/interrupt', {});
    await settle();
    let closed = false;
    void cancelled.then(() => {
      // observe whether cancel resolved before authoritative closure
      closed = true;
    });
    await settle();
    expect(closed).toBe(false);
    f.incoming({ method: 'serverRequest/resolved', params: { requestId: 11, threadId: 'thread-a' } });
    await settle();
    expect(closed).toBe(false);
    f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'turn-a', status: 'interrupted', items: [] } } });
    await expect(cancelled).resolves.toEqual([]);
    expect(f.events).toContainEqual({ type: 'question-closed', id: expect.stringMatching(/^codex-question-/u) });
  });

  it('refuses unknown server callbacks once without granting them', async () => {
    const f = fixture();
    await startFresh(f);
    f.incoming({ id: 22, method: 'item/commandExecution/requestApproval', params: { decision: 'accept' } });
    f.incoming({ id: 24, method: 'item/permissions/requestApproval', params: { permissions: { network: true } } });

    expect(f.sent).toContainEqual({ id: 22, error: { code: -32601, message: 'Unsupported app-server request' } });
    expect(f.sent).toContainEqual({ id: 24, error: { code: -32601, message: 'Unsupported app-server request' } });
    expect(f.events.find(event => event.type === 'question')).toBeUndefined();
  });

  it('refuses an unsupported callback replayed synchronously by the holder', async () => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 0 }, nativeCodex: { kind: 'codex', resume: 'thread-a' } };
    const f = fixture({}, context, [{ id: 23, method: 'item/fileChange/requestApproval', params: { decision: 'accept' } }]);
    expect(f.sent).toContainEqual({ id: 23, error: { code: -32601, message: 'Unsupported app-server request' } });
    f.respond('thread/resume', threadResult('thread-a'));
    await settle();

    expect(f.events.find(event => event.type === 'question')).toBeUndefined();
    expect(f.events.some(event => event.type === 'exited')).toBe(false);
  });

  it('uses proved native methods for model, naming, and compaction operations', async () => {
    const f = fixture({ schema: { modelList: true, threadSetName: true, threadSettingsUpdate: true, threadCompactStart: true } });
    await startFresh(f);

    const listed = f.connection.models();
    await settle();
    f.respond('model/list', { data: [{ id: 'gpt-test', displayName: 'GPT Test', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }], nextCursor: null });
    await expect(listed).resolves.toEqual([{ id: 'gpt-test', name: 'GPT Test', provider: 'openai', efforts: ['high'] }]);

    const renamed = f.connection.renameConversation('Renamed');
    await settle();
    f.respond('thread/name/set', {});
    await expect(renamed).resolves.toBe(true);
    const changed = f.connection.setModel({ model: 'gpt-next', effort: 'xhigh' });
    await settle();
    f.respond('thread/settings/update', {});
    await expect(changed).resolves.toBe(true);
    const compacted = f.connection.compact({});
    await settle();
    f.respond('thread/compact/start', {});
    await expect(compacted).resolves.toBeUndefined();
  });

  it('maps bounded history without claiming unknown items or duplicate active turns', () => {
    const history = codexHistory([
      { id: 'turn-1', status: 'completed', items: [{ id: 'user-1', type: 'userMessage', clientId: null, content: [{ type: 'text', text: 'hello' }] }, { id: 'answer-1', type: 'agentMessage', text: 'world', phase: 'final_answer' }] },
      { id: 'turn-2', status: 'inProgress', items: [{ id: 'thinking-1', type: 'reasoning', summary: ['working'], content: [] }, { id: 'future-1', type: 'futureItem' }] }
    ]);

    expect(history).toMatchObject({ activePrompt: true, activeTurnId: 'turn-2', previewAnswer: 'world' });
    expect(history.items).toContainEqual({ id: 'turn-1:settled', kind: 'settled', outcome: 'done' });
    expect(history.items.some(item => item.id === 'future-1')).toBe(false);
    expect(() => codexHistory([{ id: 'a', status: 'inProgress', items: [] }, { id: 'b', status: 'inProgress', items: [] }])).toThrow(/multiple active turns/);
  });

  it('keeps explicit detach from synthesizing exit or question closure', async () => {
    const f = fixture();
    await startFresh(f);
    f.incoming({ id: 30, method: 'item/tool/requestUserInput', params: nativeParams });
    const questions = f.events.filter(event => event.type === 'question').length;

    f.connection.close();
    f.disconnect();
    await settle();
    expect(f.events.filter(event => event.type === 'question')).toHaveLength(questions);
    expect(f.events.some(event => event.type === 'question-closed' || event.type === 'exited')).toBe(false);
  });
});
