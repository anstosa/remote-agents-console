import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexHistory, codexQuestionId, codexTranscriptItem, createCodexAgentClient, type CodexAgentClientOptions } from '../src/transports/codex-agent.js';
import { bindNativeAnswerJournal } from '../src/transports/native-answer-binding.js';
import { NativeAnswerJournal } from '../src/transports/native-answer-journal.js';
import type { StockOmxActivationHook } from '../src/transports/stock-omx-activation.js';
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
const recapGuarantees = ['toolsDisabled', 'mcpDisabled', 'shellDisabled', 'fileWritesDisabled', 'memoryWritesDisabled', 'approvalCallbacksDisabled', 'externalEffectsDisabled', 'inheritedGoalsDisabled', 'inheritedToolConfigurationDisabled', 'widerAuthorityDisabled', 'exactSourceAccountModelRevision', 'sourceRevisionFence', 'selectedThreadUnchanged', 'transcriptTreatedAsUntrustedData', 'typedOutputValidated', 'exactTemporaryThreadCleanupReceipt'];

// provide one complete stable collaboration catalog and optional exact read-back
function stableCollaborationResponse(effectiveTurn: unknown = null) {
  return {
    data: [{ name: 'Plan', mode: 'plan', model: null, reasoning_effort: 'medium', reasoningEffortOverride: 'replace', developerInstructions: 'replace' }],
    capabilities: {
      collaborationMode: { support: 'stable', unavailableReason: null },
      collaborationModeSemantics: { modeOverridesModel: true, modeOverridesReasoningEffort: true, modeOverridesDeveloperInstructions: true, modePreservesApprovalPolicy: true, effectiveReadbackRequiresActiveTurn: false, effectiveReadbackSupportsSettledTurn: true },
      recap: { support: 'stable', unavailableReason: null },
      recapRequiredGuarantees: recapGuarantees,
      namedPersonalityStyles: { support: 'unsupported', unavailableReason: 'namedPersonalitySelectionUnavailable' },
      personalityNoneDisablesBakedPersonality: 'stable',
      daybreakOperation: { support: 'unsupported', unavailableReason: 'stableDaybreakOperationUnavailable' },
      daybreakPreferenceMetadata: 'experimentalMetadataOnly',
      daybreakPreferenceGrantsAccess: false
    },
    effectiveTurn
  };
}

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

// provide one direct native child row with complete ownership metadata
function childThread(id: string, parentThreadId = 'thread-a', overrides: Record<string, unknown> = {}) {
  return {
    id,
    cwd: '/repo',
    createdAt: 1,
    parentThreadId,
    agentRole: 'explore',
    agentNickname: 'Atlas',
    status: { type: 'idle' },
    source: { subAgent: { thread_spawn: { parent_thread_id: parentThreadId, depth: 1, agent_role: 'explore', agent_nickname: 'Atlas' } } },
    ...overrides
  };
}

// finish both required archived scopes for one child inventory request
async function respondChildInventory(f: ReturnType<typeof fixture>, current: unknown[], archived: unknown[] = []): Promise<void> {
  f.respond('thread/list', { data: current, nextCursor: null });
  await settle();
  f.respond('thread/list', { data: archived, nextCursor: null });
  await settle();
}

// complete the one fresh-process handshake and thread selection
async function startFresh(f: ReturnType<typeof fixture>, result: unknown = threadResult(), stockReads = false): Promise<void> {
  expect(f.request('initialize').params).toMatchObject({ capabilities: { experimentalApi: true } });
  f.respond('initialize', { userAgent: 'remote-agent-console/newer', codexHome: '/state', platformFamily: 'unix', platformOs: 'linux' });
  await settle();
  expect(f.sent).toContainEqual({ method: 'initialized' });
  f.respond('experimentalFeature/list', { data: [{ name: 'default_mode_request_user_input', enabled: true }] });
  await settle();
  f.respond('thread/start', result);
  await settle();
  // most legacy contract fixtures exercise the stronger optional future read fallback
  if (!stockReads) {
    for (const method of ['thread/memory/read', 'thread/backgroundTerminals/list']) {
      const request = f.request(method);
      f.incoming({ id: request.id, error: { code: -32601, message: 'method unavailable in fixture' } });
      await settle();
    }
  }
}

// represent a fresh or resumed conversation without a native name
function unnamedThread(id = 'thread-a') {
  const result = threadResult(id);
  return { ...result, thread: { ...result.thread, name: null } };
}

// use actual accepted turns and authoritative completion notifications for naming
async function completePrompt(f: ReturnType<typeof fixture>, prompt: string, { threadId = 'thread-a', turnId = 'turn-name', status = 'completed', early = false } = {}) {
  const delivery = f.connection.deliver(prompt);
  await settle();
  // simulate both permitted orderings of native turn completion
  const complete = () => f.incoming({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status, items: [] } } });
  // the notification may overtake its correlated start response
  if (early) complete();
  f.respond('turn/start', { turn: { id: turnId, status: 'inProgress', items: [] } });
  await expect(delivery).resolves.toBe('started');
  // a normal terminal arrives after start acceptance
  if (!early) complete();
  await settle();
}

// answer one successful stock history export with a stable newest-turn recheck
async function respondHistoryExport(f: ReturnType<typeof fixture>, turns: Record<string, unknown>[]): Promise<void> {
  const exact = turns.map(turn => ({ ...turn, itemsView: 'full' }));
  f.respond('thread/read', { thread: { id: 'thread-a', cwd: '/repo', status: { type: 'idle' }, turns: [] } });
  await settle();
  f.respond('thread/turns/list', { data: exact, nextCursor: null, backwardsCursor: exact.length === 0 ? null : 'history-backwards' });
  await settle();
  f.respond('thread/turns/list', { data: exact.length === 0 ? [] : [exact.at(-1)], nextCursor: exact.length > 1 ? 'history-older' : null, backwardsCursor: exact.length === 0 ? null : 'history-latest' });
  await settle();
  f.respond('thread/read', { thread: { id: 'thread-a', cwd: '/repo', status: { type: 'idle' }, turns: [] } });
}

describe('structured Codex agent client', () => {
  // a native skill echo is a user item even when it carries no text
  it('projects a bare typed skill without disclosing its path', () => {
    const skill = { type: 'skill', name: 'review', path: '/private/skills/review/SKILL.md' };
    const item = { id: 'm1', type: 'userMessage', content: [skill] };
    expect(codexTranscriptItem(item)).toEqual({ id: 'm1', kind: 'message', role: 'user', text: '$review' });
    expect(codexTranscriptItem({ ...item, content: [skill, { type: 'text', text: 'Read recent changes' }] })).toMatchObject({ text: 'Read recent changes' });
    expect(codexTranscriptItem({ ...item, content: [{ ...skill, name: '\ninvalid' }] })).toBeUndefined();
  });

  // stock native add and delete carry whole-file content rather than unified hunks
  it.each([
    { type: 'add', format: 'native-add-content', patch: 'marker\n\n@@ literal\n' },
    { type: 'delete', format: 'native-delete-content', patch: 'old content' },
    { type: 'add', format: 'native-add-content', patch: '' }
  ])('preserves exact $type content and its explicit format', ({ type, format, patch }) => {
    const path = '/repo/marker.txt';
    const item = { id: 'edit-a', type: 'fileChange', status: 'inProgress', changes: [{ path, kind: { type }, diff: patch }] };
    expect(codexTranscriptItem(item)).toEqual({ id: 'edit-a', kind: 'tool', name: 'Edit', summary: path, state: 'running', diff: { path, patch, format } });
  });

  // do not label partial, ambiguous or ordinary unified previews as exact whole-file content
  it('marks truncated native content and preserves ordinary unified diff projections', () => {
    const path = '/repo/marker.txt';
    const patch = '@@ -1 +1 @@\n-old\n+new\n';
    const envelope = { id: 'edit-a', type: 'fileChange', status: 'completed' };
    expect(codexTranscriptItem({ ...envelope, changes: [{ path, kind: { type: 'update', movePath: null }, diff: patch }] })).toMatchObject({ diff: { path, patch } });
    expect(codexTranscriptItem({ ...envelope, changes: [{ path, diff: patch }] })).toMatchObject({ diff: { path, patch } });
    const content = 'x'.repeat(64 * 1024 + 1);
    expect(codexTranscriptItem({ ...envelope, changes: [{ path, kind: { type: 'add' }, diff: content }] })).toMatchObject({ diff: { path, patch: content.slice(1), format: 'native-add-content', truncated: true } });
    const multiple = codexTranscriptItem({ ...envelope, changes: [{ path, kind: { type: 'add' }, diff: 'first' }, { path: '/repo/second.txt', kind: { type: 'delete' }, diff: 'second' }] });
    expect(multiple).toMatchObject({ diff: { path: '', patch: 'first\nsecond' } });
    expect(multiple).not.toHaveProperty('diff.format');
    expect(codexTranscriptItem({ ...envelope, changes: [{ path, kind: { type: 'add' }, diff: 'first' }, null] })).not.toHaveProperty('diff.format');
    expect(codexTranscriptItem({ ...envelope, changes: [{ path, kind: { type: 'unknown' }, diff: patch }] })).not.toHaveProperty('diff.format');
  });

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

  it('correlates managed native lifecycle only after response and notification agree', async () => {
    const f = fixture();
    await startFresh(f);
    const delivered = f.connection.deliver('managed', { clientUserMessageId: 'calendar-delivery-a' });
    await settle();
    f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn: { id: 'turn-managed', status: 'inProgress', items: [] } } });
    expect(f.events).not.toContainEqual({ type: 'native-lifecycle', lifecycle: expect.objectContaining({ type: 'started', turnId: 'turn-managed' }) });
    f.incoming({ id: 71, method: 'item/tool/requestUserInput', params: { ...nativeParams, turnId: 'turn-managed' } });
    const opened = f.events.find(event => event.type === 'question' && event.question.id.startsWith('codex-question-'));
    f.incoming({ method: 'serverRequest/resolved', params: { requestId: 71, threadId: 'thread-a' } });
    await settle();
    expect(opened).toBeDefined();
    f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'turn-managed', status: 'completed', items: [] } } });
    expect(f.events.filter(event => event.type === 'native-lifecycle' && event.lifecycle.turnId === 'turn-managed')).toEqual([]);

    f.respond('turn/start', { turn: { id: 'turn-managed', status: 'inProgress', items: [] } });
    await expect(delivered).resolves.toBe('started');
    expect(f.events.filter(event => event.type === 'native-lifecycle' && event.lifecycle.turnId === 'turn-managed')).toEqual([
      { type: 'native-lifecycle', lifecycle: { type: 'started', conversationId: 'thread-a', turnId: 'turn-managed', clientUserMessageId: 'calendar-delivery-a', at: expect.any(Number) } },
      { type: 'native-lifecycle', lifecycle: { type: 'question-opened', conversationId: 'thread-a', turnId: 'turn-managed', requestId: 71, itemId: 'item-a', at: expect.any(Number) } },
      { type: 'native-lifecycle', lifecycle: { type: 'question-resolved', conversationId: 'thread-a', turnId: 'turn-managed', requestId: 71, itemId: 'item-a', at: expect.any(Number) } },
      { type: 'native-lifecycle', lifecycle: { type: 'settled', conversationId: 'thread-a', turnId: 'turn-managed', outcome: 'done', at: expect.any(Number) } }
    ]);

    f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn: { id: 'turn-autonomous', status: 'inProgress', items: [] } } });
    expect(f.events).not.toContainEqual({ type: 'native-lifecycle', lifecycle: expect.objectContaining({ type: 'started', turnId: 'turn-autonomous' }) });
  });

  it('negotiates optional capability overlays without changing mandatory admission', async () => {
    const verifyNativeRuntime = vi.fn(async () => ({ admitted: true as const, capabilities: { threadGoalGet: true, threadSetName: true } }));
    const f = fixture({ verifyNativeRuntime });
    await startFresh(f);

    expect(f.connection.capabilities?.()).toMatchObject({ threadGoalGet: true, threadSetName: true, modelList: false, threadGoalSet: false });
    expect(f.events).toContainEqual({ type: 'capabilities', capabilities: expect.objectContaining({ threadGoalGet: true, threadSetName: true, turnStartModel: false }) });
  });

  it('discovers and confirms one exact next-turn collaboration mode', async () => {
    const f = fixture();
    await startFresh(f);
    expect(f.request('collaborationMode/list').params).toEqual({});
    f.respond('collaborationMode/list', stableCollaborationResponse());
    await settle();

    expect(f.connection.capabilities?.()).toMatchObject({ collaborationModeList: true, turnStartCollaborationMode: true, threadRecap: true });
    await expect(f.connection.setCollaborationMode?.('Plan')).resolves.toBe(true);
    expect(f.events).toContainEqual({ type: 'collaboration-mode-pending', pending: 'Plan' });

    const delivered = f.connection.deliver('plan this');
    await settle();
    expect(f.request('turn/start').params).toMatchObject({
      threadId: 'thread-a',
      collaborationMode: { mode: 'plan', settings: { model: 'gpt-test', reasoning_effort: 'medium', developer_instructions: null } }
    });
    f.respond('turn/start', { turn: { id: 'turn-plan', status: 'inProgress', items: [] } });
    await settle();
    expect(f.request('collaborationMode/list').params).toEqual({ threadId: 'thread-a', turnId: 'turn-plan' });
    f.respond('collaborationMode/list', stableCollaborationResponse({
      threadId: 'thread-a',
      turnId: 'turn-plan',
      status: 'available',
      source: 'activeTurn',
      observationRevision: 'observation-plan',
      settings: { collaborationMode: 'plan', developerInstructionsPresent: true, developerInstructionsKnown: true, model: 'gpt-test', reasoningEffort: 'medium', approvalPolicy: 'never', approvalsReviewer: 'user', personality: null, personalityKnown: true, personalityEffect: 'notRequested' }
    }));

    await expect(delivered).resolves.toBe('started');
    expect(f.events).toContainEqual({ type: 'collaboration-mode-pending' });
    expect(f.events).toContainEqual({ type: 'collaboration-mode', current: { conversationId: 'thread-a', turnId: 'turn-plan', status: 'available', source: 'active-turn', observationRevision: 'observation-plan', mode: 'plan' } });
  });

  it('stages stock experimental Plan and waits for the exact settings event', async () => {
    const f = fixture();
    await startFresh(f, threadResult(), true);
    f.respond('collaborationMode/list', { data: [{ name: 'Plan', mode: 'plan', model: null, reasoning_effort: 'high' }, { name: 'Default', mode: 'default', model: null, reasoning_effort: null }] });
    await settle();

    expect(f.connection.capabilities?.()).toMatchObject({ collaborationModeList: true, turnStartCollaborationMode: true, threadRecap: false });
    await expect(f.connection.setCollaborationMode?.('Plan')).resolves.toBe(true);
    const delivered = f.connection.deliver('plan this');
    await settle();
    expect(f.request('turn/start').params).toMatchObject({
      threadId: 'thread-a',
      collaborationMode: { mode: 'plan', settings: { model: 'gpt-test', reasoning_effort: 'high', developer_instructions: null } }
    });
    f.incoming({ method: 'thread/settings/updated', params: { threadId: 'thread-a', threadSettings: { model: 'gpt-test', effort: 'high', serviceTier: null, collaborationMode: { mode: 'plan', settings: { model: 'gpt-test', reasoning_effort: 'high', developer_instructions: null } } } } });
    f.respond('turn/start', { turn: { id: 'turn-plan', status: 'inProgress', items: [] } });

    await expect(delivered).resolves.toBe('started');
    expect(f.events).toContainEqual({ type: 'collaboration-mode', current: { conversationId: 'thread-a', turnId: 'turn-plan', status: 'available', source: 'settings-event', mode: 'plan' } });
    expect(f.sent.filter(message => message.method === 'collaborationMode/list' && typeof message.params === 'object' && message.params !== null && 'threadId' in message.params)).toHaveLength(0);
  });

  it('does not attribute delayed Plan settings after settlement or supersession', async () => {
    const settings = { threadId: 'thread-a', threadSettings: { model: 'gpt-test', effort: 'high', serviceTier: null, collaborationMode: { mode: 'plan', settings: { model: 'gpt-test', reasoning_effort: 'high', developer_instructions: 'built-in plan mode' } } } };
    const settled = fixture();
    await startFresh(settled, threadResult(), true);
    settled.respond('collaborationMode/list', { data: [{ name: 'Plan', mode: 'plan', model: null, reasoning_effort: 'high' }] });
    await settle();
    await expect(settled.connection.setCollaborationMode?.('Plan')).resolves.toBe(true);
    const settledDelivery = settled.connection.deliver('plan this');
    await settle();
    settled.respond('turn/start', { turn: { id: 'turn-settled', status: 'inProgress', items: [] } });
    await expect(settledDelivery).resolves.toBe('started');
    settled.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'turn-settled', status: 'completed', items: [] } } });
    settled.incoming({ method: 'thread/settings/updated', params: settings });
    expect(settled.events.filter(event => event.type === 'collaboration-mode')).toHaveLength(0);

    const superseded = fixture();
    await startFresh(superseded, threadResult(), true);
    superseded.respond('collaborationMode/list', { data: [{ name: 'Plan', mode: 'plan', model: null, reasoning_effort: 'high' }] });
    await settle();
    await expect(superseded.connection.setCollaborationMode?.('Plan')).resolves.toBe(true);
    const supersededDelivery = superseded.connection.deliver('plan this');
    await settle();
    superseded.respond('turn/start', { turn: { id: 'turn-original', status: 'inProgress', items: [] } });
    await expect(supersededDelivery).resolves.toBe('started');
    superseded.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn: { id: 'turn-newer', status: 'inProgress', items: [] } } });
    superseded.incoming({ method: 'thread/settings/updated', params: settings });
    expect(superseded.events.filter(event => event.type === 'collaboration-mode')).toHaveLength(0);

    const terminalBeforeResponse = fixture();
    await startFresh(terminalBeforeResponse, threadResult(), true);
    terminalBeforeResponse.respond('collaborationMode/list', { data: [{ name: 'Plan', mode: 'plan', model: null, reasoning_effort: 'high' }] });
    await settle();
    await expect(terminalBeforeResponse.connection.setCollaborationMode?.('Plan')).resolves.toBe(true);
    const terminalDelivery = terminalBeforeResponse.connection.deliver('plan this');
    await settle();
    terminalBeforeResponse.incoming({ method: 'thread/settings/updated', params: settings });
    terminalBeforeResponse.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'turn-race', status: 'completed', items: [] } } });
    terminalBeforeResponse.respond('turn/start', { turn: { id: 'turn-race', status: 'inProgress', items: [] } });
    await expect(terminalDelivery).resolves.toBe('started');
    expect(terminalBeforeResponse.events.filter(event => event.type === 'collaboration-mode')).toHaveLength(0);

    const supersededBeforeResponse = fixture();
    await startFresh(supersededBeforeResponse, threadResult(), true);
    supersededBeforeResponse.respond('collaborationMode/list', { data: [{ name: 'Plan', mode: 'plan', model: null, reasoning_effort: 'high' }] });
    await settle();
    await expect(supersededBeforeResponse.connection.setCollaborationMode?.('Plan')).resolves.toBe(true);
    const supersededBeforeDelivery = supersededBeforeResponse.connection.deliver('plan this');
    await settle();
    supersededBeforeResponse.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn: { id: 'turn-newer', status: 'inProgress', items: [] } } });
    supersededBeforeResponse.respond('turn/start', { turn: { id: 'turn-original', status: 'inProgress', items: [] } });
    await expect(supersededBeforeDelivery).resolves.toBe('started');
    supersededBeforeResponse.incoming({ method: 'thread/settings/updated', params: settings });
    expect(supersededBeforeResponse.events.filter(event => event.type === 'collaboration-mode')).toHaveLength(0);
  });

  // actual stock settings/update is a model-free selected-thread action, not a shared config edit
  it('updates stock Plan and reasoning summary with exact native settings events', async () => {
    const f = fixture({ schema: { stockThreadSettingsUpdate: true, stockConfigSummaryStage: true } });
    await startFresh(f, threadResult(), true);
    f.respond('collaborationMode/list', { data: [{ name: 'Plan', mode: 'plan', model: null, reasoning_effort: 'high' }] });
    await settle();
    const selected = f.connection.setCollaborationMode?.('Plan');
    await settle();
    const collaborationMode = { mode: 'plan', settings: { model: 'gpt-test', reasoning_effort: 'high', developer_instructions: null } };
    expect(f.request('thread/settings/update').params).toEqual({ threadId: 'thread-a', collaborationMode });
    // unrelated events must neither prematurely refuse nor overwrite the exact matching receipt
    f.incoming({ method: 'thread/settings/updated', params: { threadId: 'thread-a', threadSettings: { model: 'gpt-test', summary: 'auto' } } });
    f.incoming({ method: 'thread/settings/updated', params: { threadId: 'thread-a', threadSettings: { model: 'gpt-test', effort: 'high', collaborationMode: { ...collaborationMode, settings: { ...collaborationMode.settings, developer_instructions: 'built-in Plan' } } } } });
    f.incoming({ method: 'thread/settings/updated', params: { threadId: 'thread-a', threadSettings: { model: 'gpt-test', summary: 'auto' } } });
    f.respond('thread/settings/update', {});
    await expect(selected).resolves.toBe(true);
    expect(f.events).toContainEqual({ type: 'collaboration-mode', current: { conversationId: 'thread-a', status: 'available', source: 'selected-settings', mode: 'plan' } });
    const summary = f.connection.setReasoningSummary?.('concise');
    await settle();
    expect(f.request('thread/settings/update').params).toEqual({ threadId: 'thread-a', summary: 'concise' });
    f.respond('thread/settings/update', {});
    await settle();
    f.incoming({ method: 'thread/settings/updated', params: { threadId: 'thread-a', threadSettings: { model: 'gpt-test', effort: 'high', summary: 'concise' } } });
    await expect(summary).resolves.toBe(true);
    expect(f.events).toContainEqual({ type: 'reasoning-summary-observed', value: 'concise' });
    expect(f.sent.some(message => message.method === 'turn/start' || message.method === 'config/batchWrite')).toBe(false);
  });

  // a refused or mismatched stock update is not retried as a future turn setting
  it('refuses denied stock settings writes and accepts only exact resume mode metadata', async () => {
    const f = fixture({ schema: { stockThreadSettingsUpdate: true, stockConfigSummaryStage: true } });
    await startFresh(f, threadResult(), true);
    f.respond('collaborationMode/list', { data: [{ name: 'Plan', mode: 'plan', model: null, reasoning_effort: 'high' }] });
    await settle();
    const selected = f.connection.setCollaborationMode?.('Plan');
    await settle();
    f.incoming({ id: f.request('thread/settings/update').id, error: { code: -32603, message: 'denied' } });
    await expect(selected).resolves.toBe(false);
    expect(f.events.some(event => event.type === 'collaboration-mode-pending' && event.pending === 'Plan')).toBe(false);
    const resumed = f.connection.switchConversation?.('thread-b');
    await settle();
    f.respond('thread/resume', { ...threadResult('thread-b'), collaborationMode: { mode: 'plan', settings: { model: 'gpt-test', reasoning_effort: 'high', developer_instructions: 'built-in Plan' } } });
    await expect(resumed).resolves.toBe(true);
    expect(f.events).toContainEqual({ type: 'collaboration-mode', current: { conversationId: 'thread-b', status: 'available', source: 'resumed-settings', mode: 'plan' } });
    // a definitive denial after valid resume readback must preserve that observation
    f.respond('collaborationMode/list', { data: [{ name: 'Default', mode: 'default', model: null, reasoning_effort: null }] });
    await settle();
    const priorEvents = f.events.length;
    const denied = f.connection.setCollaborationMode?.('Default');
    await settle();
    f.incoming({ id: f.request('thread/settings/update').id, error: { code: -32603, message: 'denied' } });
    await expect(denied).resolves.toBe(false);
    expect(f.events.slice(priorEvents).some(event => event.type === 'collaboration-mode-cleared')).toBe(false);
  });

  it('reads stock memory and paginated terminal inventory without enabling mutations', async () => {
    const f = fixture();
    await startFresh(f, threadResult(), true);
    f.respond('thread/memory/read', { threadId: 'thread-a', scope: 'selectedLocalProfilePipeline', pipeline: 'v2', summaryStatus: 'available', summary: 'remembered', futureGenerationMode: 'enabled', capabilities: { scopedSummaryRead: 'stable', futureGenerationModeSet: 'stable', globalReset: 'unsupported' } });
    await settle();
    f.respond('memory/status', { v2Ready: true, v2ConsolidatedThreads: 24 });
    f.respond('thread/backgroundTerminals/list', { data: [], nextCursor: null });
    await settle();
    expect(f.connection.capabilities?.()).toMatchObject({ threadMemoryStateRead: true, threadMemoryModeSet: false, backgroundTerminalList: true, backgroundTerminalStopPreview: false, backgroundTerminalStopCommit: false });

    const memory = f.connection.memoryState?.();
    await settle();
    f.respond('thread/memory/read', { summary: null });
    await settle();
    f.respond('memory/status', { v2Ready: false, v2ConsolidatedThreads: 4 });
    await expect(memory).resolves.toEqual({ conversationId: 'thread-a', scope: 'selected-local-profile-pipeline', summaryStatus: 'unavailable-or-disabled', v2Ready: false, v2ConsolidatedThreads: 4, futureGenerationModeSet: 'unsupported' });

    const terminals = f.connection.backgroundTerminals?.();
    await settle();
    expect(f.request('thread/backgroundTerminals/list').params).toEqual({ threadId: 'thread-a', limit: 100 });
    f.respond('thread/backgroundTerminals/list', { data: [{ itemId: 'item-a', processId: 'process-a', command: 'sleep 1', cwd: '/repo' }], nextCursor: 'terminals-next' });
    await settle();
    expect(f.request('thread/backgroundTerminals/list').params).toEqual({ threadId: 'thread-a', limit: 100, cursor: 'terminals-next' });
    f.respond('thread/backgroundTerminals/list', { data: [{ itemId: 'item-b', processId: 'process-b', command: 'sleep 2', cwd: '/repo' }], nextCursor: null });
    await expect(terminals).resolves.toEqual({ conversationId: 'thread-a', terminals: [{ itemId: 'item-a', processId: 'process-a' }, { itemId: 'item-b', processId: 'process-b' }], canPreviewStop: false });
    await expect(f.connection.setMemoryMode?.('enabled', 'disabled')).resolves.toBeUndefined();
    await expect(f.connection.previewBackgroundTerminalStop?.({ all: true, terminals: [{ itemId: 'item-a', processId: 'process-a' }] })).resolves.toBeUndefined();
  });

  // an advertised setter needs an observed prior mode before it can offer compare-and-set
  it('publishes scoped memory reads without authorizing a setter until the prior mode is known', async () => {
    const f = fixture();
    await startFresh(f);
    const scoped = {
      threadId: 'thread-a', scope: 'selectedLocalProfilePipeline', pipeline: 'v2', summaryStatus: 'available', summary: 'remembered',
      capabilities: { scopedSummaryRead: 'stable', futureGenerationModeSet: 'stable', globalReset: 'unsupported' },
    };
    f.respond('thread/memory/state/read', { ...scoped, futureGenerationMode: null });
    await settle();
    expect(f.connection.capabilities?.()).toMatchObject({ threadMemoryStateRead: true, threadMemoryModeSet: false });

    // refresh the exact selected state without issuing any writes
    const refresh = async (state: unknown) => {
      const memory = f.connection.memoryState?.();
      await settle();
      const stock = f.request('thread/memory/read');
      f.incoming({ id: stock.id, error: { code: -32601, message: 'method unavailable in fixture' } });
      await settle();
      f.respond('thread/memory/state/read', state);
      return await memory;
    };

    expect(await refresh({ ...scoped, futureGenerationMode: 'enabled' })).toMatchObject({ summary: 'remembered', futureGenerationMode: 'enabled', futureGenerationModeSet: 'stable' });
    expect(f.connection.capabilities?.()).toMatchObject({ threadMemoryStateRead: true, threadMemoryModeSet: true });

    const refreshed = await refresh(scoped);
    expect(refreshed).toMatchObject({ summary: 'remembered', futureGenerationModeSet: 'stable' });
    expect(refreshed).not.toHaveProperty('futureGenerationMode');
    expect(f.connection.capabilities?.()).toMatchObject({ threadMemoryStateRead: true, threadMemoryModeSet: false });
    expect(f.events.filter(event => event.type === 'capabilities').at(-1)).toMatchObject({ capabilities: { threadMemoryStateRead: true, threadMemoryModeSet: false } });
    await expect(f.connection.setMemoryMode?.('enabled', 'disabled')).resolves.toBeUndefined();
    expect(f.sent.some(message => message.method === 'thread/memoryMode/set')).toBe(false);
  });

  it('does not fall through after denied or malformed stock reads', async () => {
    const f = fixture();
    await startFresh(f, threadResult(), true);
    const initialMemory = f.request('thread/memory/read');
    f.incoming({ id: initialMemory.id, error: { code: -32000, message: 'denied' } });
    f.respond('thread/backgroundTerminals/list', { data: [{ itemId: 'broken' }], nextCursor: null });
    await settle();
    expect(f.sent.some(message => message.method === 'thread/memory/state/read' || message.method === 'thread/backgroundTerminals/control/list')).toBe(false);

    const memory = f.connection.memoryState?.();
    await settle();
    f.respond('thread/memory/read', { summary: 7 });
    await settle();
    f.respond('memory/status', { v2Ready: true, v2ConsolidatedThreads: 1 });
    await expect(memory).resolves.toBeUndefined();
    const terminals = f.connection.backgroundTerminals?.();
    await settle();
    const deniedTerminals = f.request('thread/backgroundTerminals/list');
    f.incoming({ id: deniedTerminals.id, error: { code: -32000, message: 'denied' } });
    await expect(terminals).resolves.toBeUndefined();
    const pagedTerminals = f.connection.backgroundTerminals?.();
    await settle();
    f.respond('thread/backgroundTerminals/list', { data: [{ itemId: 'item-a', processId: 'process-a', command: 'sleep 1', cwd: '/repo' }], nextCursor: 'terminals-next' });
    await settle();
    const laterPage = f.request('thread/backgroundTerminals/list');
    f.incoming({ id: laterPage.id, error: { code: -32601, message: 'late method error' } });
    await expect(pagedTerminals).resolves.toBeUndefined();
    expect(f.sent.some(message => message.method === 'thread/memory/state/read' || message.method === 'thread/backgroundTerminals/control/list')).toBe(false);
  });

  it('returns an immediate terminal receipt for one previewed background terminal incarnation set', async () => {
    const first = { itemId: 'item-a', processId: '41', generation: '00000000-0000-0000-0000-000000000001' };
    const second = { itemId: 'item-b', processId: '42', generation: '00000000-0000-0000-0000-000000000002' };
    const operationId = '00000000-0000-7000-8000-000000000003';
    const f = fixture();
    await startFresh(f);
    expect(f.request('thread/backgroundTerminals/control/list').params).toEqual({ threadId: 'thread-a' });
    f.respond('thread/backgroundTerminals/control/list', { threadId: 'thread-a', terminals: [first, second], canPreviewStop: true });
    await settle();
    expect(f.connection.capabilities?.()).toMatchObject({ backgroundTerminalList: true, backgroundTerminalStopPreview: true, backgroundTerminalStopCommit: false });

    const inventory = f.connection.backgroundTerminals?.();
    await settle();
    const stockInventory = f.request('thread/backgroundTerminals/list');
    f.incoming({ id: stockInventory.id, error: { code: -32601, message: 'method unavailable in fixture' } });
    await settle();
    f.respond('thread/backgroundTerminals/control/list', { threadId: 'thread-a', terminals: [first, second], canPreviewStop: true });
    await expect(inventory).resolves.toEqual({ conversationId: 'thread-a', terminals: [first, second], canPreviewStop: true });

    const previewed = f.connection.previewBackgroundTerminalStop?.({ all: true, terminals: [first, second] });
    await settle();
    expect(f.request('thread/backgroundTerminals/control/preview').params).toEqual({ threadId: 'thread-a', all: true, terminals: [first, second] });
    f.respond('thread/backgroundTerminals/control/preview', { threadId: 'thread-a', all: true, terminals: [second, first], operationId, expiresInMs: 120_000, canCommit: true });
    await expect(previewed).resolves.toEqual({ conversationId: 'thread-a', all: true, terminals: [second, first], operationId, expiresInMs: 120_000, canCommit: true });
    expect(f.connection.capabilities?.()).toMatchObject({ backgroundTerminalStopCommit: true });

    const requestsBeforeRefusal = f.sent.filter(message => message.method === 'thread/backgroundTerminals/control/commit').length;
    await expect(f.connection.commitBackgroundTerminalStop?.(operationId, false as true)).resolves.toBeUndefined();
    expect(f.sent.filter(message => message.method === 'thread/backgroundTerminals/control/commit')).toHaveLength(requestsBeforeRefusal);
    const committed = f.connection.commitBackgroundTerminalStop?.(operationId, true);
    await settle();
    expect(f.request('thread/backgroundTerminals/control/commit').params).toEqual({ threadId: 'thread-a', operationId, confirmed: true });
    f.respond('thread/backgroundTerminals/control/commit', { threadId: 'thread-a', operationId, terminal: true, complete: true, outcomes: [{ terminal: first, status: 'exitObserved' }, { terminal: second, status: 'exitObserved' }] });
    await expect(committed).resolves.toEqual({ conversationId: 'thread-a', operationId, terminal: true, complete: true, outcomes: [{ terminal: first, status: 'exit-observed' }, { terminal: second, status: 'exit-observed' }] });
    // a consumed preview never dispatches a second commit
    await expect(f.connection.commitBackgroundTerminalStop?.(operationId, true)).resolves.toBeUndefined();
    expect(f.sent.filter(message => message.method === 'thread/backgroundTerminals/control/commit')).toHaveLength(requestsBeforeRefusal + 1);
  });

  it('settles one acknowledged dispatch through an exact idempotent receipt re-read', async () => {
    const terminal = { itemId: 'item-a', processId: '41', generation: '00000000-0000-0000-0000-000000000001' };
    const operationId = '00000000-0000-7000-8000-000000000003';
    const f = fixture();
    await startFresh(f);
    f.respond('thread/backgroundTerminals/control/list', { threadId: 'thread-a', terminals: [terminal], canPreviewStop: true });
    await settle();
    const previewed = f.connection.previewBackgroundTerminalStop?.({ all: true, terminals: [terminal] });
    await settle();
    f.respond('thread/backgroundTerminals/control/preview', { threadId: 'thread-a', all: true, terminals: [terminal], operationId, expiresInMs: 120_000, canCommit: true });
    await expect(previewed).resolves.toBeDefined();

    const committed = f.connection.commitBackgroundTerminalStop?.(operationId, true);
    await settle();
    f.respond('thread/backgroundTerminals/control/commit', { threadId: 'thread-a', operationId, terminal: false, complete: false, outcomes: [{ terminal, status: 'terminationDispatching' }] });
    await settle();
    expect(f.sent.filter(message => message.method === 'thread/backgroundTerminals/control/commit')).toHaveLength(2);
    expect(f.request('thread/backgroundTerminals/control/commit').params).toEqual({ threadId: 'thread-a', operationId, confirmed: true });
    f.respond('thread/backgroundTerminals/control/commit', { threadId: 'thread-a', operationId, terminal: true, complete: true, outcomes: [{ terminal, status: 'exitObserved' }] });

    await expect(committed).resolves.toEqual({ conversationId: 'thread-a', operationId, terminal: true, complete: true, outcomes: [{ terminal, status: 'exit-observed' }] });
    expect(f.sent.filter(message => message.method === 'thread/backgroundTerminals/control/commit')).toHaveLength(2);
  });

  it('does not re-read after a malformed initial terminal stop receipt', async () => {
    const terminal = { itemId: 'item-a', processId: '41', generation: '00000000-0000-0000-0000-000000000001' };
    const operationId = '00000000-0000-7000-8000-000000000003';
    const f = fixture();
    await startFresh(f);
    f.respond('thread/backgroundTerminals/control/list', { threadId: 'thread-a', terminals: [terminal], canPreviewStop: true });
    await settle();
    const previewed = f.connection.previewBackgroundTerminalStop?.({ all: true, terminals: [terminal] });
    await settle();
    f.respond('thread/backgroundTerminals/control/preview', { threadId: 'thread-a', all: true, terminals: [terminal], operationId, expiresInMs: 120_000, canCommit: true });
    await expect(previewed).resolves.toBeDefined();

    const committed = f.connection.commitBackgroundTerminalStop?.(operationId, true);
    await settle();
    f.respond('thread/backgroundTerminals/control/commit', { threadId: 'thread-a', operationId, terminal: false, complete: false, outcomes: [] });

    await expect(committed).resolves.toBeUndefined();
    expect(f.sent.filter(message => message.method === 'thread/backgroundTerminals/control/commit')).toHaveLength(1);
  });

  it('does not retry an ambiguous initial terminal stop transport failure', async () => {
    const terminal = { itemId: 'item-a', processId: '41', generation: '00000000-0000-0000-0000-000000000001' };
    const operationId = '00000000-0000-7000-8000-000000000003';
    const f = fixture();
    await startFresh(f);
    f.respond('thread/backgroundTerminals/control/list', { threadId: 'thread-a', terminals: [terminal], canPreviewStop: true });
    await settle();
    const previewed = f.connection.previewBackgroundTerminalStop?.({ all: true, terminals: [terminal] });
    await settle();
    f.respond('thread/backgroundTerminals/control/preview', { threadId: 'thread-a', all: true, terminals: [terminal], operationId, expiresInMs: 120_000, canCommit: true });
    await expect(previewed).resolves.toBeDefined();

    const committed = f.connection.commitBackgroundTerminalStop?.(operationId, true);
    await settle();
    const initial = f.request('thread/backgroundTerminals/control/commit');
    f.incoming({ id: initial.id, error: { code: -32000, message: 'transport unavailable' } });

    await expect(committed).resolves.toBeUndefined();
    expect(f.sent.filter(message => message.method === 'thread/backgroundTerminals/control/commit')).toHaveLength(1);
  });

  it('returns the last proved incomplete receipt after one duplicate transport failure', async () => {
    const terminal = { itemId: 'item-a', processId: '41', generation: '00000000-0000-0000-0000-000000000001' };
    const operationId = '00000000-0000-7000-8000-000000000003';
    const f = fixture();
    await startFresh(f);
    f.respond('thread/backgroundTerminals/control/list', { threadId: 'thread-a', terminals: [terminal], canPreviewStop: true });
    await settle();
    const previewed = f.connection.previewBackgroundTerminalStop?.({ all: true, terminals: [terminal] });
    await settle();
    f.respond('thread/backgroundTerminals/control/preview', { threadId: 'thread-a', all: true, terminals: [terminal], operationId, expiresInMs: 120_000, canCommit: true });
    await expect(previewed).resolves.toBeDefined();

    const committed = f.connection.commitBackgroundTerminalStop?.(operationId, true);
    await settle();
    f.respond('thread/backgroundTerminals/control/commit', { threadId: 'thread-a', operationId, terminal: false, complete: false, outcomes: [{ terminal, status: 'terminationDispatching' }] });
    await settle();
    const duplicate = f.request('thread/backgroundTerminals/control/commit');
    f.incoming({ id: duplicate.id, error: { code: -32000, message: 'transport unavailable' } });

    await expect(committed).resolves.toEqual({ conversationId: 'thread-a', operationId, terminal: false, complete: false, outcomes: [{ terminal, status: 'termination-dispatching' }] });
    expect(f.sent.filter(message => message.method === 'thread/backgroundTerminals/control/commit')).toHaveLength(2);
  });

  it('fails closed when terminal stop scope changes before a duplicate receipt read', async () => {
    const terminal = { itemId: 'item-a', processId: '41', generation: '00000000-0000-0000-0000-000000000001' };
    const operationId = '00000000-0000-7000-8000-000000000003';
    const f = fixture();
    await startFresh(f);
    f.respond('thread/backgroundTerminals/control/list', { threadId: 'thread-a', terminals: [terminal], canPreviewStop: true });
    await settle();
    const previewed = f.connection.previewBackgroundTerminalStop?.({ all: true, terminals: [terminal] });
    await settle();
    f.respond('thread/backgroundTerminals/control/preview', { threadId: 'thread-a', all: true, terminals: [terminal], operationId, expiresInMs: 120_000, canCommit: true });
    await expect(previewed).resolves.toBeDefined();

    const committed = f.connection.commitBackgroundTerminalStop?.(operationId, true);
    await settle();
    f.respond('thread/backgroundTerminals/control/commit', { threadId: 'thread-a', operationId, terminal: false, complete: false, outcomes: [{ terminal, status: 'terminationDispatching' }] });
    f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn: { id: 'turn-race', status: 'inProgress', items: [] } } });

    await expect(committed).resolves.toBeUndefined();
    expect(f.sent.filter(message => message.method === 'thread/backgroundTerminals/control/commit')).toHaveLength(1);
  });

  it('returns only bounded redacted native metadata from proved read surfaces', async () => {
    const schema = { nativeWarningsRead: true, nativeDebugConfigRead: true, nativeMcpRead: true, nativePluginsRead: true, nativeUsageRead: true, nativeHooksRead: true, stockImportPreview: true, stockAccountRead: true, stockFeedbackPreview: true, stockRuntimeRead: true };
    const f = fixture({ schema });
    await startFresh(f);

    expect(f.request('app/installed').params).toEqual({ threadId: 'thread-a', forceRefresh: false });
    f.respond('app/installed', { apps: [{ id: 'app-a', runtimeName: 'Calendar', enabled: true, callable: true }] });
    await settle();
    expect(f.connection.capabilities?.()).toMatchObject({ nativeAppsRead: true });

    f.incoming({ method: 'warning', params: { threadId: 'thread-a', message: 'General warning shown to operator' } });
    f.incoming({ method: 'configWarning', params: { summary: 'secret config warning', path: '/outside/config.toml', details: 'token=secret' } });
    await expect(f.connection.readNative?.('warnings')).resolves.toEqual({ kind: 'warnings', lines: ['Warnings observed for this selected thread on this connection: 2.', 'General warnings: 1; configuration warnings: 1.', 'Recent displayed general warnings:', 'General warning shown to operator', 'Configuration warning text, paths, and details are redacted.'] });

    const debugRead = f.connection.readNative?.('debug-config');
    await settle();
    expect(f.request('config/read').params).toEqual({ cwd: '/repo', includeLayers: true });
    f.respond('config/read', {
      config: { secret: 'token', model: 'gpt-test', model_provider: 'openai', model_reasoning_effort: 'high', approval_policy: 'never', sandbox_mode: 'workspace-write', mcp_servers: { internal: { command: '/outside/private-server', enabled: true } } },
      origins: { secret: { name: { type: 'user', file: '/outside/config.toml' }, version: '1' }, model: { name: { type: 'user', file: '/private/model-config.toml' }, version: 'private-version' } },
      layers: [{ config: { secret: 'token' }, name: { type: 'user', file: '/outside/config.toml' }, version: '1' }, { config: {}, name: { type: 'project', dotCodexFolder: '/repo/.codex' }, version: '2' }]
    });
    await settle();
    expect(f.request('configRequirements/read').params).toBeUndefined();
    f.respond('configRequirements/read', { requirements: { allowedSandboxModes: ['workspace-write'], featureRequirements: { private_feature: true } }, supportsIndependentSpeedModes: true });
    await expect(debugRead).resolves.toEqual({ kind: 'debug-config', lines: ['Configuration layers: 2.', 'Layer types: project: 1, user: 1.', 'Native layer order: user → project.', 'Managed requirement fields: 2.', 'Model: gpt-test.', 'Model provider: openai.', 'Reasoning effort: high.', 'Approval policy: never.', 'Sandbox mode: workspace-write.', 'Effective setting sources: model: user.'] });

    f.incoming({ method: 'mcpServer/startupStatus/updated', params: { threadId: 'thread-a', name: 'internal', status: 'ready', environmentId: null, error: null } });
    f.incoming({ method: 'mcpServer/startupStatus/updated', params: { threadId: 'other-thread', name: 'foreign', status: 'failed', environmentId: null, error: 'private error' } });
    const mcpRead = f.connection.readNative?.('mcp');
    await settle();
    expect(f.request('config/read').params).toEqual({ cwd: '/repo', includeLayers: false });
    f.respond('config/read', { config: { mcp_servers: { internal: { command: '/outside/private-server', env: { TOKEN: 'secret' } }, disabled: { url: 'https://secret.example/path', enabled: false } } }, origins: {} });
    await expect(mcpRead).resolves.toEqual({ kind: 'mcp', lines: ['Configured MCP servers: 2.', 'Enabled: 1; disabled: 1.', 'Observed runtime status: starting: 0, ready: 1, failed: 0, cancelled: 0.', 'Server names, commands, endpoints, errors, and authentication are redacted.'] });

    const pluginsRead = f.connection.readNative?.('plugins');
    await settle();
    expect(f.request('plugin/installed').params).toEqual({ cwds: ['/repo'], installSuggestionPluginNames: [] });
    f.incoming({ id: f.request('plugin/installed').id, error: { code: -32601, message: 'method unavailable in fixture' } });
    await settle();
    expect(f.request('plugin/list').params).toEqual({ cwds: ['/repo'], forceRefetch: false, marketplaceKinds: ['local'] });
    f.respond('plugin/list', { marketplaces: [{ name: 'private-marketplace', path: '/outside/marketplace.json', plugins: [{ id: 'plugin-a', name: 'Plugin A', installed: true, enabled: true, localVersion: '1.2.3', remotePluginId: 'private-id', interface: { websiteUrl: 'https://secret.example' } }, { id: 'plugin-b', name: 'Plugin B', installed: false, enabled: false, localVersion: null }] }], marketplaceLoadErrors: [{ marketplacePath: '/outside/broken', message: 'secret error' }] });
    await expect(pluginsRead).resolves.toEqual({ kind: 'plugins', lines: ['Local plugins: 2.', 'Plugin A — installed, enabled, version 1.2.3.', 'Plugin B — available, disabled.'] });

    const usageRead = f.connection.readNative?.('usage');
    await settle();
    expect(f.request('account/rateLimits/read').params).toBeUndefined();
    f.respond('account/rateLimits/read', { accountId: 'private-account', rateLimits: { planType: 'pro', primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1_900_000_000 }, secondary: null, credits: { balance: 'secret' } }, rateLimitResetCredits: { availableCount: 1, credits: [{ id: 'secret-credit' }] } });
    await expect(usageRead).resolves.toEqual({ kind: 'usage', lines: ['Primary usage: 12% used; 300 minute window; resets at Unix 1900000000.', 'Secondary usage: unavailable.', 'Account identifiers, credits, authentication, and upsell metadata are redacted.'] });

    const hooksRead = f.connection.readNative?.('hooks');
    await settle();
    expect(f.request('hooks/list').params).toEqual({ cwds: ['/repo'] });
    f.respond('hooks/list', { data: [{ cwd: '/repo', warnings: ['private warning'], errors: [{ path: '/outside/hook', message: 'secret error' }], hooks: [{ eventName: 'sessionStart', source: 'plugin', trustStatus: 'trusted', enabled: true, command: 'print secret', sourcePath: '/outside/hook', pluginId: 'private-plugin' }, { eventName: 'stop', source: 'user', trustStatus: 'modified', enabled: false, key: 'secret' }] }] });
    await expect(hooksRead).resolves.toEqual({ kind: 'hooks', lines: ['Hooks: 2 total; 1 enabled; 1 disabled.', 'Events: sessionStart: 1, stop: 1.', 'Sources: plugin: 1, user: 1.', 'Trust: modified: 1, trusted: 1.', 'Load diagnostics: 1 warnings; 1 errors.'] });

    const appsRead = f.connection.readNative?.('apps');
    await settle();
    expect(f.request('app/installed').params).toEqual({ threadId: 'thread-a', forceRefresh: false });
    f.respond('app/installed', { apps: [{ id: 'app-a', runtimeName: 'Calendar', enabled: true, callable: true, privateMetadata: 'secret' }] });
    await expect(appsRead).resolves.toEqual({ kind: 'apps', lines: ['Installed apps: 1; enabled: 1; callable: 1.', 'Calendar: enabled yes; callable yes.'] });

    const importRead = f.connection.readNative?.('import');
    await settle();
    expect(f.request('externalAgentConfig/detect').params).toEqual({ cwds: ['/repo'], includeHome: false, maxSessions: 0 });
    f.respond('externalAgentConfig/detect', { items: [{ itemType: 'CONFIG', cwd: '/repo', description: 'Project configuration', details: null }], connectors: [{ name: 'private-connector', sessionCount: 2 }] });
    await expect(importRead).resolves.toEqual({ kind: 'import', lines: ['Project-scoped import candidates: 1.', 'Candidate types: CONFIG: 1.', 'Detected connector candidates: 1; names and session evidence are redacted.', 'Home-scoped and session-content imports are excluded.'] });

    const logoutRead = f.connection.readNative?.('logout');
    await settle();
    expect(f.request('account/read').params).toEqual({ refreshToken: false });
    f.respond('account/read', { account: { type: 'chatgpt', email: 'private-account@example.test', workspaceName: 'secret workspace' }, requiresOpenaiAuth: true, userId: 'private-user' });
    await expect(logoutRead).resolves.toEqual({ kind: 'logout', lines: ['Authentication type: ChatGPT.', 'OpenAI authentication required: yes.', 'Email, user, workspace, routing, credential and token metadata are redacted.', 'Logout remains unavailable until the runtime can prove every affected account session.'] });

    await expect(f.connection.readNative?.('feedback')).resolves.toEqual({ kind: 'feedback', lines: ['No diagnostic bundle has been created or submitted.', 'Stock feedback/save writes an archive and feedback/upload sends externally; neither effect runs without an exact reviewed destination and explicit send-or-save consent.'] });
    await expect(f.connection.readNative?.('daemon')).resolves.toEqual({ kind: 'daemon', lines: ['Selected native app-server: connected.', 'Runtime version: newer.', 'Stock daemon mutations affect a shared host runtime and expose no selected-holder reservation or affected-set receipt.'] });
    const rendered = JSON.stringify([await debugRead, await mcpRead, await pluginsRead, await usageRead, await hooksRead, await appsRead, await importRead, await logoutRead, await f.connection.readNative?.('feedback'), await f.connection.readNative?.('daemon'), await f.connection.readNative?.('warnings')]);
    expect(rendered).not.toMatch(/secret|outside|private-account|private-plugin|private-marketplace|internal/u);
  });

  it('refuses malformed native read payloads without exposing their fields', async () => {
    const f = fixture({ schema: { nativePluginsRead: true, nativeUsageRead: true, stockImportPreview: true, stockAccountRead: true } });
    await startFresh(f);
    f.respond('app/installed', { apps: [{ id: 'duplicate', enabled: true, callable: true }, { id: 'duplicate', enabled: true, callable: true }] });
    await settle();
    expect(f.connection.capabilities?.()).toMatchObject({ nativeAppsRead: false });
    await expect(f.connection.readNative?.('apps')).resolves.toBeUndefined();
    const pluginRead = f.connection.readNative?.('plugins');
    await settle();
    f.respond('plugin/installed', { marketplaces: [{ name: 'local', plugins: [{ id: 'plugin-a', name: '\u001b[31msecret', installed: true, enabled: true }] }] });
    await expect(pluginRead).resolves.toBeUndefined();
    const usageRead = f.connection.readNative?.('usage');
    await settle();
    f.respond('account/rateLimits/read', { rateLimits: { primary: { usedPercent: 101 }, secondary: null } });
    await expect(usageRead).resolves.toBeUndefined();
    const importRead = f.connection.readNative?.('import');
    await settle();
    f.respond('externalAgentConfig/detect', { items: [{ itemType: 'CONFIG', cwd: '/other-repo', description: 'secret home config' }], connectors: [] });
    await expect(importRead).resolves.toBeUndefined();
    const logoutRead = f.connection.readNative?.('logout');
    await settle();
    f.respond('account/read', { account: { type: 'future-private-auth', email: 'secret@example.test' }, requiresOpenaiAuth: true });
    await expect(logoutRead).resolves.toBeUndefined();
  });

  it('does not broaden plugin reads after a non-method error', async () => {
    const f = fixture({ schema: { nativePluginsRead: true } });
    await startFresh(f);
    const pluginRead = f.connection.readNative?.('plugins');
    await settle();
    f.incoming({ id: f.request('plugin/installed').id, error: { code: -32000, message: 'profile denied' } });
    await expect(pluginRead).resolves.toBeUndefined();
    expect(f.sent.some(message => message.method === 'plugin/list')).toBe(false);
  });

  // every page retains the exact selected parent and existing scope restrictions
  it('lists only exact direct subagents after complete parent, account and cwd scoped pagination', async () => {
    const f = fixture({ schema: { nativeChildrenRead: true } });
    await startFresh(f);
    const read = f.connection.readNative?.('subagents');
    await settle();
    expect(f.request('thread/list').params).toEqual({ archived: false, currentAccountOnly: true, cwd: '/repo', parentThreadId: 'thread-a', limit: 100, sourceKinds: ['subAgentThreadSpawn'], useStateDbOnly: true, sortKey: 'created_at', sortDirection: 'asc' });
    f.respond('thread/list', {
      data: [{ id: 'child-b', cwd: '/repo', createdAt: 2, parentThreadId: 'thread-a', agentRole: null, agentNickname: 'Birch', status: { type: 'idle' }, source: { subAgent: { thread_spawn: { parent_thread_id: 'thread-a', depth: 1, agent_role: null, agent_nickname: 'Birch', agent_path: '/outside/child' } } }, preview: 'private child prompt' }],
      nextCursor: 'next-page'
    });
    await settle();
    expect(f.request('thread/list').params).toEqual({ archived: false, currentAccountOnly: true, cwd: '/repo', parentThreadId: 'thread-a', limit: 100, sourceKinds: ['subAgentThreadSpawn'], useStateDbOnly: true, sortKey: 'created_at', sortDirection: 'asc', cursor: 'next-page' });
    f.respond('thread/list', {
      data: [
        { id: 'unrelated-child', cwd: '/repo', createdAt: 0, parentThreadId: 'another-parent', status: { type: 'active', activeFlags: [] }, source: { subAgent: { thread_spawn: { parent_thread_id: 'another-parent', depth: 1 } } } },
        { id: 'child-a', cwd: '/repo', createdAt: 1, parentThreadId: 'thread-a', agentRole: 'explore', agentNickname: 'Atlas', status: { type: 'active', activeFlags: ['waitingOnUserInput'] }, source: { subAgent: { thread_spawn: { parent_thread_id: 'thread-a', depth: 1, agent_role: 'explore', agent_nickname: 'Atlas' } } }, path: '/outside/private-thread.jsonl' }
      ],
      nextCursor: null
    });
    await settle();
    expect(f.request('thread/list').params).toEqual({ archived: true, currentAccountOnly: true, cwd: '/repo', parentThreadId: 'thread-a', limit: 100, sourceKinds: ['subAgentThreadSpawn'], useStateDbOnly: true, sortKey: 'created_at', sortDirection: 'asc' });
    f.respond('thread/list', { data: [], nextCursor: null });

    await expect(read).resolves.toEqual({ kind: 'subagents', lines: ['Direct subagents: 2.', '1. Atlas — role explore; status active.', '2. Birch — role default; status idle.'] });
    const rendered = JSON.stringify(await read);
    expect(rendered).not.toMatch(/child-a|child-b|outside|private|another-parent|thread-a/u);
    expect(f.sent.some(message => message.method === 'thread/read' || message.method === 'thread/resume' || message.method === 'thread/fork')).toBe(false);
  });

  // the ordinary stock catalog omits unarchived children without a preview
  it('discovers empty-preview children through the parent catalog and keeps archived pagination scoped', async () => {
    const f = fixture({ schema: { nativeChildrenRead: true } });
    await startFresh(f);
    const current = childThread('child-current', 'thread-a', { preview: '' });
    const archived = childThread('child-archived', 'thread-a', { preview: '', createdAt: 2 });
    const list = f.connection.listNativeChildren?.();
    await settle();
    const currentParams = f.request('thread/list').params as { parentThreadId?: string };
    f.respond('thread/list', { data: currentParams.parentThreadId === 'thread-a' ? [current] : [], nextCursor: null });
    await settle();
    f.respond('thread/list', { data: [], nextCursor: 'archived-page' });
    await settle();
    expect(f.request('thread/list').params).toEqual({ archived: true, currentAccountOnly: true, cwd: '/repo', parentThreadId: 'thread-a', limit: 100, sourceKinds: ['subAgentThreadSpawn'], useStateDbOnly: true, sortKey: 'created_at', sortDirection: 'asc', cursor: 'archived-page' });
    f.respond('thread/list', { data: [archived], nextCursor: null });
    await expect(list).resolves.toEqual([
      { id: 'child-current', createdAt: 1, status: 'idle', role: 'explore', nickname: 'Atlas' },
      { id: 'child-archived', createdAt: 2, status: 'idle', role: 'explore', nickname: 'Atlas' }
    ]);
  });

  // an unsupported parent-scoped read must not fall back to the global catalog
  it('refuses a failed direct-parent catalog request without broadening its scope', async () => {
    const f = fixture({ schema: { nativeChildrenRead: true } });
    await startFresh(f);
    const list = f.connection.listNativeChildren?.();
    await settle();
    const request = f.request('thread/list');
    expect(request.params).toMatchObject({ parentThreadId: 'thread-a', currentAccountOnly: true, cwd: '/repo' });
    f.incoming({ id: request.id, error: { code: -32602, message: 'parent scope unavailable' } });
    await expect(list).resolves.toBeUndefined();
    expect(f.sent.filter(message => message.method === 'thread/list')).toEqual([request]);
  });

  it('refuses subagent ownership disagreement and incomplete cursor pagination', async () => {
    const mismatched = fixture({ schema: { nativeChildrenRead: true } });
    await startFresh(mismatched);
    const mismatchedRead = mismatched.connection.readNative?.('subagents');
    await settle();
    mismatched.respond('thread/list', { data: [{ id: 'child-a', cwd: '/repo', createdAt: 1, parentThreadId: 'thread-a', status: { type: 'idle' }, source: { subAgent: { thread_spawn: { parent_thread_id: 'another-parent', depth: 1 } } } }], nextCursor: null });
    await expect(mismatchedRead).resolves.toBeUndefined();

    const cyclic = fixture({ schema: { nativeChildrenRead: true } });
    await startFresh(cyclic);
    const cyclicRead = cyclic.connection.readNative?.('subagents');
    await settle();
    cyclic.respond('thread/list', { data: [], nextCursor: 'same-page' });
    await settle();
    cyclic.respond('thread/list', { data: [], nextCursor: 'same-page' });
    await expect(cyclicRead).resolves.toBeUndefined();
  });

  it('lists private exact child candidates and inspects only a freshly proved direct member', async () => {
    const f = fixture({ schema: { nativeChildrenRead: true } });
    await startFresh(f);
    const direct = childThread('child-a');
    const sibling = childThread('sibling-a', 'another-parent');

    const list = f.connection.listNativeChildren?.();
    await settle();
    await respondChildInventory(f, [sibling, direct]);
    await expect(list).resolves.toEqual([{ id: 'child-a', createdAt: 1, status: 'idle', role: 'explore', nickname: 'Atlas' }]);

    const sentBeforeInspect = f.sent.length;
    const inspected = f.connection.inspectNativeChild?.('child-a');
    await settle();
    await respondChildInventory(f, [sibling, direct]);
    expect(f.request('thread/read').params).toEqual({ threadId: 'child-a', includeTurns: true });
    f.respond('thread/read', {
      thread: {
        ...direct,
        name: 'Private child name',
        model: 'gpt-test',
        reasoningEffort: 'high',
        turns: [{ id: 'child-turn', status: 'completed', items: [{ id: 'child-user', type: 'userMessage', content: [{ type: 'text', text: 'inspect me' }] }, { id: 'child-answer', type: 'agentMessage', text: 'read only', phase: 'final_answer' }] }]
      }
    });
    await expect(inspected).resolves.toEqual({
      child: { id: 'child-a', createdAt: 1, status: 'idle', role: 'explore', nickname: 'Atlas' },
      items: [
        { id: 'child-user', kind: 'message', role: 'user', text: 'inspect me' },
        { id: 'child-answer', kind: 'message', role: 'assistant', text: 'read only' },
        { id: 'child-turn:settled', kind: 'settled', outcome: 'done' }
      ],
      activePrompt: false,
      complete: true
    });
    const inspectMethods = f.sent.slice(sentBeforeInspect).map(message => message.method).filter((method): method is string => method !== undefined);
    expect(inspectMethods).toEqual(['thread/list', 'thread/list', 'thread/read']);
  });

  it('refuses foreign, wrong, stale, and mismatched child identities without selecting them', async () => {
    const f = fixture({ schema: { nativeChildrenRead: true } });
    await startFresh(f);
    const direct = childThread('child-a');
    const foreign = childThread('foreign-a', 'another-parent');

    const wrong = f.connection.inspectNativeChild?.('missing-child');
    await settle();
    await respondChildInventory(f, [foreign, direct]);
    await expect(wrong).resolves.toBeUndefined();
    expect(f.sent.some(message => message.method === 'thread/read')).toBe(false);

    const mismatched = f.connection.inspectNativeChild?.('child-a');
    await settle();
    await respondChildInventory(f, [direct]);
    f.respond('thread/read', { thread: { ...direct, id: 'different-child', turns: [] } });
    await expect(mismatched).resolves.toBeUndefined();

    const stale = f.connection.inspectNativeChild?.('child-a');
    await settle();
    f.respond('thread/list', { data: [direct], nextCursor: null });
    await settle();
    const switching = f.connection.switchConversation?.('thread-b');
    await settle();
    f.respond('thread/list', { data: [], nextCursor: null });
    f.respond('thread/resume', threadResult('thread-b'));
    await expect(stale).resolves.toBeUndefined();
    await expect(switching).resolves.toBe(true);
    const childReads = f.sent.filter(message => message.method === 'thread/read' && typeof message.params === 'object' && message.params !== null && 'threadId' in message.params && message.params.threadId === 'child-a');
    expect(childReads).toHaveLength(1);
    expect(f.sent.some(message => message.method === 'turn/start' || message.method === 'turn/steer' || message.method === 'thread/fork')).toBe(false);
  });

  it('exports fresh complete selected history beyond the loaded snapshot and fails closed at bounds', async () => {
    const f = fixture();
    await startFresh(f, threadResult('thread-a', { type: 'idle' }, [{ id: 'loaded-turn', status: 'completed', items: [] }]));
    const exported = f.connection.exportNativeHistory?.();
    await settle();
    expect(f.request('thread/read').params).toEqual({ threadId: 'thread-a', includeTurns: false });
    await respondHistoryExport(f, [
      { id: 'loaded-turn', status: 'completed', items: [] },
      { id: 'older-unloaded-turn', status: 'completed', items: [{ id: 'older-user', type: 'userMessage', content: [{ type: 'text', text: 'older prompt' }] }] },
      { id: 'newest-unloaded-turn', status: 'completed', items: [{ id: 'latest-answer', type: 'agentMessage', text: 'latest answer', phase: 'final_answer' }] }
    ]);
    const result = await exported;
    expect(result).toMatchObject({ conversationId: 'thread-a', activePrompt: false, complete: true });
    expect(result?.items).toContainEqual({ id: 'older-user', kind: 'message', role: 'user', text: 'older prompt' });
    expect(result?.items).toContainEqual({ id: 'latest-answer', kind: 'message', role: 'assistant', text: 'latest answer' });

    const oversized = f.connection.exportNativeHistory?.();
    await settle();
    f.respond('thread/read', { thread: { id: 'thread-a', cwd: '/repo', status: { type: 'idle' }, turns: [] } });
    await settle();
    f.respond('thread/turns/list', { data: Array.from({ length: 65 }, (_, index) => ({ id: `turn-${index}`, status: 'completed', itemsView: 'full', items: [] })), nextCursor: null });
    await expect(oversized).resolves.toBeUndefined();

    const wrongWorkspace = f.connection.exportNativeHistory?.();
    await settle();
    f.respond('thread/read', { thread: { id: 'thread-a', cwd: '/other-repo', status: { type: 'idle' }, turns: [] } });
    await expect(wrongWorkspace).resolves.toBeUndefined();

    const truncatedItem = f.connection.exportNativeHistory?.();
    await settle();
    await respondHistoryExport(f, [{ id: 'turn-large', status: 'completed', items: [{ id: 'answer-large', type: 'agentMessage', text: 'x'.repeat(64 * 1024 + 1) }] }]);
    await expect(truncatedItem).resolves.toBeUndefined();
  });

  it('rejects malformed authored messages while omitting valid non-text placeholders explicitly', async () => {
    const f = fixture();
    await startFresh(f);
    const malformed = [
      [{ id: 'turn-agent-missing', status: 'completed', items: [{ id: 'agent-missing', type: 'agentMessage' }] }],
      [{ id: 'turn-agent-wrong', status: 'completed', items: [{ id: 'agent-wrong', type: 'agentMessage', text: 7 }] }],
      [{ id: 'turn-user-content', status: 'completed', items: [{ id: 'user-content', type: 'userMessage', content: 'not-an-array' }] }],
      [{ id: 'turn-user-text', status: 'completed', items: [{ id: 'user-text', type: 'userMessage', content: [{ type: 'text', text: 7 }] }] }],
      [{ id: 'turn-user-unknown', status: 'completed', items: [{ id: 'user-unknown', type: 'userMessage', content: [{ type: 'futureAttachment', value: 'private' }] }] }]
    ];
    // each malformed recognized authored item must invalidate the complete export
    for (const turns of malformed) {
      const exported = f.connection.exportNativeHistory?.();
      await settle();
      await respondHistoryExport(f, turns);
      await expect(exported).resolves.toBeUndefined();
    }

    const attachmentOnly = f.connection.exportNativeHistory?.();
    await settle();
    await respondHistoryExport(f, [{ id: 'turn-image', status: 'completed', items: [{ id: 'user-image', type: 'userMessage', content: [{ type: 'image', imageUrl: 'data:image/png;base64,private' }] }] }]);
    const result = await attachmentOnly;
    expect(result).toMatchObject({ conversationId: 'thread-a', complete: true });
    expect(result?.items.some(item => item.kind === 'message')).toBe(false);
  });

  it('paginates stock history and refuses repeated cursors or changed newest turns', async () => {
    const f = fixture();
    await startFresh(f);
    const exported = f.connection.exportNativeHistory?.();
    await settle();
    f.respond('thread/read', { thread: { id: 'thread-a', cwd: '/repo', status: { type: 'idle' }, turns: [] } });
    await settle();
    f.respond('thread/turns/list', { data: [{ id: 'turn-a', status: 'completed', itemsView: 'full', items: [] }], nextCursor: 'turns-next', backwardsCursor: 'turns-back-a' });
    await settle();
    expect(f.request('thread/turns/list').params).toEqual({ threadId: 'thread-a', limit: 64, sortDirection: 'asc', itemsView: 'full', cursor: 'turns-next' });
    f.respond('thread/turns/list', { data: [{ id: 'turn-b', status: 'completed', itemsView: 'full', items: [] }], nextCursor: null, backwardsCursor: 'turns-back-b' });
    await settle();
    f.respond('thread/turns/list', { data: [{ id: 'turn-b', status: 'completed', itemsView: 'full', items: [] }], nextCursor: 'older', backwardsCursor: 'latest' });
    await settle();
    f.respond('thread/read', { thread: { id: 'thread-a', cwd: '/repo', status: { type: 'idle' }, turns: [] } });
    await expect(exported).resolves.toMatchObject({ conversationId: 'thread-a', complete: true });

    const repeated = f.connection.exportNativeHistory?.();
    await settle();
    f.respond('thread/read', { thread: { id: 'thread-a', cwd: '/repo', status: { type: 'idle' }, turns: [] } });
    await settle();
    f.respond('thread/turns/list', { data: [{ id: 'turn-a', status: 'completed', itemsView: 'full', items: [] }], nextCursor: 'repeat' });
    await settle();
    f.respond('thread/turns/list', { data: [{ id: 'turn-b', status: 'completed', itemsView: 'full', items: [] }], nextCursor: 'repeat' });
    await expect(repeated).resolves.toBeUndefined();
  });

  it('falls back only for method absence or an exact empty no-rollout thread', async () => {
    const f = fixture();
    await startFresh(f);
    const unsupported = f.connection.exportNativeHistory?.();
    await settle();
    f.respond('thread/read', { thread: { id: 'thread-a', cwd: '/repo', status: { type: 'idle' }, turns: [] } });
    await settle();
    const unsupportedRequest = f.request('thread/turns/list');
    f.incoming({ id: unsupportedRequest.id, error: { code: -32601, message: 'private unsupported detail' } });
    await settle();
    f.respond('thread/read', { thread: { id: 'thread-a', cwd: '/repo', status: { type: 'idle' }, turns: [{ id: 'turn-a', status: 'completed', items: [] }] } });
    await settle();
    f.respond('thread/read', { thread: { id: 'thread-a', cwd: '/repo', status: { type: 'idle' }, turns: [] } });
    await expect(unsupported).resolves.toMatchObject({ conversationId: 'thread-a', complete: true });

    const empty = f.connection.exportNativeHistory?.();
    await settle();
    f.respond('thread/read', { thread: { id: 'thread-a', cwd: '/repo', status: { type: 'idle' }, turns: [] } });
    await settle();
    const emptyRequest = f.request('thread/turns/list');
    f.incoming({ id: emptyRequest.id, error: { code: -32600, message: 'private no rollout detail' } });
    await settle();
    f.respond('thread/read', { thread: { id: 'thread-a', cwd: '/repo', status: { type: 'idle' }, turns: [] } });
    await settle();
    f.respond('thread/read', { thread: { id: 'thread-a', cwd: '/repo', status: { type: 'idle' }, turns: [] } });
    await expect(empty).resolves.toMatchObject({ conversationId: 'thread-a', items: [], complete: true });

    const ambiguous = f.connection.exportNativeHistory?.();
    await settle();
    f.respond('thread/read', { thread: { id: 'thread-a', cwd: '/repo', status: { type: 'idle' }, turns: [] } });
    await settle();
    const ambiguousRequest = f.request('thread/turns/list');
    f.incoming({ id: ambiguousRequest.id, error: { code: -32600, message: 'private invalid request detail' } });
    await settle();
    f.respond('thread/read', { thread: { id: 'thread-a', cwd: '/repo', status: { type: 'idle' }, turns: [{ id: 'turn-a', status: 'completed', items: [] }] } });
    await expect(ambiguous).resolves.toBeUndefined();
  });

  it('lists only safe stable feature fields for the selected native thread', async () => {
    const f = fixture({ schema: { nativeFeatureRead: true } });
    await startFresh(f);
    const read = f.connection.readNative?.('experimental');
    await settle();
    expect(f.request('experimentalFeature/list').params).toEqual({ threadId: 'thread-a', limit: 100 });
    f.respond('experimentalFeature/list', { data: [{ name: 'zeta_feature', stage: 'beta', enabled: true, defaultEnabled: false, announcement: 'private announcement' }], nextCursor: 'features-next' });
    await settle();
    expect(f.request('experimentalFeature/list').params).toEqual({ threadId: 'thread-a', limit: 100, cursor: 'features-next' });
    f.respond('experimentalFeature/list', { data: [{ name: 'alpha_feature', stage: 'stable', enabled: false, defaultEnabled: true, description: 'private description' }], nextCursor: null });

    await expect(read).resolves.toEqual({ kind: 'experimental', lines: ['Native features: 2.', 'alpha_feature — stable; disabled; default enabled.', 'zeta_feature — beta; enabled; default disabled.'] });
    expect(JSON.stringify(await read)).not.toMatch(/announcement|description|private/u);
  });

  it('retains an allowed pending model when the next turn is refused', async () => {
    const f = fixture({ schema: { turnStartModel: true } });
    await startFresh(f);
    await expect(f.connection.setModel({ model: 'gpt-allowed', effort: 'high' })).resolves.toBe(true);
    const delivered = f.connection.deliver('retry me');
    await settle();
    const first = f.request('turn/start');
    f.incoming({ id: first.id, error: { code: -32000, message: 'temporarily refused' } });
    await expect(delivered).resolves.toBe('refused');

    expect(f.events.filter(event => event.type === 'model-pending').at(-1)).toEqual({ type: 'model-pending', pending: { model: 'gpt-allowed', effort: 'high' } });
    const retried = f.connection.deliver('retry me');
    await settle();
    expect(f.request('turn/start').params).toMatchObject({ model: 'gpt-allowed', effort: 'high' });
    f.respond('turn/start', { turn: { id: 'turn-retry', status: 'inProgress', items: [] } });
    await expect(retried).resolves.toBe('started');
  });

  it('keeps reattached holders live when optional capability refresh is unavailable', async () => {
    const verifyReattachedCapabilities = vi.fn(async () => { throw new Error('optional unavailable'); });
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 0 }, nativeCodex: { kind: 'codex', resume: 'thread-a', runtimeVersion: '0.174.0' } };
    const f = fixture({ verifyReattachedCapabilities }, context);
    await settle();
    f.respond('thread/resume', threadResult('thread-a'));
    await settle();

    expect(verifyReattachedCapabilities).toHaveBeenCalledWith('0.174.0', expect.any(Function));
    expect(f.events).toContainEqual({ type: 'capabilities', capabilities: expect.objectContaining({ modelList: false, threadSetName: false, threadGoalGet: false }) });
    expect(f.events).not.toContainEqual({ type: 'exited' });
  });

  it('adopts only the optional capabilities re-proved on the exact reattached holder', async () => {
    const verifyReattachedCapabilities = vi.fn(async () => ({ modelList: true, threadSetName: true, threadGoalGet: true }));
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 0 }, nativeCodex: { kind: 'codex', resume: 'thread-a', runtimeVersion: '0.174.0' } };
    const f = fixture({ schema: { threadCompactStart: true }, verifyReattachedCapabilities }, context);
    await settle();
    f.respond('thread/resume', threadResult('thread-a'));
    await settle();

    expect(f.connection.capabilities?.()).toMatchObject({ modelList: true, threadSetName: true, threadGoalGet: true, threadCompactStart: false });
    expect(f.sent.some(message => message.method === 'initialize')).toBe(false);
  });

  // a private cancellation callback is not ordinary readiness or a generic execution endpoint
  it.each(['success', 'native-refusal', 'postproof-refusal'] as const)('fences retained workflow qualification until independent success (%s)', async outcome => {
    let releaseBefore!: () => void;
    let releaseAfter!: () => void;
    const before = new Promise<void>(resolve => { releaseBefore = resolve; });
    const after = new Promise<void>(resolve => { releaseAfter = resolve; });
    let nativeResult: unknown;
    const qualify: NonNullable<CodexAgentClientOptions['qualifyStockOmxWorkflowCancel']> = {
      executable: '/stock/omx', verifyOwner: async () => true,
      // simulate the actual fixture checkpoint and independent post-command mode proof
      qualify: async driver => {
        await before;
        nativeResult = await driver.cancel('turn-interrupted', async () => true);
        await after;
        if (outcome === 'postproof-refusal') throw new Error('fixture postproof rejected');
      },
    };
    const turns = [{ id: 'turn-interrupted', status: 'interrupted', items: [] }];
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 0 }, nativeCodex: { kind: 'omx', resume: 'thread-a', runtimeVersion: '0.174.0' } };
    const f = fixture({ qualifyStockOmxWorkflowCancel: qualify, stockOmxActivation: {
      prepare: async () => { throw new Error('must not initialize'); }, prove: async () => false, reattach: async () => true,
    } }, context);
    await settle();
    f.respond('thread/resume', threadResult('thread-a', { type: 'idle' }, turns));
    await settle();
    await expect(f.connection.deliver('not before checkpoint')).resolves.toBe('refused');
    expect(f.sent.some(message => message.method === 'command/exec')).toBe(false);
    releaseBefore();
    await settle();
    f.respond('account/read', { account: { type: 'chatgpt' }, requiresOpenaiAuth: true });
    await settle();
    f.respond('config/read', { config: { sandbox_mode: 'danger-full-access' } });
    await settle();
    const snapshot = { thread: { id: 'thread-a', cwd: '/repo', status: { type: 'idle' }, turns } };
    f.respond('thread/read', snapshot);
    await settle();
    expect(f.request('command/exec').params).toEqual({ command: ['/stock/omx', 'cancel'], cwd: '/repo', outputBytesCap: 4096, timeoutMs: 10000, sandboxPolicy: { type: 'dangerFullAccess' } });
    f.respond('command/exec', { exitCode: outcome === 'native-refusal' ? 1 : 0, stdout: 'Cancelled: deep-interview\n', stderr: '' });
    await settle();
    f.respond('thread/read', snapshot);
    await settle();
    expect(nativeResult).toMatchObject({ status: outcome === 'native-refusal' ? 'failed' : 'passed' });
    await expect(f.connection.deliver('not before independent postproof')).resolves.toBe('refused');
    expect(f.sent.filter(message => message.method === 'turn/start')).toHaveLength(0);
    expect(f.sent.filter(message => message.method === 'command/exec')).toHaveLength(1);
    expect(f.sent.some(message => message.method === 'initialize' || message.method?.startsWith('account/login'))).toBe(false);
    releaseAfter();
    await settle();
    // only an exact passed native and private state proof can restore ordinary admission
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(outcome === 'success');
    if (outcome !== 'success') await expect(f.connection.deliver('never after refusal')).resolves.toBe('refused');
    expect(f.sent.filter(message => message.method === 'turn/start')).toHaveLength(0);
    f.connection.close();
  });

  it('reconciles pending answer authority before optional reattach probes', async () => {
    const onNativeResume = vi.fn(async () => 'unanswered' as const);
    const verifyReattachedCapabilities = vi.fn(async (_version: string | undefined, request: (method: string, params?: unknown) => Promise<unknown>) => {
      await request('skills/list', { cwds: ['/repo'], forceReload: false });
      return { skillsList: true };
    });
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 1 }, nativeCodex: { kind: 'omx', resume: 'thread-a', runtimeVersion: '0.174.0' } };
    const f = fixture({ onNativeResume, verifyReattachedCapabilities }, context, [{ id: 72, method: 'item/tool/requestUserInput', params: nativeParams }]);

    expect(f.sent.map(message => message.method)).toEqual(['thread/resume']);
    f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: ['waitingOnUserInput'] }, [{ id: 'turn-a', status: 'inProgress', items: [] }]));
    await settle();
    expect(onNativeResume).toHaveBeenCalledWith('thread-a', expect.objectContaining({ requestId: 72, turnId: 'turn-a' }), []);
    expect(f.events.filter(event => event.type === 'question')).toHaveLength(1);
    expect(f.request('skills/list').params).toEqual({ cwds: ['/repo'], forceReload: false });

    f.incoming({ id: f.request('skills/list').id, error: { code: -32601, message: 'unsupported' } });
    await settle();
    expect(f.events).not.toContainEqual({ type: 'exited' });
    expect(f.events).toContainEqual({ type: 'capabilities', capabilities: expect.objectContaining({ skillsList: false }) });
    // reconnect-only readiness is tied to the exact reconciled thread
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
    await expect(f.connection.reconcileNative?.('wrong-thread')).resolves.toBe(false);
    f.connection.close();
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(false);
  });

  // a rejected thread snapshot never authorizes a reconnect
  it('refuses reconnect readiness when native resume selects a different thread', async () => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 0 }, nativeCodex: { kind: 'codex', resume: 'thread-a' } };
    const f = fixture({}, context);
    f.respond('thread/resume', threadResult('thread-b'));
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(false);
    expect(f.events).toContainEqual({ type: 'exited' });
  });

  // missing native responses must not leave automatic reattach busy indefinitely
  it.each(['thread resume', 'optional verification', 'answer journal'])('detaches on stalled reattach %s without publishing late events', async phase => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const context: ClientContext = { cwd: '/repo', attached: { dropped: 0 }, nativeCodex: { kind: 'codex', resume: 'thread-a' } };
      const reattachTimeoutMs = 100;
      let finish!: () => void;
      const paused = new Promise<void>(resolve => { finish = resolve; });
      // retain control of the pending verification beyond the transport deadline
      const verifyReattachedCapabilities = vi.fn(async () => { await paused; return { modelList: true }; });
      // model a journal read that outlives the transport deadline
      const onNativeResume = vi.fn(async () => { await paused; return 'none' as const; });
      const f = fixture({
        reattachTimeoutMs,
        ...(phase === 'optional verification' ? { verifyReattachedCapabilities } : {}),
        ...(phase === 'answer journal' ? { onNativeResume } : {})
      }, context);
      const ready = f.connection.reconcileNative?.('thread-a');
      // reach the intended phase before advancing the deadline
      if (phase !== 'thread resume') f.respond('thread/resume', threadResult());
      await settle();
      expect(verifyReattachedCapabilities).toHaveBeenCalledTimes(phase === 'optional verification' ? 1 : 0);
      expect(onNativeResume).toHaveBeenCalledTimes(phase === 'answer journal' ? 1 : 0);

      await vi.advanceTimersByTimeAsync(reattachTimeoutMs);
      expect(f.events.filter(event => event.type === 'exited')).toEqual([{ type: 'exited' }]);
      expect(f.closed()).toBe(1);
      await expect(ready).resolves.toBe(false);
      const before = [...f.events];
      const sent = [...f.sent];
      finish();
      f.respond('thread/resume', threadResult());
      await settle();
      expect(f.events).toEqual(before);
      expect(f.sent).toEqual(sent);
    } finally {
      vi.useRealTimers();
    }
  });

  // the transport deadline never expires a restored operator question
  it('retains a reconciled question past the reattach deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const context: ClientContext = { cwd: '/repo', attached: { dropped: 0 }, nativeCodex: { kind: 'codex', resume: 'thread-a' } };
      const f = fixture({ reattachTimeoutMs: 100 }, context, [{ id: 97, method: 'item/tool/requestUserInput', params: nativeParams }]);
      f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: ['waitingOnUserInput'] }, [{ id: 'turn-a', status: 'inProgress', items: [] }]));
      await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(f.events.filter(event => event.type === 'question')).toHaveLength(1);
      expect(f.events.some(event => event.type === 'question-closed' || event.type === 'exited')).toBe(false);
      expect(f.sent.every(message => message.method !== undefined)).toBe(true);
      expect(f.closed()).toBe(0);
      f.connection.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('invalidates an exact terminal reattach boundary when no lifecycle timestamp was replayed', async () => {
    const turns = [{ id: 'turn-terminal', status: 'completed', items: [] }];
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 2 }, nativeCodex: { kind: 'codex', resume: 'thread-a' } };
    const f = fixture({}, context);
    f.respond('thread/resume', threadResult('thread-a', { type: 'idle' }, turns));
    await settle();

    expect(f.events).toContainEqual({ type: 'native-lifecycle-unavailable', conversationId: 'thread-a', turnId: 'turn-terminal', reason: 'reattach-terminal-without-timestamp' });
  });

  it('keeps replayed terminal lifecycle authoritative during reattach hydration', async () => {
    const turns = [{ id: 'turn-terminal', status: 'completed', items: [] }];
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 0 }, nativeCodex: { kind: 'codex', resume: 'thread-a' } };
    const f = fixture({}, context);
    f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: turns[0] } });
    f.respond('thread/resume', threadResult('thread-a', { type: 'idle' }, turns));
    await settle();

    expect(f.events).toContainEqual({ type: 'native-lifecycle', lifecycle: { type: 'settled', conversationId: 'thread-a', turnId: 'turn-terminal', outcome: 'done', at: expect.any(Number) } });
    expect(f.events.some(event => event.type === 'native-lifecycle-unavailable')).toBe(false);
  });

  it('buffers a newly delivered reattach turn until its managed start is correlated', async () => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 0 }, nativeCodex: { kind: 'codex', resume: 'thread-a' } };
    const f = fixture({}, context);
    f.respond('thread/resume', threadResult('thread-a'));
    await settle();
    const delivered = f.connection.deliver('managed after reattach', { clientUserMessageId: 'reattach-managed-a' });
    await settle();
    f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn: { id: 'turn-new', status: 'inProgress', items: [] } } });
    f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'turn-new', status: 'completed', items: [] } } });
    expect(f.events.filter(event => event.type === 'native-lifecycle' && event.lifecycle.turnId === 'turn-new')).toEqual([]);

    f.respond('turn/start', { turn: { id: 'turn-new', status: 'inProgress', items: [] } });
    await expect(delivered).resolves.toBe('started');
    expect(f.events.filter(event => event.type === 'native-lifecycle' && event.lifecycle.turnId === 'turn-new').map(event => event.type === 'native-lifecycle' ? event.lifecycle.type : '')).toEqual(['started', 'settled']);
  });

  it('uses authoritative goal accounting and typed contextual skill input', async () => {
    const f = fixture({ schema: { skillsList: true, skillsTypedInput: true, threadGoalGet: true, threadGoalSet: true, threadGoalClear: true } });
    await startFresh(f);
    const goal = { threadId: 'thread-a', objective: 'Finish parity', status: 'active', tokenBudget: 1000, tokensUsed: 25, timeUsedSeconds: 4, createdAt: 10, updatedAt: 20 };

    const read = f.connection.goal?.();
    await settle();
    f.respond('thread/goal/get', { goal });
    await expect(read).resolves.toEqual(goal);
    const updated = f.connection.setGoal?.({ status: 'paused' });
    await settle();
    expect(f.request('thread/goal/set').params).toMatchObject({ threadId: 'thread-a', status: 'paused', origin: 'user' });
    f.respond('thread/goal/set', { goal: { ...goal, status: 'paused', updatedAt: 21 } });
    await expect(updated).resolves.toMatchObject({ status: 'paused', updatedAt: 21 });
    const cleared = f.connection.clearGoal?.();
    await settle();
    expect(f.request('thread/goal/clear').params).toEqual({ threadId: 'thread-a', origin: 'user' });
    f.respond('thread/goal/clear', { cleared: true });
    await expect(cleared).resolves.toBe(true);
    f.incoming({ method: 'thread/goal/cleared', params: { threadId: 'thread-a' } });
    expect(f.events).toContainEqual({ type: 'goal' });

    const invoked = f.connection.invokeSkill?.('repo-skill', 'use this');
    await settle();
    f.respond('skills/list', { data: [{ cwd: '/repo', errors: [], skills: [{ name: 'repo-skill', description: 'Repo skill', enabled: true, path: '/repo/.codex/skills/repo-skill/SKILL.md', scope: 'repo' }] }] });
    await settle();
    expect(f.request('turn/start').params).toMatchObject({ input: [{ type: 'skill', name: 'repo-skill', path: '/repo/.codex/skills/repo-skill/SKILL.md' }, { type: 'text', text: 'use this' }] });
    f.respond('turn/start', { turn: { id: 'turn-skill', status: 'inProgress', items: [] } });
    await expect(invoked).resolves.toBe('started');
  });

  // duplicate backup names must not hide uniquely addressed plugin commands
  it.each([false, true])('retains unique OMX skills beside ambiguous backup names (reversed=%s)', async reversed => {
    const f = fixture({ schema: { skillsList: true, skillsTypedInput: true } });
    await startFresh(f);
    const unique = { name: 'oh-my-codex:ralplan', description: 'Plan with consensus', enabled: true, path: '/plugins/omx/skills/ralplan/SKILL.md' };
    const skills = [
      { name: 'commit', enabled: true, path: '/skills/commit/SKILL.md' },
      unique,
      { name: 'commit', enabled: true, path: '/skills/commit.backup/SKILL.md' },
      { name: 'commit', enabled: true, path: '/skills/commit.older/SKILL.md' },
      { name: unique.name, enabled: false, path: '/disabled/ralplan/SKILL.md' }
    ];
    const response = { data: [{ cwd: '/repo', errors: [], skills: reversed ? skills.toReversed() : skills }] };
    const listed = f.connection.commands?.();
    await settle();
    f.respond('skills/list', response);
    await expect(listed).resolves.toEqual([
      { name: '$commit', unavailable: 'Multiple enabled skills share this name.' },
      { name: '$oh-my-codex:ralplan', description: unique.description }
    ]);

    const ambiguous = f.connection.invokeSkill?.('commit', 'do not pick a backup');
    await settle();
    f.respond('skills/list', response);
    await expect(ambiguous).resolves.toBe('refused');
    expect(f.sent.some(message => message.method === 'turn/start')).toBe(false);

    const selected = f.connection.invokeSkill?.(unique.name, '$ralplan preserve hook routing');
    await settle();
    f.respond('skills/list', response);
    await settle();
    expect(f.request('turn/start').params).toMatchObject({ input: [
      { type: 'skill', name: unique.name, path: unique.path },
      { type: 'text', text: '$ralplan preserve hook routing' }
    ] });
    f.respond('turn/start', { turn: { id: 'turn-skill', status: 'inProgress', items: [] } });
    await expect(selected).resolves.toBe('started');
  });

  // a competitor appearing between autocomplete and invocation must invalidate a short alias
  it.each(['ralplan', 'other:ralplan', undefined])('rechecks the original OMX alias against fresh %s collisions', async rival => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 0 }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
    const f = fixture({ schema: { skillsList: true, skillsTypedInput: true } }, context);
    f.respond('thread/resume', threadResult());
    await settle();
    const plugin = { name: 'oh-my-codex:ralplan', enabled: true, path: '/plugins/omx/ralplan/SKILL.md' };
    const listed = f.connection.commands?.();
    await settle();
    f.respond('skills/list', { data: [{ cwd: '/repo', errors: [], skills: [plugin] }] });
    await expect(listed).resolves.toEqual([{ name: '$oh-my-codex:ralplan' }]);

    const skills = rival === undefined ? [plugin] : [plugin,
      { name: rival, enabled: true, path: '/skills/ralplan/SKILL.md' },
      { name: rival, enabled: true, path: '/skills/ralplan.backup/SKILL.md' }
    ];
    const response = { data: [{ cwd: '/repo', errors: [], skills }] };
    const invoked = f.connection.invokeSkill?.(plugin.name, '$ralplan preserve hook routing', undefined, 'ralplan');
    await settle();
    f.respond('skills/list', response);
    await settle();
    // fresh conflicts refuse the alias while exact qualified selection stays available
    if (rival !== undefined) {
      await expect(invoked).resolves.toBe('refused');
      expect(f.sent.some(message => message.method === 'turn/start')).toBe(false);
      const exact = f.connection.invokeSkill?.(plugin.name, `$${plugin.name}`);
      await settle();
      f.respond('skills/list', response);
      await settle();
      expect(f.request('turn/start').params).toMatchObject({ input: [{ type: 'skill', name: plugin.name, path: plugin.path }, { type: 'text', text: `$${plugin.name}` }] });
      f.respond('turn/start', { turn: { id: 'turn-exact', status: 'inProgress', items: [] } });
      await expect(exact).resolves.toBe('started');
    } else {
      expect(f.request('turn/start').params).toMatchObject({ input: [{ type: 'skill', name: plugin.name, path: plugin.path }, { type: 'text', text: '$ralplan preserve hook routing' }] });
      f.respond('turn/start', { turn: { id: 'turn-alias', status: 'inProgress', items: [] } });
      await expect(invoked).resolves.toBe('started');
    }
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

  // stock startup diagnostics expose only the fixed owning bootstrap stage
  it('classifies stock runtime verification failure without logging native error content', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const context = { cwd: '/repo', nativeCodex: { kind: 'omx', nonce: 'omx-nonce', runtimeVersion: 'newer' } } as ClientContext;
      const activation: StockOmxActivationHook[] = [];
      const f = fixture({ verifyNativeRuntime: async () => false,
        stockOmxActivation: { prepare: async () => activation, prove: async () => false, reattach: async () => false } }, context);
      f.respond('initialize', { serverInfo: { version: 'newer' } });
      await settle();

      expect(warning).toHaveBeenCalledWith('[native stock OMX launch] bootstrap_runtime_result_false');
      expect(f.events).toContainEqual({ type: 'exited' });
    } finally {
      warning.mockRestore();
    }
  });

  // owner activation diagnostics distinguish preparation from model-free turn execution
  it('classifies stock owner preparation failure without logging native error content', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const context = { cwd: '/repo', nativeCodex: { kind: 'omx', nonce: 'omx-nonce', runtimeVersion: 'newer' } } as ClientContext;
      const f = fixture({ stockOmxActivation: { prepare: async () => { throw new Error('private fixture detail'); }, prove: async () => false, reattach: async () => false } }, context);
      f.respond('initialize', { serverInfo: { version: 'newer' } });
      await settle();
      f.respond('experimentalFeature/list', { data: [{ name: 'default_mode_request_user_input', enabled: true }] });
      await settle();
      f.respond('hooks/list', { data: [{ cwd: '/repo', errors: [], hooks: [{ source: 'plugin', pluginId: 'oh-my-codex@local', enabled: true, trustStatus: 'trusted', eventName: 'sessionStart' }, { source: 'plugin', pluginId: 'oh-my-codex@local', enabled: true, trustStatus: 'trusted', eventName: 'userPromptSubmit' }] }] });
      f.respond('skills/list', { data: [{ cwd: '/repo', skills: [{ name: 'oh-my-codex:deep-interview', enabled: true }] }] });
      await settle();
      f.respond('thread/start', threadResult());
      await settle();

      expect(warning).toHaveBeenCalledWith('[native stock OMX launch] bootstrap_owner_prepare');
      expect(warning).not.toHaveBeenCalledWith(expect.stringContaining('private fixture detail'));
      expect(f.events).toContainEqual({ type: 'exited' });
    } finally {
      warning.mockRestore();
    }
  });

  // malformed global refreshes retain the same closed pre-owner boundary
  it('rejects a remote-control refresh with any unreviewed field', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const context = { cwd: '/repo', nativeCodex: { kind: 'omx', nonce: 'omx-nonce', runtimeVersion: 'newer' } } as ClientContext;
      const f = fixture({ stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach: async () => false } }, context);
      f.respond('initialize', { serverInfo: { version: 'newer' } });
      await settle();
      f.respond('experimentalFeature/list', { data: [{ name: 'default_mode_request_user_input', enabled: true }] });
      await settle();
      f.respond('hooks/list', { data: [{ cwd: '/repo', errors: [], hooks: [{ source: 'plugin', pluginId: 'oh-my-codex@local', enabled: true, trustStatus: 'trusted', eventName: 'sessionStart' }, { source: 'plugin', pluginId: 'oh-my-codex@local', enabled: true, trustStatus: 'trusted', eventName: 'userPromptSubmit' }] }] });
      f.respond('skills/list', { data: [{ cwd: '/repo', skills: [{ name: 'oh-my-codex:deep-interview', enabled: true }] }] });
      await settle();
      f.incoming({ method: 'remoteControl/status/changed', params: { status: 'disabled', serverName: 'stock-server', installationId: 'stock-installation', environmentId: null, threadId: 'thread-a' } });
      f.respond('thread/start', threadResult());
      await settle();

      expect(warning).toHaveBeenCalledWith('[native stock OMX notice] remoteControl/status/changed');
      expect(warning).toHaveBeenCalledWith('[native stock OMX launch] pre_owner_notice_other');
      expect(f.events).toContainEqual({ type: 'exited' });
    } finally {
      warning.mockRestore();
    }
  });

  // skill invalidation is passive only with its exact empty native payload
  it.each([
    { params: {}, permitted: true },
    { params: undefined, permitted: false },
    { params: null, permitted: false },
    { params: [], permitted: false },
    { params: 'changed', permitted: false },
    { params: { threadId: 'thread-a' }, permitted: false },
    { params: { turnId: 'bootstrap' }, permitted: false },
    { params: { requestId: 1 }, permitted: false },
    { params: { unexpected: true }, permitted: false }
  ])('fences stock pre-owner skill invalidation: $permitted ($params)', async ({ params, permitted }) => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // stop at preparation to prove invalidation grants no owner authority
    const prepare = vi.fn(async () => { throw new Error('fixture terminal preparation'); });
    try {
      const context: ClientContext = { cwd: '/repo', nativeCodex: { kind: 'omx', nonce: 'omx-nonce', runtimeVersion: 'newer' } };
      const f = fixture({ stockOmxActivation: { prepare, prove: async () => false, reattach: async () => false } }, context);
      f.respond('initialize', { serverInfo: { version: 'newer' } });
      await settle();
      f.respond('experimentalFeature/list', { data: [{ name: 'default_mode_request_user_input', enabled: true }] });
      await settle();
      f.respond('hooks/list', { data: [{ cwd: '/repo', errors: [], hooks: [{ source: 'plugin', pluginId: 'oh-my-codex@local', enabled: true, trustStatus: 'trusted', eventName: 'sessionStart' }, { source: 'plugin', pluginId: 'oh-my-codex@local', enabled: true, trustStatus: 'trusted', eventName: 'userPromptSubmit' }] }] });
      f.respond('skills/list', { data: [{ cwd: '/repo', skills: [{ name: 'oh-my-codex:deep-interview', enabled: true }] }] });
      await settle();
      f.incoming({ method: 'skills/changed', params });
      f.respond('thread/start', threadResult());
      await settle();

      expect(prepare).toHaveBeenCalledTimes(permitted ? 1 : 0);
      expect(f.events.some(event => event.type === 'report' || event.type === 'conversation')).toBe(false);
      expect(f.sent.some(message => message.method === 'turn/start')).toBe(false);
      expect(f.events).toContainEqual({ type: 'exited' });
      expect(warning).toHaveBeenCalledWith(`[native stock OMX launch] ${permitted ? 'bootstrap_owner_prepare' : 'pre_owner_notice_other'}`);
    } finally {
      warning.mockRestore();
    }
  });

  // only a fresh exact resume consumes the source-proved goal absence before owner activation
  it.each([
    { resume: 'thread-a', params: { threadId: 'thread-a' }, permitted: true },
    { resume: 'thread-a', params: { threadId: 'thread-b' }, permitted: false },
    { resume: 'thread-a', params: { threadId: 'thread-a', unexpected: true }, permitted: false },
    { resume: 'thread-a', params: { threadId: 'thread-a' }, permitted: false, early: true },
    { resume: undefined, params: { threadId: 'thread-a' }, permitted: false },
  ])('fences stock pre-owner goal absence: $permitted', async ({ resume, params, permitted, early }) => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const prepare = vi.fn(async () => { throw new Error('fixture terminal preparation'); });
    try {
      const context: ClientContext = { cwd: '/repo', nativeCodex: { kind: 'omx', nonce: 'omx-nonce', runtimeVersion: '0.174.0', ...(resume === undefined ? {} : { resume }) } };
      const f = fixture({ stockOmxActivation: { prepare, prove: async () => false, reattach: async () => false } }, context);
      f.respond('initialize', { serverInfo: { version: '0.174.0' } });
      await settle();
      // the selected thread alone cannot authorize an earlier unsolicited notice
      if (early) f.incoming({ method: 'thread/goal/cleared', params });
      f.respond('experimentalFeature/list', { data: [{ name: 'default_mode_request_user_input', enabled: true }, { name: 'goals', enabled: false }] });
      await settle();
      f.respond('hooks/list', { data: [{ cwd: '/repo', errors: [], hooks: [{ source: 'plugin', pluginId: 'oh-my-codex@local', enabled: true, trustStatus: 'trusted', eventName: 'sessionStart' }, { source: 'plugin', pluginId: 'oh-my-codex@local', enabled: true, trustStatus: 'trusted', eventName: 'userPromptSubmit' }] }] });
      f.respond('skills/list', { data: [{ cwd: '/repo', skills: [{ name: 'oh-my-codex:deep-interview', enabled: true }] }] });
      await settle();
      // send only while the actual thread selection request is outstanding
      if (!early) f.incoming({ method: 'thread/goal/cleared', params });
      f.respond(resume === undefined ? 'thread/start' : 'thread/resume', threadResult('thread-a'));
      await settle();
      // a valid resumed snapshot still needs the disabled feature receipt
      if (permitted) {
        f.respond('experimentalFeature/list', { data: [{ name: 'goals', enabled: false }] });
        await settle();
      }
      expect(prepare).toHaveBeenCalledTimes(permitted ? 1 : 0);
      // even accepted absence is not an authoritative goal mutation or model request
      expect(f.events.some(event => event.type === 'goal' || event.type === 'conversation' || event.type === 'report')).toBe(false);
      expect(f.sent.some(message => message.method === 'turn/start')).toBe(false);
      expect(f.events).toContainEqual({ type: 'exited' });
      expect(warning).toHaveBeenCalledWith(`[native stock OMX launch] ${permitted ? 'bootstrap_owner_prepare' : 'pre_owner_notice_other'}`);
    } finally {
      warning.mockRestore();
    }
  });

  // represent the installed public usage notification, including both accounting buckets
  const historicalUsage = {
    threadId: 'thread-a',
    turnId: 'past-turn',
    tokenUsage: {
      last: { cachedInputTokens: 400, inputTokens: 1_200, outputTokens: 50, reasoningOutputTokens: 20, totalTokens: 1_250 },
      total: { cachedInputTokens: 2_000, cacheWriteInputTokens: 0, inputTokens: 6_400, outputTokens: 500, reasoningOutputTokens: 190, totalTokens: 6_900 },
      modelContextWindow: 196_000,
    },
  };

  // bad metadata and an unproved selection must retain the pre-owner fence
  it.each([
    { name: 'foreign thread', params: { ...historicalUsage, threadId: 'thread-other' } },
    { name: 'missing turn', params: { ...historicalUsage, turnId: undefined } },
    { name: 'unknown payload key', params: { ...historicalUsage, extra: true } },
    { name: 'unknown usage key', params: { ...historicalUsage, tokenUsage: { ...historicalUsage.tokenUsage, extra: true } } },
    { name: 'unknown counter', params: { ...historicalUsage, tokenUsage: { ...historicalUsage.tokenUsage, last: { ...historicalUsage.tokenUsage.last, extra: 0 } } } },
    { name: 'fractional counter', params: { ...historicalUsage, tokenUsage: { ...historicalUsage.tokenUsage, last: { ...historicalUsage.tokenUsage.last, totalTokens: 1.5 } } } },
    { name: 'unbounded counter', params: { ...historicalUsage, tokenUsage: { ...historicalUsage.tokenUsage, last: { ...historicalUsage.tokenUsage.last, totalTokens: Number.MAX_SAFE_INTEGER + 1 } } } },
    { name: 'invalid window', params: { ...historicalUsage, tokenUsage: { ...historicalUsage.tokenUsage, modelContextWindow: 'untrusted' } } },
    { name: 'unsolicited before selection', params: historicalUsage, early: true },
    { name: 'fresh start', params: historicalUsage, fresh: true },
  ])('refuses historical token usage before ownership for $name', async ({ params, early, fresh }) => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const prepare = vi.fn(async () => []);
    try {
      const context: ClientContext = { cwd: '/repo', nativeCodex: { kind: 'omx', nonce: 'omx-nonce', runtimeVersion: '0.179.0',
        ...(fresh ? {} : { resume: 'thread-a' }) } };
      const f = fixture({ stockOmxActivation: { prepare, prove: async () => false, reattach: async () => false } }, context);
      f.respond('initialize', { serverInfo: { version: '0.179.0' } });
      await settle();
      // an exact thread id is not sufficient before a resume is actually issued
      if (early) f.incoming({ method: 'thread/tokenUsage/updated', params });
      f.respond('experimentalFeature/list', { data: [{ name: 'default_mode_request_user_input', enabled: true }, { name: 'goals', enabled: false }] });
      await settle();
      f.respond('hooks/list', { data: [{ cwd: '/repo', errors: [], hooks: [{ source: 'plugin', pluginId: 'oh-my-codex@local', enabled: true, trustStatus: 'trusted', eventName: 'sessionStart' }, { source: 'plugin', pluginId: 'oh-my-codex@local', enabled: true, trustStatus: 'trusted', eventName: 'userPromptSubmit' }] }] });
      f.respond('skills/list', { data: [{ cwd: '/repo', skills: [{ name: 'oh-my-codex:deep-interview', enabled: true }] }] });
      await settle();
      // exercise invalid metadata inside the exact selection request
      if (!early) f.incoming({ method: 'thread/tokenUsage/updated', params });
      f.respond(fresh ? 'thread/start' : 'thread/resume', threadResult('thread-a'));
      await settle();
      expect(prepare).not.toHaveBeenCalled();
      expect(f.sent.some(message => message.method === 'turn/start')).toBe(false);
      expect(f.events.some(event => event.type === 'usage' || event.type === 'conversation' || event.type === 'report')).toBe(false);
      expect(f.events).toContainEqual({ type: 'exited' });
      expect(warning).toHaveBeenCalledWith('[native stock OMX launch] pre_owner_notice_thread_usage');
    } finally {
      warning.mockRestore();
    }
  });

  // a coalesced mcp refresh must be proved against the response before any owner setup
  it.each([
    { threads: ['thread-a', 'thread-a'], extra: {}, early: false, permitted: true },
    { threads: ['thread-b'], extra: {}, early: false, permitted: false },
    { threads: ['thread-a', 'thread-b'], extra: {}, early: false, permitted: false },
    { threads: ['thread-a'], extra: { turnId: 'unexpected' }, early: false, permitted: false },
    { threads: ['thread-a'], extra: {}, early: true, permitted: false },
  ])('binds startup MCP refreshes to the exact fresh thread: $permitted ($threads, $extra, early=$early)', async ({ threads, extra, early, permitted }) => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const prepare = vi.fn(async () => { throw new Error('fixture terminal preparation'); });
    try {
      const context: ClientContext = { cwd: '/repo', nativeCodex: { kind: 'omx', nonce: 'omx-nonce', runtimeVersion: '0.177.4' } };
      const f = fixture({ stockOmxActivation: { prepare, prove: async () => false, reattach: async () => false } }, context);
      // mirror the installed app server's selected-thread status shape
      const emitMcpStatuses = () => {
        // multiple identities in one selection can never be accepted
        for (const threadId of threads) f.incoming({ method: 'mcpServer/startupStatus/updated', params: {
          threadId, name: 'rac_probe', environmentId: null, status: 'starting', durationMs: null, error: null, failureReason: null, ...extra,
        } });
      };
      f.respond('initialize', { serverInfo: { version: '0.177.4' } });
      await settle();
      // exercise an unsolicited status before any thread selection exists
      if (early) emitMcpStatuses();
      f.respond('experimentalFeature/list', { data: [{ name: 'default_mode_request_user_input', enabled: true }, { name: 'goals', enabled: false }] });
      await settle();
      f.respond('hooks/list', { data: [{ cwd: '/repo', errors: [], hooks: [{ source: 'plugin', pluginId: 'oh-my-codex@local', enabled: true, trustStatus: 'trusted', eventName: 'sessionStart' }, { source: 'plugin', pluginId: 'oh-my-codex@local', enabled: true, trustStatus: 'trusted', eventName: 'userPromptSubmit' }] }] });
      f.respond('skills/list', { data: [{ cwd: '/repo', skills: [{ name: 'oh-my-codex:deep-interview', enabled: true }] }] });
      await settle();
      f.respond('thread/start', threadResult());
      // deliver the response and status before the socket callback yields
      if (!early) emitMcpStatuses();
      await settle();

      expect(prepare).toHaveBeenCalledTimes(permitted ? 1 : 0);
      expect(f.events.some(event => event.type === 'conversation' || event.type === 'report')).toBe(false);
      expect(f.sent.some(message => message.method === 'turn/start')).toBe(false);
      expect(f.events).toContainEqual({ type: 'exited' });
    } finally {
      warning.mockRestore();
    }
  });

  it('revalidates trusted OMX hooks and the maintained skill before reporting live', async () => {
    const context = { cwd: '/repo', nativeCodex: { kind: 'omx', nonce: 'omx-nonce', runtimeVersion: 'newer' } } as ClientContext;
    const f = fixture({ nativeQuestionFeatureNames: ['native_question_stable'] }, context);
    f.respond('initialize', { serverInfo: { version: 'newer' } });
    await settle();
    f.respond('experimentalFeature/list', { data: [{ name: 'native_question_stable', enabled: true }] });
    await settle();
    f.respond('hooks/list', { data: [{ cwd: '/repo', errors: [], hooks: [{ source: 'plugin', pluginId: 'oh-my-codex@local', enabled: true, trustStatus: 'trusted', eventName: 'sessionStart' }, { source: 'plugin', pluginId: 'oh-my-codex@local', enabled: true, trustStatus: 'trusted', eventName: 'userPromptSubmit' }] }] });
    f.respond('skills/list', { data: [{ cwd: '/repo', skills: [{ name: 'oh-my-codex:deep-interview', enabled: true }] }] });
    await settle();
    expect(f.events.some(event => event.type === 'report')).toBe(false);
    f.respond('thread/start', threadResult());
    await settle();

    expect(f.events).toContainEqual({ type: 'report', report: { loaded: true, sandbox: { engaged: false }, version: 'newer', nonce: 'omx-nonce' } });
    expect(f.sent.some(message => message.method?.includes('trust'))).toBe(false);
  });

  // cover split resume replies and historical usage during preparation
  it.each([
    { late: false, restored: false, activationUsage: false, replayAfterResponse: false },
    { late: true, restored: false, activationUsage: false, replayAfterResponse: false },
    { late: false, restored: true, activationUsage: false, replayAfterResponse: false },
    { late: false, restored: true, activationUsage: true, replayAfterResponse: false },
    { late: false, restored: true, activationUsage: false, replayAfterResponse: true }
  ])('withholds stock OMX readiness until proof (late=$late restored=$restored activationUsage=$activationUsage replayAfterResponse=$replayAfterResponse)', async ({ late, restored, activationUsage, replayAfterResponse }) => {
    const hooks: StockOmxActivationHook[] = [
      { eventName: 'sessionStart', role: 'initializer', source: 'plugin', sourcePath: '/profile/hooks.json', displayOrder: 4 },
      { eventName: 'sessionStart', role: 'stopper', source: 'user', sourcePath: '/profile/hooks.json', displayOrder: 5 },
    ];
    let resolveProof!: (proved: boolean) => void;
    // hold proof before its optional unload and durable commit
    const prove = vi.fn(async (_receipt, _request, beforePersist?: () => Promise<void>) => {
      const proved = await new Promise<boolean>(resolve => { resolveProof = resolve; });
      // only a successful host proof may request temporary session teardown
      if (proved) await beforePersist?.();
      return proved;
    });
    let finishPrepare!: () => void;
    const preparation = new Promise<void>(resolve => { finishPrepare = resolve; });
    // hold preparation before the initialization turn
    const prepare = vi.fn(async () => { await preparation; return hooks; });
    const context: ClientContext = { cwd: '/repo', nativeCodex: { kind: 'omx', nonce: 'omx-nonce', runtimeVersion: 'newer',
      ...(restored ? { resume: 'thread-a' } : {}) } };
    const f = fixture({ stockOmxActivation: { prepare, prove, reattach: async () => true } }, context);
    f.respond('initialize', { serverInfo: { version: 'newer' } });
    await settle();
    f.respond('experimentalFeature/list', { data: [{ name: 'default_mode_request_user_input', enabled: true }, { name: 'goals', enabled: false }] });
    await settle();
    f.respond('hooks/list', { data: [{ cwd: '/repo', errors: [], hooks: [{ source: 'plugin', pluginId: 'oh-my-codex@local', enabled: true, trustStatus: 'trusted', eventName: 'sessionStart' }, { source: 'plugin', pluginId: 'oh-my-codex@local', enabled: true, trustStatus: 'trusted', eventName: 'userPromptSubmit' }] }] });
    f.respond('skills/list', { data: [{ cwd: '/repo', skills: [{ name: 'oh-my-codex:deep-interview', enabled: true }] }] });
    await settle();
    // exact source-pinned login refreshes have no thread, turn, callback or owner effect
    for (const notice of [
      { method: 'mcpServer/startupStatus/updated', params: { threadId: null, name: 'stock-mcp', status: 'ready' } },
      { method: 'account/updated', params: { authMode: null, planType: null, reason: null } },
      { method: 'account/rateLimits/updated', params: { rateLimits: { limitId: null, limitName: null, normalModelSlug: null, primary: null, secondary: null, credits: null, individualLimit: null, spendControlReached: null, planType: null, rateLimitReachedType: null } } },
      { method: 'app/list/updated', params: { data: [] } },
      { method: 'skills/changed', params: {} },
      { method: 'remoteControl/status/changed', params: { status: 'disabled', serverName: 'stock-server', installationId: 'stock-installation', environmentId: null } },
      { method: 'configWarning', params: { summary: 'stock warning', details: null } },
      { method: 'deprecationNotice', params: { summary: 'stock notice', details: null } },
      { method: 'warning', params: { threadId: null, message: 'stock warning' } },
    ]) f.incoming(notice);
    // verify the selected thread and replay ordering
    if (restored) expect(f.request('thread/resume').params).toEqual({ threadId: 'thread-a', config: { 'features.goals': false, thread_unload_delay_secs: 0 } });
    else expect(f.request('thread/start').params).toMatchObject({ allowProviderModelFallback: false });
    // retain coverage for historical usage before the resume response
    if (restored && !replayAfterResponse) {
      f.incoming({ method: 'thread/tokenUsage/updated', params: historicalUsage });
      // the public schema also permits absent turn identity and signed counters
      f.incoming({ method: 'thread/tokenUsage/updated', params: { ...historicalUsage, turnId: '',
        tokenUsage: { ...historicalUsage.tokenUsage, modelContextWindow: null, last: { ...historicalUsage.tokenUsage.last, totalTokens: -1 } } } });
    }
    f.respond(restored ? 'thread/resume' : 'thread/start', threadResult());
    // the actual holder can deliver a selected-thread refresh in this same batch
    f.incoming({ method: 'mcpServer/startupStatus/updated', params: { threadId: 'thread-a', name: 'stock-mcp', status: 'starting' } });
    await settle();
    // resumed owners must prove temporary goal suppression before preparation
    if (restored) {
      f.respond('experimentalFeature/list', { data: [{ name: 'goals', enabled: false }] });
      await settle();
    }
    expect(prepare).toHaveBeenCalledWith('thread-a', restored, expect.any(Function));
    expect(f.sent.some(message => message.method === 'turn/start')).toBe(false);
    // codex can send historical usage after replying to resume
    if (replayAfterResponse) f.incoming({ method: 'thread/tokenUsage/updated', params: historicalUsage });
    finishPrepare();
    await settle();
    expect(f.request('turn/start').params).toMatchObject({ threadId: 'thread-a', input: [{ type: 'text', text: expect.stringContaining('RAC visible no-model initialization') }] });
    expect(f.events.some(event => event.type === 'report' || event.type === 'conversation')).toBe(false);
    const turn = { id: 'bootstrap', status: 'inProgress', items: [] };
    f.respond('turn/start', { turn });
    f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn } });
    // usage from the current activation is evidence and cannot use the resume exception
    if (activationUsage) f.incoming({ method: 'thread/tokenUsage/updated', params: { ...historicalUsage, turnId: 'bootstrap' } });
    // the exact global display-only refresh may race the stopped activation turn
    f.incoming({ method: 'deprecationNotice', params: { summary: 'stock notice', details: null } });
    // skill invalidation cannot alter the activation receipt
    f.incoming({ method: 'skills/changed', params: {} });
    // genuine start and completion share the exact native run identity
    for (const status of ['running', 'terminal']) for (const hook of hooks) {
      const stopped = status === 'terminal' && hook.role === 'stopper';
      f.incoming({ method: status === 'running' ? 'hook/started' : 'hook/completed', params: { threadId: 'thread-a', turnId: 'bootstrap', run: { ...hook, id: `run-${hook.displayOrder}`, handlerType: 'command', executionMode: 'sync', scope: 'thread', status: status === 'running' ? 'running' : stopped ? 'stopped' : 'completed', entries: stopped ? [{ kind: 'stop', text: 'RAC visible no-model initialization complete' }] : [] } } });
    }
    f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { ...turn, status: 'completed' } } });
    await settle();
    f.respond('thread/read', { thread: { id: 'thread-a', cwd: '/repo', status: { type: 'idle' }, turns: [] } });
    await settle();
    expect(f.events.some(event => event.type === 'usage' || event.type === 'history')).toBe(false);
    // a token-consuming activation without a proved compaction fails closed
    if (activationUsage) {
      expect(prove).not.toHaveBeenCalled();
      expect(f.events.some(event => event.type === 'report' || event.type === 'conversation')).toBe(false);
      expect(f.events).toContainEqual({ type: 'exited' });
      return;
    }
    const expectedProof = expect.objectContaining({ threadId: 'thread-a', turnId: 'bootstrap', terminalTurn: 'completed-empty' });
    // only restored sessions need the unload-before-persist callback
    if (restored) expect(prove).toHaveBeenCalledWith(expectedProof, expect.any(Function), expect.any(Function));
    else expect(prove).toHaveBeenCalledWith(expectedProof, expect.any(Function));
    expect(f.events.some(event => event.type === 'report' || event.type === 'conversation')).toBe(false);
    expect(f.events.some(event => event.type === 'turn')).toBe(false);
    // passive invalidation also leaves an asynchronous frozen owner proof intact
    f.incoming({ method: 'skills/changed', params: {} });
    // an asynchronous host proof cannot authorize an altered native receipt
    if (late) f.incoming({ method: 'item/started', params: { threadId: 'thread-a', turnId: 'bootstrap', item: { id: 'unexpected', type: 'agentMessage' } } });
    resolveProof(true);
    await settle();
    // complete the separate normal reload only after the exact close
    if (restored) {
      expect(f.request('thread/unsubscribe').params).toEqual({ threadId: 'thread-a' });
      f.respond('thread/unsubscribe', { status: 'unsubscribed' });
      f.incoming({ method: 'thread/closed', params: { threadId: 'thread-a' } });
      await settle();
      expect(f.request('thread/resume').params).toEqual({ threadId: 'thread-a' });
      f.respond('thread/resume', { ...threadResult(), thread: { ...threadResult().thread, cwd: '/repo' } });
      await settle();
      f.respond('experimentalFeature/list', { data: [{ name: 'goals', enabled: true }] });
      await settle();
    }
    if (late) {
      expect(f.events.some(event => event.type === 'report')).toBe(false);
      expect(f.events).toContainEqual({ type: 'exited' });
    } else expect(f.events).toContainEqual({ type: 'report', report: { loaded: true, sandbox: { engaged: false }, version: 'newer', nonce: 'omx-nonce' } });
  });

  // restore native goal work only after the exact owner can receive it
  it.each(['success', 'bad-owner', 'bad-unsubscribe', 'goals-enabled', 'skipped-unload', 'missing-feature', 'missing-feature-unproved-rpc', 'unproved-goal-rpc', 'globally-disabled', 'globally-disabled-unproved-rpc', 'project-disabled', 'bad-reload-feature', 'paginated-feature', 'cyclic-feature', 'reload-model-mismatch', 'quiet-recovery', 'quiet-reload-enabled', 'quiet-reload-work'] as const)('restores a cold OMX owner under the authorized goal configuration (%s)', async scenario => {
    const hooks: StockOmxActivationHook[] = [
      { eventName: 'sessionStart', role: 'initializer', source: 'plugin', sourcePath: '/profile/hooks.json', displayOrder: 4 },
      { eventName: 'sessionStart', role: 'stopper', source: 'user', sourcePath: '/profile/hooks.json', displayOrder: 5 }
    ];
    const prepare = vi.fn(async () => hooks);
    // wait for the temporary session to unload before committing
    const prove = vi.fn(async (_receipt, _request, beforePersist?: () => Promise<void>) => {
      // simulate an incomplete owner proof callback
      if (scenario !== 'skipped-unload') await beforePersist?.();
      return true;
    });
    const reattach = vi.fn(async () => scenario !== 'bad-owner');
    const quietRecovery = scenario.startsWith('quiet-');
    const context: ClientContext = { cwd: '/repo', model: { model: 'gpt-test' }, nativeCodex: { kind: 'omx', nonce: 'omx-nonce', runtimeVersion: 'newer', resume: 'thread-a', ...(quietRecovery ? { quietRecovery: true } : {}) } };
    const unprovedGoalRpc = scenario === 'unproved-goal-rpc' || scenario === 'globally-disabled-unproved-rpc' || scenario === 'missing-feature-unproved-rpc';
    const f = fixture({ schema: { threadGoalGet: !unprovedGoalRpc }, stockOmxActivation: { prepare, prove, reattach } }, context);
    const goal = { threadId: 'thread-a', objective: 'Finish this goal', status: 'active', tokenBudget: null, tokensUsed: 12, timeUsedSeconds: 5, createdAt: 1, updatedAt: 2 };
    const goalNotice = { method: 'thread/goal/updated', params: { threadId: 'thread-a', turnId: null, goal } };
    f.respond('initialize', { serverInfo: { version: 'newer' } });
    await settle();
    const missingFeature = scenario === 'missing-feature' || scenario === 'missing-feature-unproved-rpc';
    const partialCatalog = scenario === 'success' || missingFeature || scenario === 'paginated-feature' || scenario === 'cyclic-feature';
    const questionFeature = { name: 'default_mode_request_user_input', enabled: true };
    f.respond('experimentalFeature/list', partialCatalog
      ? { data: [questionFeature], nextCursor: 'next-page' }
      : { data: [questionFeature, { name: 'goals', enabled: scenario !== 'globally-disabled' && scenario !== 'globally-disabled-unproved-rpc' }], nextCursor: null });
    await settle();
    f.respond('hooks/list', { data: [{ cwd: '/repo', errors: [], hooks: [{ source: 'plugin', pluginId: 'oh-my-codex@local', enabled: true, trustStatus: 'trusted', eventName: 'sessionStart' }, { source: 'plugin', pluginId: 'oh-my-codex@local', enabled: true, trustStatus: 'trusted', eventName: 'userPromptSubmit' }] }] });
    f.respond('skills/list', { data: [{ cwd: '/repo', skills: [{ name: 'oh-my-codex:deep-interview', enabled: true }] }] });
    await settle();
    // discover the goal feature directly when the bulk catalog is incomplete
    if (partialCatalog) {
      expect(f.request('experimentalFeature/list').params).toEqual({ names: ['goals'], limit: 100 });
      // older servers can ignore the filter and require the next catalog page
      if (scenario === 'paginated-feature' || scenario === 'cyclic-feature') {
        f.respond('experimentalFeature/list', { data: [questionFeature], nextCursor: 'remaining' });
        await settle();
        expect(f.request('experimentalFeature/list').params).toEqual({ names: ['goals'], limit: 100, cursor: 'remaining' });
      }
      f.respond('experimentalFeature/list', { data: missingFeature || scenario === 'cyclic-feature' ? [] : [{ name: 'goals', enabled: true }], nextCursor: scenario === 'cyclic-feature' ? 'remaining' : null });
      await settle();
      // silence about a supported goal cannot authorize a native resume
      if (missingFeature || scenario === 'cyclic-feature') {
        expect(f.sent.some(message => message.method === 'thread/resume')).toBe(false);
        expect(f.events.some(event => event.type === 'report' || event.type === 'turn' || event.type === 'question')).toBe(false);
        expect(f.events).toContainEqual({ type: 'exited' });
        return;
      }
    }
    // saved goals and unproved optional reads cannot bypass temporary suppression
    expect(f.sent.some(message => message.method === 'thread/goal/get')).toBe(false);
    const initialResume = f.request('thread/resume');
    expect(initialResume.params).toEqual({ threadId: 'thread-a', model: 'gpt-test', config: { 'features.goals': false, thread_unload_delay_secs: 0 } });
    f.respond('thread/resume', threadResult());
    f.incoming(goalNotice);
    await settle();
    expect(f.request('experimentalFeature/list').params).toEqual({ threadId: 'thread-a', names: ['goals'], limit: 100 });
    f.respond('experimentalFeature/list', { data: [{ name: 'goals', enabled: scenario === 'goals-enabled' }], nextCursor: null });
    await settle();
    // an unapplied native override cannot start owner activation
    if (scenario === 'goals-enabled') {
      expect(prepare).not.toHaveBeenCalled();
      expect(f.events).toContainEqual({ type: 'exited' });
      return;
    }
    const bootstrapTurn = { id: 'bootstrap', status: 'inProgress', items: [] };
    f.respond('turn/start', { turn: bootstrapTurn });
    f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn: bootstrapTurn } });
    // supply the installed stopped hook receipt
    for (const status of ['running', 'terminal']) for (const hook of hooks) {
      const stopped = status === 'terminal' && hook.role === 'stopper';
      f.incoming({ method: status === 'running' ? 'hook/started' : 'hook/completed', params: { threadId: 'thread-a', turnId: 'bootstrap', run: { ...hook, id: 'run-' + hook.displayOrder, handlerType: 'command', executionMode: 'sync', scope: 'thread', status: status === 'running' ? 'running' : stopped ? 'stopped' : 'completed', entries: stopped ? [{ kind: 'stop', text: 'RAC visible no-model initialization complete' }] : [] } } });
    }
    f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { ...bootstrapTurn, status: 'completed' } } });
    await settle();
    f.respond('thread/read', { thread: { ...threadResult().thread, cwd: '/repo' } });
    await settle();
    expect(prove).toHaveBeenCalledOnce();
    expect(f.events.some(event => event.type === 'report' || event.type === 'goal')).toBe(false);
    // reported proof alone cannot authorize reload with the old session loaded
    if (scenario === 'skipped-unload') {
      expect(f.request('thread/resume')).toBe(initialResume);
      expect(f.events).toContainEqual({ type: 'exited' });
      return;
    }
    expect(f.request('thread/unsubscribe').params).toEqual({ threadId: 'thread-a' });
    f.respond('thread/unsubscribe', { status: scenario === 'bad-unsubscribe' ? 'notSubscribed' : 'unsubscribed' });
    f.incoming({ method: 'thread/closed', params: { threadId: 'other-thread' } });
    await settle();
    expect(f.request('thread/resume')).toBe(initialResume);
    // only the exact native unload permits another resume
    if (scenario === 'bad-unsubscribe') {
      expect(f.events).toContainEqual({ type: 'exited' });
      return;
    }
    f.incoming({ method: 'thread/closed', params: { threadId: 'thread-a' } });
    await settle();
    expect(f.request('thread/resume')).not.toBe(initialResume);
    expect(f.request('thread/resume').params).toEqual(quietRecovery ? initialResume.params : { threadId: 'thread-a', model: 'gpt-test' });
    f.incoming(goalNotice);
    // quiet or project-disabled goals retain their objective without starting work
    if ((!quietRecovery && scenario !== 'project-disabled') || scenario === 'quiet-reload-work') {
      f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn: { id: 'turn-a', status: 'inProgress', items: [] } } });
      f.incoming({ id: 'goal-input', method: 'item/tool/requestUserInput', params: nativeParams });
    }
    expect(f.events.some(event => event.type === 'report' || event.type === 'turn' || event.type === 'question')).toBe(false);
    const restoredModel = scenario === 'reload-model-mismatch' ? 'changed-model' : 'gpt-test';
    f.respond('thread/resume', { ...threadResult(), model: restoredModel, thread: { ...threadResult().thread, cwd: '/repo', model: restoredModel } });
    await settle();
    // reload cannot change the model proved by the original selection
    if (scenario === 'reload-model-mismatch') {
      expect(reattach).not.toHaveBeenCalled();
      expect(f.events.some(event => event.type === 'report' || event.type === 'turn' || event.type === 'question')).toBe(false);
      expect(f.events).toContainEqual({ type: 'exited' });
      return;
    }
    expect(f.request('experimentalFeature/list').params).toEqual({ threadId: 'thread-a', names: ['goals'], limit: 100 });
    f.respond('experimentalFeature/list', { data: scenario === 'bad-reload-feature' ? [] : [{ name: 'goals', enabled: quietRecovery ? scenario === 'quiet-reload-enabled' : scenario !== 'project-disabled' }], nextCursor: null });
    await settle();
    // unknown or unquiet reloaded settings cannot expose buffered work
    if (scenario === 'bad-reload-feature' || scenario === 'quiet-reload-enabled') {
      expect(reattach).not.toHaveBeenCalled();
      expect(f.events.some(event => event.type === 'report' || event.type === 'turn' || event.type === 'question')).toBe(false);
      expect(f.events).toContainEqual({ type: 'exited' });
      return;
    }
    expect(reattach).toHaveBeenCalledExactlyOnceWith('thread-a');
    expect(prepare).toHaveBeenCalledOnce();
    expect(f.sent.filter(message => message.method === 'turn/start')).toHaveLength(1);
    expect(f.sent.some(message => message.method === 'thread/goal/set')).toBe(false);
    // a changed retained owner or unexpected quiet work cannot publish queued work
    if (scenario === 'bad-owner' || scenario === 'quiet-reload-work') {
      expect(f.events.some(event => event.type === 'report' || event.type === 'turn' || event.type === 'question')).toBe(false);
      expect(f.events).toContainEqual({ type: 'exited' });
      return;
    }
    // a quiet owner can restore the saved objective without starting it
    if (scenario === 'project-disabled' || scenario === 'quiet-recovery') {
      expect(f.events.some(event => event.type === 'report')).toBe(true);
      expect(f.events.some(event => event.type === 'turn' || event.type === 'question')).toBe(false);
      expect(f.events).toContainEqual({ type: 'goal', goal: expect.objectContaining({ status: 'active' }) });
      return;
    }
    const events = f.events.map(event => event.type);
    expect(events.indexOf('history')).toBeLessThan(events.indexOf('turn'));
    expect(events.indexOf('turn')).toBeLessThan(events.indexOf('question'));
    expect(events.indexOf('question')).toBeLessThan(events.indexOf('report'));
    expect(f.events).toContainEqual({ type: 'goal', goal: expect.objectContaining({ status: 'active', tokensUsed: 12 }) });
    await expect(f.connection.deliver('another prompt')).resolves.toBe('busy');
  });

  it.each([true, false])('publishes a proved owner while same-holder login gates ordinary prompts (authenticated=%s)', async authenticated => {
    const hooks: StockOmxActivationHook[] = [
      { eventName: 'sessionStart', role: 'initializer', source: 'plugin', sourcePath: '/profile/hooks.json', displayOrder: 4 },
      { eventName: 'sessionStart', role: 'stopper', source: 'user', sourcePath: '/profile/hooks.json', displayOrder: 5 },
    ];
    let resolveProof!: (proved: boolean) => void;
    let loginStarted!: () => void;
    const started = new Promise<void>(resolve => { loginStarted = resolve; });
    let publishResult!: () => void;
    const resultPublished = new Promise<void>(resolve => { publishResult = resolve; });
    const qualifyStockOmxDeviceLogin = vi.fn<NonNullable<CodexAgentClientOptions['qualifyStockOmxDeviceLogin']>>(async driver => {
      await driver.start();
      loginStarted();
      await driver.wait();
      // simulate private result publication after native account readback
      await resultPublished;
    });
    const context: ClientContext = { cwd: '/repo', nativeCodex: { kind: 'omx', nonce: 'omx-nonce', runtimeVersion: 'newer' } };
    const f = fixture({ qualifyStockOmxDeviceLogin, stockOmxActivation: {
      prepare: async () => hooks,
      prove: async () => await new Promise<boolean>(resolve => { resolveProof = resolve; }),
      reattach: async () => false,
    } }, context);
    f.respond('initialize', { serverInfo: { version: 'newer' } });
    await settle();
    f.respond('experimentalFeature/list', { data: [{ name: 'default_mode_request_user_input', enabled: true }] });
    await settle();
    f.respond('hooks/list', { data: [{ cwd: '/repo', errors: [], hooks: [{ source: 'plugin', pluginId: 'oh-my-codex@local', enabled: true, trustStatus: 'trusted', eventName: 'sessionStart' }, { source: 'plugin', pluginId: 'oh-my-codex@local', enabled: true, trustStatus: 'trusted', eventName: 'userPromptSubmit' }] }] });
    f.respond('skills/list', { data: [{ cwd: '/repo', skills: [{ name: 'oh-my-codex:deep-interview', enabled: true }] }] });
    await settle();
    f.respond('thread/start', threadResult());
    await settle();
    const turn = { id: 'bootstrap', status: 'inProgress', items: [] };
    f.respond('turn/start', { turn });
    f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn } });
    // retain the same exact stopped initializer and stopper receipt
    for (const status of ['running', 'terminal']) for (const hook of hooks) {
      const stopped = status === 'terminal' && hook.role === 'stopper';
      f.incoming({ method: status === 'running' ? 'hook/started' : 'hook/completed', params: { threadId: 'thread-a', turnId: 'bootstrap', run: { ...hook, id: `run-${hook.displayOrder}`, handlerType: 'command', executionMode: 'sync', scope: 'thread', status: status === 'running' ? 'running' : stopped ? 'stopped' : 'completed', entries: stopped ? [{ kind: 'stop', text: 'RAC visible no-model initialization complete' }] : [] } } });
    }
    f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { ...turn, status: 'completed' } } });
    await settle();
    f.respond('thread/read', { thread: { id: 'thread-a', cwd: '/repo', status: { type: 'idle' }, turns: [] } });
    await settle();

    expect(qualifyStockOmxDeviceLogin).not.toHaveBeenCalled();
    expect(f.sent.some(message => message.method === 'account/login/start')).toBe(false);
    resolveProof(true);
    await settle();
    expect(qualifyStockOmxDeviceLogin).toHaveBeenCalledTimes(1);
    expect(f.events).toContainEqual({ type: 'report', report: { loaded: true, sandbox: { engaged: false }, version: 'newer', nonce: 'omx-nonce' } });
    expect(f.request('account/login/start').params).toEqual({ type: 'chatgptDeviceCode' });
    f.respond('account/login/start', { type: 'chatgptDeviceCode', loginId: 'login-a', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-EFGH' });
    await started;

    const turnStartsBeforeAuth = f.sent.filter(message => message.method === 'turn/start').length;
    await expect(f.connection.deliver('must remain gated')).resolves.toBe('refused');
    expect(f.sent.filter(message => message.method === 'turn/start')).toHaveLength(turnStartsBeforeAuth);
    // exact passive refresh is accepted while the holder persists its native credentials
    f.incoming({ method: 'account/updated', params: { authMode: 'chatgpt', planType: 'pro', reason: null } });
    // skill invalidation cannot grant or revoke login authority
    f.incoming({ method: 'skills/changed', params: {} });
    f.incoming({ method: 'thread/status/changed', params: { threadId: 'thread-a', status: { type: authenticated ? 'idle' : 'active' } } });
    f.incoming({ method: 'account/login/completed', params: { loginId: 'login-a', success: authenticated, error: authenticated ? null : 'denied', onboardingEntrypoint: null } });
    await settle();
    // only successful completion authorizes non-secret native account readback
    if (authenticated) {
      expect(f.request('account/read').params).toEqual({ refreshToken: false });
      f.respond('account/read', { account: { type: 'chatgpt', email: 'private@example.com' }, userId: 'private-user', requiresOpenaiAuth: true, workspaceRouting: null });
      await settle();
      const delivery = f.connection.deliver('now authorized', { clientUserMessageId: 'operator-prompt-a' });
      await settle();
      expect(f.request('turn/start').params).toMatchObject({ threadId: 'thread-a', clientUserMessageId: 'operator-prompt-a', input: [{ type: 'text', text: 'now authorized' }] });
      f.respond('turn/start', { turn: { id: 'turn-authorized', status: 'inProgress', items: [] } });
      await expect(delivery).resolves.toBe('started');
      publishResult();
      await settle();
    } else {
      await expect(f.connection.deliver('must stay closed after refusal')).resolves.toBe('refused');
      expect(f.sent.filter(message => message.method === 'turn/start')).toHaveLength(turnStartsBeforeAuth);
      expect(f.sent.some(message => message.method === 'account/read')).toBe(false);
    }
  });

  it.each(['pass', 'callback', 'refusal'] as const)('keeps a proved stock sandbox diagnostic no-model (result=%s)', async scenario => {
    const hooks = [
      { eventName: 'sessionStart', role: 'initializer', source: 'plugin', sourcePath: '/profile/hooks.json', displayOrder: 4 },
      { eventName: 'sessionStart', role: 'stopper', source: 'user', sourcePath: '/profile/hooks.json', displayOrder: 5 },
    ] as const;
    let resolveProof!: (proved: boolean) => void;
    let openCheckpoint!: () => void;
    const checkpoint = new Promise<void>(resolve => { openCheckpoint = resolve; });
    let result: unknown;
    const qualifyStockOmxSandboxProbe = vi.fn<NonNullable<CodexAgentClientOptions['qualifyStockOmxSandboxProbe']>>(async driver => {
      expect(driver.threadId).toBe('thread-a');
      await checkpoint;
      result = await driver.probe();
    });
    const context: ClientContext = { cwd: '/repo', nativeCodex: { kind: 'omx', nonce: 'omx-nonce', runtimeVersion: 'newer' } };
    const f = fixture({ qualifyStockOmxSandboxProbe, stockOmxActivation: {
      prepare: async () => hooks,
      prove: async () => await new Promise<boolean>(resolve => { resolveProof = resolve; }),
      reattach: async () => false,
    } }, context);
    f.respond('initialize', { serverInfo: { version: 'newer' } });
    await settle();
    f.respond('experimentalFeature/list', { data: [{ name: 'default_mode_request_user_input', enabled: true }] });
    await settle();
    f.respond('hooks/list', { data: [{ cwd: '/repo', errors: [], hooks: [{ source: 'plugin', pluginId: 'oh-my-codex@local', enabled: true, trustStatus: 'trusted', eventName: 'sessionStart' }, { source: 'plugin', pluginId: 'oh-my-codex@local', enabled: true, trustStatus: 'trusted', eventName: 'userPromptSubmit' }] }] });
    f.respond('skills/list', { data: [{ cwd: '/repo', skills: [{ name: 'oh-my-codex:deep-interview', enabled: true }] }] });
    await settle();
    f.respond('thread/start', threadResult());
    await settle();
    const turn = { id: 'bootstrap', status: 'inProgress', items: [] };
    f.respond('turn/start', { turn });
    f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn } });
    // reproduce the exact no-model initialization receipts used by ordinary owner admission
    for (const status of ['running', 'terminal']) for (const hook of hooks) {
      const stopped = status === 'terminal' && hook.role === 'stopper';
      f.incoming({ method: status === 'running' ? 'hook/started' : 'hook/completed', params: { threadId: 'thread-a', turnId: 'bootstrap', run: { ...hook, id: `run-${hook.displayOrder}`, handlerType: 'command', executionMode: 'sync', scope: 'thread', status: status === 'running' ? 'running' : stopped ? 'stopped' : 'completed', entries: stopped ? [{ kind: 'stop', text: 'RAC visible no-model initialization complete' }] : [] } } });
    }
    f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { ...turn, status: 'completed' } } });
    await settle();
    f.respond('thread/read', { thread: { id: 'thread-a', cwd: '/repo', status: { type: 'idle' }, turns: [] } });
    await settle();
    expect(qualifyStockOmxSandboxProbe).not.toHaveBeenCalled();
    resolveProof(true);
    await settle();
    expect(f.events).toContainEqual({ type: 'report', report: { loaded: true, sandbox: { engaged: false }, version: 'newer', nonce: 'omx-nonce' } });
    expect(qualifyStockOmxSandboxProbe).toHaveBeenCalledTimes(1);
    expect(f.sent.some(message => message.method === 'command/exec')).toBe(false);
    await expect(f.connection.deliver('must remain refused')).resolves.toBe('refused');
    // skill invalidation cannot authorize or fail the no-model probe
    f.incoming({ method: 'skills/changed', params: {} });
    openCheckpoint();
    await settle();
    expect(f.request('command/exec').params).toEqual({ command: ['/usr/bin/pwd'], cwd: '/repo', outputBytesCap: 4096, timeoutMs: 10000 });
    // genuine native input must not become an approval, refusal or generic tool invocation
    if (scenario === 'callback') f.incoming({ id: 'probe-callback', method: 'item/tool/requestUserInput', params: {} });
    // retain only the redacted projection from a real transport refusal envelope
    if (scenario === 'refusal') f.incoming({ id: f.request('command/exec').id!, error: { code: -32603, message: 'failed to spawn command: /private: permission denied', data: 'private data' } });
    else f.respond('command/exec', { exitCode: 0, stdout: '/repo\n', stderr: '' });
    await settle();
    expect(result).toMatchObject(scenario === 'callback' ? { status: 'failed', category: 'unexpected-request' }
      : scenario === 'refusal' ? { status: 'failed', category: 'request-refused', rpcRefusal: {
        boundary: 'exec-start-failed', code: -32603, classification: {
          permissionDenied: true, sandboxSetup: false, namespaceFailure: false, bubblewrapFailure: false, missingFile: false,
        },
      } } : { status: 'passed', category: 'exact-pwd' });
    expect(JSON.stringify(result)).not.toContain('private');
    expect(f.sent.some(message => message.id === 'probe-callback')).toBe(false);
    await expect(f.connection.deliver('still refused')).resolves.toBe('refused');
    await expect(f.connection.steer?.('still refused')).resolves.toBe(false);
    expect(f.sent.filter(message => message.method === 'turn/start')).toHaveLength(1);
    expect(f.sent.filter(message => message.method === 'command/exec')).toHaveLength(1);
    expect(f.sent.some(message => message.method?.startsWith('account/login'))).toBe(false);
    f.connection.close();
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

  // retain live successor input without granting authority before prior resolution is durable
  it.each(['recorded', 'failed', 'detached'] as const)('holds the next live question while resolution is %s', async outcome => {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    // control the preceding journal write independently of native delivery
    const journal = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    const onNativeLoss = vi.fn(async () => {});
    const authorizeNativeAnswer = vi.fn<NonNullable<CodexAgentClientOptions['authorizeNativeAnswer']>>(async (_identity, _answers, submit) => { submit(); return true; });
    const f = fixture({ onNativeResolution: () => journal, onNativeLoss, authorizeNativeAnswer });
    await startFresh(f);
    const first = { id: 101, method: 'item/tool/requestUserInput', params: nativeParams };
    const next = { id: 102, method: 'item/tool/requestUserInput', params: { ...nativeParams, itemId: 'item-next' } };
    const firstId = codexQuestionId(first as never)!;
    const nextId = codexQuestionId(next as never)!;
    f.incoming(first);
    f.incoming({ method: 'serverRequest/resolved', params: { requestId: first.id, threadId: 'thread-a' } });
    f.incoming(next);
    try {
      await settle();
      expect(f.closed()).toBe(0);
      expect(f.events.filter(event => event.type === 'question').map(event => event.question.id)).toEqual([firstId]);
      await expect(f.connection.answerNative?.(nextId, { color: 'Green', note: 'explicit' }, true)).resolves.toBe(false);
      expect(authorizeNativeAnswer).not.toHaveBeenCalled();
      // detaching must fence an otherwise successful late journal completion
      if (outcome === 'detached') f.connection.close();
      // a failed durable write must not expose its successor
      if (outcome === 'failed') reject(new Error('journal unavailable')); else resolve();
      await settle();
      // only durable success may restore the next explicit input control
      if (outcome === 'recorded') {
        expect(f.events).toContainEqual({ type: 'question-closed', id: firstId });
        expect(f.events.filter(event => event.type === 'question').map(event => event.question.id)).toEqual([firstId, nextId]);
        expect(f.closed()).toBe(0);
      } else {
        expect(f.events.filter(event => event.type === 'question').map(event => event.question.id)).toEqual([firstId]);
        await expect(f.connection.answerNative?.(nextId, { color: 'Green', note: 'explicit' }, true)).resolves.toBe(false);
        expect(f.closed()).toBe(1);
      }
      expect(f.sent.some(message => message.id === first.id || message.id === next.id)).toBe(false);
      expect(authorizeNativeAnswer).not.toHaveBeenCalled();
      // the restored successor still requires a complete explicit operator answer
      if (outcome === 'recorded') {
        await expect(f.connection.answerNative?.(nextId, { color: 'Green', note: 'explicit' }, true)).resolves.toBe(true);
        expect(f.sent.filter(message => message.id === next.id)).toEqual([{ id: next.id, result: { answers: { color: { answers: ['Green'] }, note: { answers: ['explicit'] } } } }]);
      }
    } finally {
      resolve();
      f.connection.close();
      await settle();
    }
  });

  // failed resolution must keep both old and successor answer authority fenced during loss recording
  it('keeps failed resolution input ineligible while loss persistence is pending', async () => {
    let reject!: (error: Error) => void;
    let release!: () => void;
    // separate the failed resolution write from its slower ambiguity receipt
    const journal = new Promise<void>((_resolve, fail) => { reject = fail; });
    // retain loss recording long enough to probe stale answer authority
    const loss = new Promise<void>(resolve => { release = resolve; });
    const onNativeLoss = vi.fn(async () => await loss);
    const authorizeNativeAnswer = vi.fn(async () => false);
    const f = fixture({ onNativeResolution: () => journal, onNativeLoss, authorizeNativeAnswer });
    await startFresh(f);
    const first = { kind: 'request' as const, id: 151, method: 'item/tool/requestUserInput', params: nativeParams };
    const next = { kind: 'request' as const, id: 152, method: 'item/tool/requestUserInput', params: { ...nativeParams, itemId: 'item-next' } };
    f.incoming(first);
    f.incoming({ method: 'serverRequest/resolved', params: { requestId: first.id, threadId: 'thread-a' } });
    f.incoming(next);
    try {
      reject(new Error('journal unavailable'));
      await settle();
      expect(onNativeLoss).toHaveBeenCalledOnce();
      expect(f.closed()).toBe(0);
      // neither the resolved display nor its hidden successor may consult answer authority
      for (const request of [first, next]) await expect(f.connection.answerNative?.(codexQuestionId(request)!, { color: 'Green', note: 'explicit' }, true)).resolves.toBe(false);
      expect(authorizeNativeAnswer).not.toHaveBeenCalled();
      expect(f.events.filter(event => event.type === 'question')).toHaveLength(1);
      expect(f.sent.every(message => message.method !== undefined)).toBe(true);
    } finally {
      release();
      await settle();
      f.connection.close();
    }
    expect(f.events).toContainEqual({ type: 'exited' });
  });

  // a reused rpc id does not transfer the retained successor index back to its predecessor
  it('preserves the successor lookup when a resolved native request id is reused', async () => {
    let release!: () => void;
    // hold the predecessor while its id is reused for a different native item
    const journal = new Promise<void>(resolve => { release = resolve; });
    const onNativeResolution = vi.fn<NonNullable<CodexAgentClientOptions['onNativeResolution']>>(async identity => {
      // only the old item blocks durable progress
      if (identity.itemId === 'item-a') await journal;
    });
    const onNativeResolutionRequest = vi.fn(async () => true);
    const f = fixture({ onNativeResolution, onNativeResolutionRequest });
    await startFresh(f);
    const first = { kind: 'request' as const, id: 171, method: 'item/tool/requestUserInput', params: nativeParams };
    const next = { kind: 'request' as const, id: 171, method: 'item/tool/requestUserInput', params: { ...nativeParams, itemId: 'item-next' } };
    f.incoming(first);
    f.incoming({ method: 'serverRequest/resolved', params: { requestId: first.id, threadId: 'thread-a' } });
    f.incoming(next);
    try {
      await settle();
      expect(f.closed()).toBe(0);
      release();
      await settle();
      expect(f.events.filter(event => event.type === 'question').map(event => event.question.id)).toEqual([codexQuestionId(first), codexQuestionId(next)]);
      f.incoming({ method: 'serverRequest/resolved', params: { requestId: next.id, threadId: 'thread-a' } });
      await settle();
      expect(onNativeResolution.mock.calls.map(([identity]) => identity.itemId)).toEqual(['item-a', 'item-next']);
      expect(onNativeResolutionRequest).not.toHaveBeenCalled();
      expect(f.events).toContainEqual({ type: 'question-closed', id: codexQuestionId(next) });
      expect(f.closed()).toBe(0);
      expect(f.sent.every(message => message.method !== undefined)).toBe(true);
    } finally {
      release();
      f.connection.close();
      await settle();
    }
  });

  // wire ordered resolutions retain one successor without exposing intermediate resolved input
  it('serializes live resolutions before publishing the final pending question', async () => {
    let release!: () => void;
    // delay only the first callback to reveal reordering of later journal writes
    const journal = new Promise<void>(resolve => { release = resolve; });
    const onNativeResolution = vi.fn<NonNullable<CodexAgentClientOptions['onNativeResolution']>>(async identity => {
      // every later resolution must wait for the first durable frontier
      if (identity.requestId === 201) await journal;
    });
    const f = fixture({ onNativeResolution });
    await startFresh(f);
    // emit each native resolution immediately before the next legitimate question
    for (const id of [201, 202, 203]) {
      f.incoming({ id, method: 'item/tool/requestUserInput', params: { ...nativeParams, itemId: `item-${id}` } });
      // the final callback remains genuinely pending for explicit operator input
      if (id !== 203) f.incoming({ method: 'serverRequest/resolved', params: { requestId: id, threadId: 'thread-a' } });
    }
    try {
      await settle();
      expect(f.closed()).toBe(0);
      expect(onNativeResolution.mock.calls.map(([identity]) => identity.requestId)).toEqual([201]);
      expect(f.events.filter(event => event.type === 'question')).toHaveLength(1);
      release();
      await settle();
      expect(onNativeResolution.mock.calls.map(([identity]) => identity.requestId)).toEqual([201, 202]);
      expect(f.events.filter(event => event.type === 'question').map(event => event.question.id)).toEqual([
        codexQuestionId({ kind: 'request', id: 201, method: 'item/tool/requestUserInput', params: { ...nativeParams, itemId: 'item-201' } }),
        codexQuestionId({ kind: 'request', id: 203, method: 'item/tool/requestUserInput', params: { ...nativeParams, itemId: 'item-203' } })
      ]);
      expect(f.sent.every(message => message.method !== undefined)).toBe(true);
      expect(f.closed()).toBe(0);
    } finally {
      release();
      f.connection.close();
      await settle();
    }
  });

  // a stalled journal cannot retain an unbounded live callback backlog
  it('detaches when live resolution work exceeds the bounded callback budget', async () => {
    let release!: () => void;
    // hold the first write while later native callbacks arrive in wire order
    const journal = new Promise<void>(resolve => { release = resolve; });
    const onNativeResolution = vi.fn(async () => await journal);
    const f = fixture({ onNativeResolution });
    await startFresh(f);
    try {
      // one active callback and its predecessors share the existing rpc scale budget
      for (let id = 301; id <= 333; id += 1) {
        f.incoming({ id, method: 'item/tool/requestUserInput', params: { ...nativeParams, itemId: `item-${id}` } });
        f.incoming({ method: 'serverRequest/resolved', params: { requestId: id, threadId: 'thread-a' } });
        // let the first durable callback begin before the next request arrives
        if (id === 301) await settle();
      }
      expect(f.events.filter(event => event.type === 'question')).toHaveLength(1);
      expect(f.events).toContainEqual({ type: 'exited' });
      expect(f.closed()).toBe(1);
      expect(f.sent.every(message => message.method !== undefined)).toBe(true);
    } finally {
      release();
      f.connection.close();
      await settle();
    }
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

  // retries replay the same old client response until the holder cursor advances
  it('recovers stock OMX through repeated oversized stale history replay', async () => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 2000, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
    const stale = {
      id: 'rac-33149b57-40b1-4fb2-9a93-e3b488d814c9-1',
      result: threadResult('older-thread', { type: 'idle' }, [{ id: 'old-turn', status: 'completed', items: [{ id: 'old-tool', type: 'commandExecution', aggregatedOutput: 'x'.repeat(5 * 1024 * 1024) }] }])
    };
    const reattach = vi.fn(async () => true);
    const options: CodexAgentClientOptions = { stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach } };
    // each connection must independently prove the current thread
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const f = fixture(options, context, [stale]);
      await settle();
      expect(f.sent.map(message => message.method)).toEqual(['thread/resume']);
      expect(f.request('thread/resume').id).not.toBe(stale.id);
      f.respond('thread/resume', threadResult());
      await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
      expect(f.events.filter(event => event.type === 'history')).toEqual([{ type: 'history', conversationId: 'thread-a', items: [], nativeDisplayOnly: true }]);
      // the replay allowance expires once the existing thread is reconciled
      f.incoming(stale);
      expect(f.events).toContainEqual({ type: 'exited' });
    }
    expect(reattach.mock.calls).toEqual([['thread-a'], ['thread-a']]);
  });

  // stock proof gates subscription without clipping the holder's ordered journal
  it('reconciles a long retained stock replay and its exact callback after owner proof', async () => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 0, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
    let verify!: (ready: boolean) => void;
    const reattach = vi.fn(() => new Promise<boolean>(resolve => { verify = resolve; }));
    const onNativeResolution = vi.fn(async () => {});
    const onNativeResume = vi.fn(async () => 'unanswered' as const);
    const old = { id: 67, method: 'item/tool/requestUserInput', params: { ...nativeParams, turnId: 'old-turn' } };
    const current = { id: 68, method: 'item/tool/requestUserInput', params: nativeParams };
    const delta = { method: 'item/agentMessage/delta', params: { threadId: 'thread-a', turnId: 'turn-a', itemId: 'live-text', delta: 'x' } };
    const stream = Array.from({ length: 4_700 }, () => delta);
    const removed = { ...delta, params: { ...delta.params, turnId: 'old-turn', itemId: 'removed-text' } };
    const f = fixture({ stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach }, onNativeResolution, onNativeResume }, context, [
      old, removed, ...stream, { method: 'serverRequest/resolved', params: { threadId: 'thread-a', requestId: old.id } }, current
    ]);
    expect(reattach).toHaveBeenCalledExactlyOnceWith('thread-a');
    expect(f.sent).toEqual([]);
    expect(f.events).toEqual([]);
    expect(onNativeResolution).not.toHaveBeenCalled();
    verify(true);
    await settle();
    expect(f.sent.map(message => message.method)).toEqual(['thread/resume']);
    const prefix = `omitted by the journal ${'x'.repeat(stream.length)}`;
    f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: ['waitingOnUserInput'] },
      [{ id: 'turn-a', status: 'inProgress', items: [{ id: 'live-text', type: 'agentMessage', text: prefix }] }]));
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
    expect(onNativeResolution).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestId: old.id, turnId: 'old-turn' }));
    expect(onNativeResume).toHaveBeenCalledExactlyOnceWith('thread-a', expect.objectContaining({ requestId: current.id, turnId: 'turn-a' }), []);
    expect(f.events.filter(event => event.type === 'question')).toHaveLength(1);
    expect(f.events.filter(event => event.type === 'transcript')).toEqual([]);
    expect(f.events.find(event => event.type === 'history')).toMatchObject({ activePrompt: true, items: [{ id: 'live-text', text: prefix }] });
    expect(f.events.length).toBeLessThan(4_096);
    f.incoming({ ...delta, params: { ...delta.params, delta: ' suffix' } });
    expect(f.events.filter(event => event.type === 'transcript')).toEqual([{ type: 'transcript', nativeTurnId: 'turn-a', item: { kind: 'message', role: 'assistant', id: 'live-text', text: `${prefix} suffix` } }]);
    await expect(f.connection.cancel()).resolves.toBeUndefined();
    expect(f.sent.filter(message => message.method?.startsWith('turn/'))).toEqual([]);
    expect(f.sent.filter(message => message.method === undefined)).toEqual([]);
  });

  // an unresolved or rejected proof does not admit the holder replay
  it.each(['detach', 'proof refusal'] as const)('does not activate stock replay after %s', async scenario => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 0, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
    let verify!: (ready: boolean) => void;
    const reattach = vi.fn(() => new Promise<boolean>(resolve => { verify = resolve; }));
    const f = fixture({ stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach } }, context);
    // explicitly detached clients do not publish a subsequent loss event
    if (scenario === 'detach') f.connection.close();
    verify(scenario === 'detach');
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(false);
    expect(f.sent).toEqual([]);
    expect(f.events).toEqual(scenario === 'detach' ? [] : [{ type: 'exited' }]);
  });

  // an active resume snapshot restores occupancy without exposing its historical turn ids
  it('keeps the retained thread busy until a fresh exact turn start grants controls', async () => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 20, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
    const oldTurns = ['earliest', 'earlier', 'past', 'live-a'].map(id => ({
      id, status: 'inProgress', items: [{ id: `${id}-text`, type: 'agentMessage', text: `History ${id}` }]
    }));
    const f = fixture({
      stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach: async () => true },
      verifyReattachedCapabilities: async () => ({ turnSteer: true }),
      onNativeResume: async () => 'none'
    }, context, [{ method: 'turn/started', params: { threadId: 'thread-a', turn: oldTurns[3] } }]);
    await settle();
    const prematureCancel = f.connection.cancel();
    f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: [] }, [
      { id: 'complete', status: 'completed', items: [] }, ...oldTurns
    ]));
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
    await expect(prematureCancel).resolves.toBeUndefined();
    await expect(f.connection.steer?.('queued steer')).resolves.toBe(false);
    await expect(f.connection.deliver('queued prompt')).resolves.toBe('busy');
    expect(f.sent.filter(message => message.method?.startsWith('turn/'))).toEqual([]);
    expect(f.events.find(event => event.type === 'history')).toMatchObject({ activePrompt: true, items: [
      { id: 'complete:settled' }, ...oldTurns.map(turn => ({ id: turn.items[0]!.id, text: turn.items[0]!.text }))
    ] });
    expect(f.events.filter(event => event.type === 'native-lifecycle-unavailable')).toEqual([]);

    // the stale projected turn can finish without releasing the busy thread
    f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'live-a', status: 'completed', items: [] } } });
    expect(f.events.filter(event => event.type === 'turn')).toEqual([]);
    await expect(f.connection.deliver('still queued')).resolves.toBe('busy');
    await expect(f.connection.cancel()).resolves.toBeUndefined();

    f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn: { id: 'live-b', status: 'inProgress', items: [] } } });
    f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'past', status: 'completed', items: [] } } });
    expect(f.events.filter(event => event.type === 'turn').map(event => event.turn.type)).toEqual(['started']);
    const steered = f.connection.steer?.('exact successor');
    await settle();
    expect(f.request('turn/steer').params).toMatchObject({ threadId: 'thread-a', expectedTurnId: 'live-b' });
    f.respond('turn/steer', {});
    await expect(steered).resolves.toBe(true);
    const cancelled = f.connection.cancel();
    await settle();
    expect(f.request('turn/interrupt').params).toEqual({ threadId: 'thread-a', turnId: 'live-b' });
    f.respond('turn/interrupt', {});
    f.incoming({ method: 'thread/status/changed', params: { threadId: 'thread-a', status: { type: 'idle' } } });
    f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'live-b', status: 'interrupted', items: [] } } });
    await expect(cancelled).resolves.toEqual([]);
    expect(f.events.filter(event => event.type === 'turn').map(event => event.turn.type)).toEqual(['started', 'aborted']);
  });

  // exact native idle releases occupancy without attributing a terminal outcome
  it('emits retained status without requiring a terminal turn or accepting a foreign thread', async () => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 20, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
    const f = fixture({ stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach: async () => true }, onNativeResume: async () => 'none' }, context);
    await settle();
    f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: [] }, [{ id: 'turn-a', status: 'inProgress', items: [] }]));
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
    f.incoming({ method: 'thread/status/changed', params: { threadId: 'thread-b', status: { type: 'idle' } } });
    await expect(f.connection.deliver('hold while active')).resolves.toBe('busy');
    const status = { method: 'thread/status/changed', params: { threadId: 'thread-a', status: { type: 'idle' } } };
    f.incoming(status);
    f.incoming({ ...status, params: { ...status.params, status: { type: 'active' } } });
    expect(f.events.filter(event => event.type === 'native-thread-status')).toEqual([true, false, true].map(working => ({ type: 'native-thread-status', conversationId: 'thread-a', working })));
    expect(f.events.filter(event => event.type === 'turn' || event.type === 'native-lifecycle')).toEqual([]);
    await expect(f.connection.deliver('hold after new activity')).resolves.toBe('busy');
    await expect(f.connection.cancel()).resolves.toBeUndefined();
    expect(f.sent.filter(message => message.method?.startsWith('turn/'))).toEqual([]);
  });

  // retain a guarded configuration across the original wrapper's reattachment
  it.each(['quiet', 'enabled before resume', 'enabled after resume', 'work before response'] as const)('reattaches a quiet OMX owner only with proved suppression (%s)', async scenario => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 20, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a', quietRecovery: true } };
    const f = fixture({ stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach: async () => true } }, context);
    await settle();
    const featureRequest = { threadId: 'thread-a', names: ['goals'], limit: 100 };
    expect(f.request('experimentalFeature/list').params).toEqual(featureRequest);
    expect(f.sent.some(message => message.method === 'thread/resume')).toBe(false);
    f.respond('experimentalFeature/list', { data: [{ name: 'goals', enabled: scenario === 'enabled before resume' }] });
    await settle();
    // an unsafe retained setting never reaches native resume
    if (scenario === 'enabled before resume') {
      await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(false);
      expect(f.sent.some(message => message.method === 'thread/resume')).toBe(false);
      return;
    }
    expect(f.request('thread/resume').params).toEqual({ threadId: 'thread-a', config: { 'features.goals': false, thread_unload_delay_secs: 0 } });
    const goal = { threadId: 'thread-a', objective: 'Saved goal', status: 'active', tokensUsed: 12, timeUsedSeconds: 5, createdAt: 1, updatedAt: 2 };
    f.incoming({ method: 'thread/goal/updated', params: { threadId: 'thread-a', turnId: null, goal } });
    // a productive frame on either side of resume response invalidates quiet admission
    if (scenario === 'work before response') f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn: { id: 'unexpected-work', status: 'inProgress', items: [] } } });
    f.respond('thread/resume', { thread: { ...threadResult().thread, cwd: '/repo' } });
    await settle();
    expect(f.request('experimentalFeature/list').params).toEqual(featureRequest);
    f.respond('experimentalFeature/list', { data: [{ name: 'goals', enabled: scenario === 'enabled after resume' }] });
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(scenario === 'quiet');
    expect(f.events.some(event => event.type === 'turn' || event.type === 'question')).toBe(false);
    expect(f.sent.some(message => message.method?.startsWith('turn/'))).toBe(false);
    expect(f.events.some(event => event.type === 'goal')).toBe(scenario === 'quiet');
  });

  // exercise fresh native readback independently from cached occupancy
  describe('retained idle proof', () => {
    const goal = { threadId: 'thread-a', objective: 'Finish recovery', status: 'complete', tokenBudget: null, tokensUsed: 25, timeUsedSeconds: 4, createdAt: 10, updatedAt: 20 };

    // restore unfinished turns as display history under a positively idle status
    async function retained(recovery?: 'unknown') {
      const context: ClientContext = { cwd: '/repo', attached: { dropped: 20, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
      const reattach = vi.fn(async () => true);
      const f = fixture({
        stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach },
        verifyReattachedCapabilities: async () => ({ threadGoalGet: true, skillsList: true, skillsTypedInput: true }),
        onNativeResume: async () => recovery ?? 'none'
      }, context);
      await settle();
      f.respond('thread/resume', threadResult('thread-a', { type: 'idle' }, [
        { id: 'unfinished-a', status: 'inProgress', items: [] },
        { id: 'unfinished-b', status: 'inProgress', items: [] }
      ]));
      await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
      expect(f.events).toContainEqual(expect.objectContaining({ type: 'history', nativeDisplayOnly: true }));
      f.sent.length = 0;
      f.events.length = 0;
      return { ...f, reattach };
    }

    // return a bounded exact status response with no selected history
    function readThread(status: unknown = { type: 'idle' }, id = 'thread-a', cwd = '/repo') {
      const result = threadResult(id, status);
      return { thread: { ...result.thread, cwd } };
    }

    // drive both content-free recovery reads in wire order
    async function beginRead(f: Awaited<ReturnType<typeof retained>>, result: unknown = { goal: null }) {
      const proof = f.connection.confirmIdle!('thread-a');
      await settle();
      f.respond('thread/goal/get', result);
      await settle();
      return { proof };
    }

    // pair a real retained proof with one private dispatch observation
    async function recoveredCorrelation(f: Awaited<ReturnType<typeof retained>>) {
      const { proof } = await beginRead(f);
      f.respond('thread/read', readThread());
      const current = await proof;
      expect(current?.()).toBe(true);
      return { clientUserMessageId: 'recovered-prompt', retainedIdle: { current: current!, attempted: vi.fn() } };
    }

    // represent an exact persisted user echo and assistant message beyond attach history
    const ownedEcho = { id: 'native-echo', clientId: 'projected-echo', type: 'userMessage', content: [{ type: 'text', text: 'managed prompt' }] };
    const ownedAnswer = { id: 'owned-answer', type: 'agentMessage', text: ' complete answer\n', phase: 'final_answer' };
    const ownedTurn = { id: 'owned-turn', status: 'completed', itemsView: 'full', items: [ownedEcho, ownedAnswer] };

    // serve private outcome history without replaying any turn or transcript events
    async function ownedRead(f: Awaited<ReturnType<typeof retained>>, turns: unknown[], selected = readThread().thread, userItemId = ownedEcho.clientId) {
      const result = f.connection.recoverOwnedTerminal!('thread-a', ownedTurn.id, userItemId);
      await settle();
      expect(f.request('thread/read').params).toEqual({ threadId: 'thread-a', includeTurns: true });
      f.respond('thread/read', { thread: { ...selected, turns } });
      return await result;
    }

    it.each(['completed', 'failed', 'interrupted'] as const)('recovers only the exact owned %s outcome after reattach', async status => {
      const f = await retained();
      const items = status === 'completed' ? ownedTurn.items : [ownedEcho];
      const result = await ownedRead(f, [{ ...ownedTurn, status, items }]);
      expect(result).toEqual(status === 'completed' ? { outcome: 'completed', answer: ownedAnswer.text } : { outcome: status });
      expect(f.reattach).toHaveBeenCalledTimes(3);
      expect(f.events).toEqual([]);
      expect(f.sent.map(message => message.method)).toEqual(['thread/read']);
    });

    it.each([
      { label: 'mismatched thread', turns: [ownedTurn], selected: readThread({ type: 'idle' }, 'thread-b').thread },
      { label: 'mismatched workspace', turns: [ownedTurn], selected: readThread({ type: 'idle' }, 'thread-a', '/other').thread },
      { label: 'in-progress turn', turns: [{ ...ownedTurn, status: 'inProgress' }] },
      { label: 'incomplete view', turns: [{ ...ownedTurn, itemsView: 'summary' }] },
      { label: 'the same text in a different turn', turns: [{ ...ownedTurn, id: 'other-turn' }, { ...ownedTurn, items: [ownedAnswer] }] },
      { label: 'mismatched native echo id', turns: [ownedTurn], userItemId: ownedEcho.id },
      { label: 'contradictory echo identity', turns: [{ ...ownedTurn, items: [ownedEcho, { ...ownedEcho, id: 'duplicate-wire-id' }, ownedAnswer] }] },
      { label: 'duplicate turn', turns: [ownedTurn, ownedTurn] },
      { label: 'malformed owned user message', turns: [{ ...ownedTurn, items: [{ ...ownedEcho, content: [] }, ownedAnswer] }] },
      { label: 'commentary without final text', turns: [{ ...ownedTurn, items: [ownedEcho, { ...ownedAnswer, phase: 'commentary' }] }] },
      { label: 'final text from before the echo', turns: [{ ...ownedTurn, items: [ownedAnswer, ownedEcho] }] },
      { label: 'oversized final text', turns: [{ ...ownedTurn, items: [ownedEcho, { ...ownedAnswer, text: 'x'.repeat(65_537) }] }] }
    ])('keeps owned recovery pending with $label', async ({ turns, selected, userItemId }) => {
      const f = await retained();
      await expect(ownedRead(f, turns, selected, userItemId)).resolves.toBeUndefined();
      expect(f.events).toEqual([]);
    });

    it('rejects an owned outcome if the retained owner changes during the read', async () => {
      const f = await retained();
      f.reattach.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      await expect(ownedRead(f, [ownedTurn])).resolves.toBeUndefined();
      expect(f.events).toEqual([]);
    });

    it('rejects an owned outcome if the selected connection closes during the final owner check', async () => {
      const f = await retained();
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      f.reattach.mockResolvedValueOnce(true).mockImplementationOnce(async () => { await held; return true; });
      const result = ownedRead(f, [ownedTurn]);
      await settle();
      expect(f.reattach).toHaveBeenCalledTimes(3);
      f.disconnect();
      release();
      await expect(result).resolves.toBeUndefined();
      expect(f.events).toEqual([{ type: 'exited' }]);
    });

    it.each([
      { method: 'thread/status/changed', params: { status: { type: 'systemError' } } },
      { method: 'thread/status/changed', params: { status: { type: 'notLoaded' } } },
      { method: 'thread/status/changed', params: { status: { type: 'idle' } } },
      { method: 'thread/closed', params: {} }
    ])('publishes immediate private invalidation for a silent selected notice (case %#)', async ({ method, params }) => {
      const f = await retained();
      const correlation = await recoveredCorrelation(f);
      f.incoming({ method, params: { ...params, threadId: 'thread-b' } });
      expect(f.events).toEqual([]);
      expect(correlation.retainedIdle.current()).toBe(true);

      f.incoming({ method, params: { ...params, threadId: 'thread-a' } });
      expect(correlation.retainedIdle.current()).toBe(false);
      expect(f.events).toEqual([{ type: 'native-idle-invalidated', conversationId: 'thread-a' }]);
      expect(f.sent.some(message => message.method === 'turn/start')).toBe(false);
    });

    it.each(['prompt', 'skill'] as const)('blocks a recovered %s if its idle proof expires during preflight', async delivery => {
      const f = await retained();
      const correlation = await recoveredCorrelation(f);
      const result = delivery === 'skill'
        ? f.connection.invokeSkill!('repo-skill', undefined, correlation)
        : f.connection.deliver('new work', correlation);
      // activate a goal while the skill catalog request is unresolved
      if (delivery === 'skill') await settle();
      f.incoming({ method: 'thread/goal/updated', params: { threadId: 'thread-a', goal: { ...goal, status: 'active' } } });
      // even a valid catalog reply cannot revive the earlier idle observation
      if (delivery === 'skill') f.respond('skills/list', { data: [{ cwd: '/repo', errors: [], skills: [{ name: 'repo-skill', enabled: true, path: '/repo/.codex/skills/repo-skill/SKILL.md' }] }] });
      await settle();
      expect(f.sent.some(message => message.method === 'turn/start')).toBe(false);
      expect(correlation.retainedIdle.attempted).not.toHaveBeenCalled();
      await expect(result).resolves.toBe('busy');
    });

    it('marks only the actual wire attempt even when its acknowledgement is malformed', async () => {
      const f = await retained();
      const correlation = await recoveredCorrelation(f);
      await expect(f.connection.deliver('invalid correlation', { ...correlation, clientUserMessageId: '' })).resolves.toBe('refused');
      expect(correlation.retainedIdle.attempted).not.toHaveBeenCalled();
      expect(f.sent.some(message => message.method === 'turn/start')).toBe(false);
      correlation.retainedIdle.attempted.mockImplementation(() => {
        expect(f.sent.some(message => message.method === 'turn/start')).toBe(false);
      });
      const result = f.connection.deliver('new work', correlation);
      await settle();
      expect(correlation.retainedIdle.attempted).toHaveBeenCalledOnce();
      expect(f.request('turn/start').params).toMatchObject({ threadId: 'thread-a', clientUserMessageId: correlation.clientUserMessageId });
      f.respond('turn/start', { turn: { id: null } });
      await expect(result).resolves.toBe('refused');
      expect(correlation.retainedIdle.attempted).toHaveBeenCalledOnce();
    });

    it.each(['final snapshot', 'deltas', 'competing turn', 'incompatible replacement', 'foreign item reuse'] as const)('binds a replayed echo and late answer to the exact managed turn (%s)', async scenario => {
      const f = await retained();
      const correlation = await recoveredCorrelation(f);
      const turn = { id: 'managed-turn', status: 'inProgress', items: [] };
      const scope = { threadId: 'thread-a', turnId: turn.id };
      const echo = { id: 'managed-item', type: 'userMessage', content: [{ type: 'text', text: 'new work' }] };
      const answer = { id: 'managed-answer', type: 'agentMessage', text: 'full answer', phase: 'final_answer' };
      const delivered = f.connection.deliver('new work', correlation);
      await settle();
      f.respond('turn/start', { turn });
      await expect(delivered).resolves.toBe('started');
      f.incoming({ method: 'turn/started', params: { threadId: scope.threadId, turn } });
      f.incoming({ method: 'item/started', params: { ...scope, item: echo } });
      f.incoming({ method: 'item/agentMessage/delta', params: { ...scope, itemId: answer.id, delta: 'full' } });
      f.incoming({ method: 'thread/status/changed', params: { threadId: scope.threadId, status: { type: 'idle' } } });
      expect(f.events).toContainEqual({ type: 'native-thread-status', conversationId: scope.threadId, working: false });

      const successor = { ...turn, id: 'competing-turn' };
      const terminal = { ...turn, status: 'completed' };
      // a competing exact start displaces the old turn as a live settlement target
      if (scenario === 'competing turn') f.incoming({ method: 'turn/started', params: { threadId: scope.threadId, turn: successor } });
      f.incoming({ method: 'item/completed', params: { ...scope, item: echo } });
      f.incoming({ method: 'item/completed', params: { ...scope, turnId: successor.id, item: { ...echo, id: 'other-item' } } });
      f.incoming({ method: 'item/agentMessage/delta', params: { ...scope, itemId: answer.id, delta: ' answer' } });
      // only a complete final snapshot establishes the response item
      if (scenario !== 'deltas') f.incoming({ method: 'item/completed', params: { ...scope, item: answer } });
      f.incoming({ method: 'item/completed', params: { ...scope, turnId: successor.id, item: { ...answer, id: 'other-answer', text: 'other turn' } } });
      f.incoming({ method: 'item/completed', params: { ...scope, threadId: 'thread-b', item: { ...answer, text: 'foreign thread' } } });
      // reused ids cannot preserve stale final content across incompatible replacements
      if (scenario === 'incompatible replacement') f.incoming({ method: 'item/completed', params: { ...scope, item: { id: answer.id, type: 'reasoning', summary: ['replacement'] } } });
      // another turn cannot donate content under a reused item id
      if (scenario === 'foreign item reuse') f.incoming({ method: 'item/completed', params: { ...scope, turnId: successor.id, item: { ...answer, text: 'reused elsewhere' } } });
      f.incoming({ method: 'turn/completed', params: { threadId: 'thread-b', turn: terminal } });
      expect(f.events.filter(event => event.type === 'turn' && event.turn.type === 'settled')).toEqual([]);

      f.incoming({ method: 'turn/completed', params: { threadId: scope.threadId, turn: terminal } });
      f.incoming({ method: 'turn/completed', params: { threadId: scope.threadId, turn: terminal } });
      const exactEcho = { type: 'transcript', nativeTurnId: turn.id, item: { id: echo.id, kind: 'message', role: 'user', text: 'new work' } };
      expect(f.events.filter(event => event.type === 'transcript' && event.item.id === echo.id)).toEqual([exactEcho, exactEcho]);
      expect(f.events).toContainEqual({ ...exactEcho, nativeTurnId: successor.id, item: { ...exactEcho.item, id: 'other-item' } });
      const lateAnswer = scenario === 'final snapshot' || scenario === 'deltas';
      expect(f.events.filter(event => event.type === 'turn' && event.turn.type === 'settled')).toEqual(scenario === 'competing turn' ? [] : [{
        type: 'turn', nativeTurnId: turn.id, turn: { type: 'settled', message: lateAnswer ? answer.text : '' },
        ...(lateAnswer ? { previewAnswer: answer.text } : {}), ...(scenario === 'final snapshot' ? { previewAnswerItemId: answer.id } : {})
      }]);
      expect(f.events.filter(event => event.type === 'native-lifecycle')).toEqual([
        { type: 'native-lifecycle', lifecycle: { type: 'started', conversationId: scope.threadId, turnId: turn.id, clientUserMessageId: correlation.clientUserMessageId, at: expect.any(Number) } },
        { type: 'native-lifecycle', lifecycle: { type: 'settled', conversationId: scope.threadId, turnId: turn.id, outcome: 'done', at: expect.any(Number) } }
      ]);
    });

    it.each([null, goal])('confirms exact idle without emitting a lifecycle event (case %#)', async nativeGoal => {
      const f = await retained();
      const { proof } = await beginRead(f, { goal: nativeGoal });
      f.respond('thread/read', readThread());
      const current = await proof;
      expect(current?.()).toBe(true);
      expect(f.reattach).toHaveBeenCalledTimes(2);
      expect(f.sent).toEqual([
        expect.objectContaining({ method: 'thread/goal/get', params: { threadId: 'thread-a' } }),
        expect.objectContaining({ method: 'thread/read', params: { threadId: 'thread-a', includeTurns: false } })
      ]);
      expect(f.events).toEqual([]);
      f.incoming({ method: 'thread/status/changed', params: { threadId: 'thread-b', status: { type: 'active', activeFlags: [] } } });
      expect(current?.()).toBe(true);
      f.incoming({ method: 'thread/goal/updated', params: { threadId: 'thread-a', goal: { ...goal, status: 'active' } } });
      expect(current?.()).toBe(false);
    });

    it.each([
      readThread({ type: 'active', activeFlags: ['waitingOnUserInput'] }),
      readThread({ type: 'systemError' }),
      readThread({ type: 'notLoaded' }),
      readThread({ type: 'idle', activeFlags: ['waitingOnUserInput'] }),
      { thread: { ...readThread().thread, turns: [{ id: 'unexpected-turn', status: 'inProgress', items: [] }] } },
      readThread({ type: 'idle' }, 'thread-b'),
      readThread({ type: 'idle' }, 'thread-a', '/other')
    ])('requires positive idle and exact selected identity (case %#)', async result => {
      const f = await retained();
      const { proof } = await beginRead(f);
      f.respond('thread/read', result);
      await expect(proof).resolves.toBeUndefined();
    });

    it.each([
      { goal: { ...goal, status: 'active' } }, { goal: { ...goal, threadId: 'thread-b' } }, {}
    ])('does not equate an active or unproved goal to an empty goal (case %#)', async result => {
      const f = await retained();
      const { proof } = await beginRead(f, result);
      await expect(proof).resolves.toBeUndefined();
      expect(f.sent.map(message => message.method)).toEqual(['thread/goal/get']);
    });

    it('requires the requested conversation and current retained owner before any read', async () => {
      const f = await retained();
      await expect(f.connection.confirmIdle!('thread-b')).resolves.toBeUndefined();
      f.reattach.mockResolvedValueOnce(false);
      await expect(f.connection.confirmIdle!('thread-a')).resolves.toBeUndefined();
      expect(f.sent).toEqual([]);
    });

    it('refuses idle readback after intervening activity even when occupancy becomes idle again', async () => {
      const f = await retained();
      const { proof } = await beginRead(f);
      f.incoming({ method: 'thread/status/changed', params: { threadId: 'thread-a', status: { type: 'active', activeFlags: [] } } });
      f.incoming({ method: 'thread/status/changed', params: { threadId: 'thread-a', status: { type: 'idle' } } });
      f.respond('thread/read', readThread());
      await expect(proof).resolves.toBeUndefined();
    });

    it('refuses idle while an exact native question awaits its response', async () => {
      const f = await retained();
      f.incoming({ id: 91, method: 'item/tool/requestUserInput', params: nativeParams });
      await expect(f.connection.confirmIdle!('thread-a')).resolves.toBeUndefined();
      expect(f.sent).toEqual([]);
      expect(f.events).toContainEqual(expect.objectContaining({ type: 'question' }));
    });

    it('preserves an unknown native answer even with idle occupancy', async () => {
      const f = await retained('unknown');
      await expect(f.connection.confirmIdle!('thread-a')).resolves.toBeUndefined();
      expect(f.sent).toEqual([]);
    });

    it('preserves the fence if the native goal read fails', async () => {
      const f = await retained();
      const proof = f.connection.confirmIdle!('thread-a');
      await settle();
      f.incoming({ id: f.request('thread/goal/get').id, error: { code: -32601, message: 'goal read unavailable' } });
      await expect(proof).resolves.toBeUndefined();
      expect(f.sent.map(message => message.method)).toEqual(['thread/goal/get']);
    });

    it('retires a lost read and proves a fresh attempt with its own response', async () => {
      const f = await retained();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { proof: lost } = await beginRead(f);
        const lostId = f.request('thread/read').id;
        await vi.advanceTimersByTimeAsync(10_000);
        await expect(lost).resolves.toBeUndefined();

        const { proof: fresh } = await beginRead(f);
        expect(f.request('thread/read').id).not.toBe(lostId);
        f.incoming({ id: lostId, result: readThread({ type: 'systemError' }) });
        f.respond('thread/read', readThread());
        const current = await fresh;
        expect(current?.()).toBe(true);
        expect(f.events).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // managed delivery holds occupancy until a valid lifecycle notice opens controls
  it('waits for a valid retained turn start before interrupting or steering a managed delivery', async () => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 20, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
    const f = fixture({ stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach: async () => true }, verifyReattachedCapabilities: async () => ({ turnSteer: true }) }, context);
    await settle();
    f.respond('thread/resume', threadResult());
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
    await expect(f.connection.steer?.('an idle steer')).resolves.toBe(false);
    const delivery = f.connection.deliver('normal delivery');
    await settle();
    const turn = { id: 'managed-turn', status: 'inProgress', items: [] };
    f.respond('turn/start', { turn });
    await expect(delivery).resolves.toBe('started');
    await expect(f.connection.deliver('hold another')).resolves.toBe('busy');
    await expect(f.connection.cancel()).resolves.toBeUndefined();
    f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn: { ...turn, status: 'completed' } } });
    await expect(f.connection.steer?.('unproved target')).resolves.toBe(false);
    expect(f.sent.filter(message => message.method?.startsWith('turn/')).map(message => message.method)).toEqual(['turn/start']);

    f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn } });
    expect(f.events.filter(event => event.type === 'turn')).toEqual([
      { type: 'turn', turn: { type: 'started' } }, { type: 'turn', nativeTurnId: turn.id, turn: { type: 'started' } }
    ]);
    const steered = f.connection.steer?.('exact steer');
    await settle();
    expect(f.request('turn/steer').params).toMatchObject({ expectedTurnId: turn.id });
    f.respond('turn/steer', {});
    await expect(steered).resolves.toBe(true);

    const stale = f.connection.steer?.('lost target');
    const staleInterrupt = f.connection.cancel();
    f.incoming({ method: 'thread/status/changed', params: { threadId: 'thread-a', status: { type: 'idle' } } });
    f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn: { ...turn, id: 'replacement-turn' } } });
    await expect(stale).resolves.toBe(false);
    await expect(staleInterrupt).resolves.toBeUndefined();
    expect(f.sent.filter(message => message.method?.startsWith('turn/')).map(message => message.method)).toEqual(['turn/start', 'turn/steer']);
    const replacement = f.connection.steer?.('explicit successor');
    await settle();
    expect(f.request('turn/steer').params).toMatchObject({ expectedTurnId: 'replacement-turn' });
    f.respond('turn/steer', {});
    await expect(replacement).resolves.toBe(true);
  });

  // an unavailable terminal waits for the same managed start correlation as settlement
  it.each([false, true])('publishes a correlated managed start before its unavailable terminal (journal held=%s)', async held => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 20, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
    let release!: () => void;
    const journal = new Promise<void>(resolve => { release = resolve; });
    const onNativeResolution = vi.fn(() => journal);
    const f = fixture({ stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach: async () => true },
      onNativeResume: async () => 'unknown', onNativeResolution }, context);
    await settle();
    f.respond('thread/resume', threadResult());
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
    const delivery = f.connection.deliver('managed prompt', { clientUserMessageId: 'calendar-prompt' });
    await settle();
    expect(f.request('turn/start').params).toMatchObject({ clientUserMessageId: 'calendar-prompt' });
    const turn = { id: 'managed-turn', status: 'inProgress', items: [] };
    const availability = () => f.events.filter(event => event.type === 'native-lifecycle' || event.type === 'native-lifecycle-unavailable');
    f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn } });
    if (held) {
      f.incoming({ id: 96, method: 'item/tool/requestUserInput', params: { ...nativeParams, turnId: turn.id } });
      f.incoming({ method: 'serverRequest/resolved', params: { threadId: 'thread-a', requestId: 96 } });
    }
    f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { ...turn, status: 'completed' } } });
    expect(availability()).toEqual([]);
    f.respond('turn/start', { turn });
    await expect(delivery).resolves.toBe('started');
    if (held) {
      expect(onNativeResolution).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ turnId: turn.id, requestId: 96 }));
      f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn: { ...turn, id: 'successor-turn' } } });
      expect(availability()).toEqual([]);
      release();
      await settle();
      await expect(f.connection.deliver('keep the successor occupied')).resolves.toBe('busy');
    }
    expect(availability()).toEqual([
      { type: 'native-lifecycle', lifecycle: { type: 'started', conversationId: 'thread-a', turnId: turn.id, clientUserMessageId: 'calendar-prompt', at: expect.any(Number) } },
      ...(held ? ['question-opened', 'question-resolved'].map(type => ({ type: 'native-lifecycle', lifecycle: { type, conversationId: 'thread-a', turnId: turn.id, requestId: 96, itemId: nativeParams.itemId, at: expect.any(Number) } })) : []),
      { type: 'native-lifecycle-unavailable', conversationId: 'thread-a', turnId: turn.id, reason: 'retained-terminal-without-question-proof' }
    ]);
  });

  // a retained callback can follow the resume response after its original frame rotates out
  it('reconciles the exact post-response pending callback before making the question available', async () => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 20, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
    const onNativeResume = vi.fn(async () => 'unanswered' as const);
    const f = fixture({ stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach: async () => true }, onNativeResume }, context);
    await settle();
    f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: ['waitingOnUserInput'] }, [{ id: 'turn-a', status: 'inProgress', items: [] }]));
    await settle();
    expect(onNativeResume).not.toHaveBeenCalled();
    expect(f.events.filter(event => event.type === 'history' || event.type === 'question')).toEqual([]);
    f.incoming({ method: 'serverRequest/resolved', params: { threadId: 'thread-a', requestId: 89 } });
    f.incoming({ method: 'serverRequest/resolved', params: { threadId: 'thread-b', requestId: 88 } });
    f.incoming({ id: 92, method: 'item/tool/requestUserInput', params: nativeParams });
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
    expect(onNativeResume).toHaveBeenCalledExactlyOnceWith('thread-a', expect.objectContaining({ requestId: 92, turnId: 'turn-a' }), [89]);
    expect(f.events.find(event => event.type === 'history')).toMatchObject({ nativeDisplayOnly: true, activePrompt: true });
    expect(f.events.filter(event => event.type === 'question')).toHaveLength(1);
    await expect(f.connection.cancel()).resolves.toBeUndefined();
    expect(f.sent.filter(message => message.method?.startsWith('turn/'))).toEqual([]);
  });

  // a checked older resolution cannot hide another request's unknown answer
  it('keeps the retained unknown warning until the exact callback resolves', async () => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 20, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
    const pending = { id: 92, method: 'item/tool/requestUserInput', params: nativeParams };
    const onNativeResume = vi.fn<NonNullable<CodexAgentClientOptions['onNativeResume']>>()
      .mockResolvedValueOnce('unknown').mockResolvedValueOnce('unknown').mockResolvedValueOnce('none');
    const onNativeResolutionRequest = vi.fn(async () => true);
    const onNativeResolution = vi.fn(async () => {});
    const authorizeNativeAnswer = vi.fn(async () => true);
    const f = fixture({ stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach: async () => true }, onNativeResume, onNativeResolutionRequest, onNativeResolution, authorizeNativeAnswer }, context);
    const resolve = (requestId: number): void => f.incoming({ method: 'serverRequest/resolved', params: { threadId: 'thread-a', requestId } });
    const warning = () => f.events.filter(event => event.type === 'status' && event.key === 'native-answer-recovery');
    await settle();
    f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: ['waitingOnUserInput'] }, [{ id: 'turn-a', status: 'inProgress', items: [] }]));
    resolve(89);
    f.incoming(pending);
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
    expect(onNativeResume).toHaveBeenCalledExactlyOnceWith('thread-a', expect.objectContaining({ requestId: pending.id }), [89]);
    expect(onNativeResolutionRequest).not.toHaveBeenCalled();
    resolve(90);
    await settle();
    expect(onNativeResolutionRequest).toHaveBeenCalledExactlyOnceWith('thread-a', 90);
    expect(warning()).toEqual([expect.objectContaining({ text: expect.stringContaining('outcome unknown') })]);
    expect(f.events.filter(event => event.type === 'question')).toEqual([]);
    await expect(f.connection.answerNative?.(codexQuestionId(pending as never)!, { color: 'Green', note: 'no resend' }, true)).resolves.toBe(false);
    expect(authorizeNativeAnswer).not.toHaveBeenCalled();
    resolve(pending.id);
    await settle();
    expect(onNativeResolution).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestId: pending.id }));
    expect(warning().at(-1)).toEqual({ type: 'status', key: 'native-answer-recovery' });
  });

  // a real journal can report another operation unknown while B remains unanswered
  it.each(['B first', 'A first'] as const)('rechecks a real retained answer journal after resolution (%s)', async order => {
    const root = await mkdtemp(join(tmpdir(), 'rac-retained-answer-'));
    try {
      const journal = new NativeAnswerJournal(root);
      const proof = { kind: 'omx' as const, processLaunchGeneration: 'a'.repeat(64), processProofId: 'proof_0123456789abcdef01234567', contextClass: 'b'.repeat(64), admittedAt: new Date().toISOString() };
      const binding = bindNativeAnswerJournal(journal, proof, { pid: 123, startTime: '456' });
      const previousAnswer = { kind: 'omx' as const, questionId: 'previous-question', threadId: 'thread-a', turnId: 'old-turn', itemId: 'old-item', method: 'item/tool/requestUserInput', requestId: 91, questionIds: ['color', 'note'] };
      const submitted = vi.fn();
      await expect(binding.authorizeNativeAnswer(previousAnswer, { color: { answers: ['Green'] }, note: { answers: ['fixture'] } }, submitted, true)).resolves.toBe(true);
      const onNativeResume = vi.fn(binding.onNativeResume);
      const context: ClientContext = { cwd: '/repo', attached: { dropped: 20, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
      const pending = { id: 92, method: 'item/tool/requestUserInput', params: nativeParams };
      const f = fixture({ ...binding, onNativeResume, stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach: async () => true } }, context);
      const clear = { type: 'status', key: 'native-answer-recovery' };
      const resolve = (requestId: number): void => f.incoming({ method: 'serverRequest/resolved', params: { threadId: 'thread-a', requestId } });
      await settle();
      f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: ['waitingOnUserInput'] }, [{ id: 'turn-a', status: 'inProgress', items: [] }]));
      f.incoming(pending);
      await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
      expect((await journal.list())[0]?.state).toBe('unknown');
      expect(f.events.filter(event => event.type === 'question')).toEqual([]);
      expect(f.events).not.toContainEqual(clear);
      if (order === 'B first') {
        resolve(pending.id);
        await vi.waitFor(() => expect(onNativeResume).toHaveBeenCalledTimes(2));
        await expect(onNativeResume.mock.results[1]?.value).resolves.toBe('unknown');
        expect((await journal.list())[0]?.state).toBe('unknown');
        expect(f.events).not.toContainEqual(clear);
      }
      resolve(previousAnswer.requestId);
      await vi.waitFor(() => expect(f.events).toContainEqual(clear));
      expect((await journal.list())[0]?.state).toBe('resolved');
      expect(f.events.filter(event => event.type === 'question')).toHaveLength(order === 'A first' ? 1 : 0);
      expect(submitted).toHaveBeenCalledOnce();
      expect(f.sent.filter(message => message.method === undefined)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // a queued historical terminal and a rotated orphan cannot prove calendar completion
  it('invalidates retained terminal claims lacking exact calendar evidence', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-retained-orphan-terminal-'));
    try {
      const journal = new NativeAnswerJournal(root);
      const proof = { kind: 'omx' as const, processLaunchGeneration: 'a'.repeat(64), processProofId: 'proof_0123456789abcdef01234567', contextClass: 'b'.repeat(64), admittedAt: new Date().toISOString() };
      const binding = bindNativeAnswerJournal(journal, proof, { pid: 123, startTime: '456' });
      const orphan = { kind: 'omx' as const, questionId: 'missing-callback', threadId: 'thread-a', turnId: 'turn-a', itemId: 'item-a', method: 'item/tool/requestUserInput', requestId: 91, questionIds: ['color', 'note'] };
      await expect(binding.authorizeNativeAnswer(orphan, { color: { answers: ['Green'] }, note: { answers: ['fixture'] } }, vi.fn(), true)).resolves.toBe(true);
      let release!: () => void;
      let releaseHistorical!: () => void;
      const closure = new Promise<void>(resolve => { release = resolve; });
      const historicalClosure = new Promise<void>(resolve => { releaseHistorical = resolve; });
      const onNativeResolutionRequest = vi.fn(async (threadId: string, requestId: string | number) => {
        await closure;
        return await binding.onNativeResolutionRequest(threadId, requestId);
      });
      const onNativeResolution = vi.fn(async () => { await historicalClosure; });
      const context: ClientContext = { cwd: '/repo', attached: { dropped: 20, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
      const terminal = (id: string) => ({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id, status: 'completed', items: [] } } });
      const resolved = (requestId: number) => ({ method: 'serverRequest/resolved', params: { threadId: 'thread-a', requestId } });
      const f = fixture({ ...binding, onNativeResolutionRequest, onNativeResolution, stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach: async () => true } },
        context, [{ id: 90, method: 'item/tool/requestUserInput', params: { ...nativeParams, turnId: 'historical-turn' } }, resolved(90), terminal('historical-turn')]);
      const start = (id: string): void => f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn: { id, status: 'inProgress', items: [] } } });
      await settle();
      f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: [] }, [{ id: orphan.turnId, status: 'inProgress', items: [] }]));
      await settle();
      expect(onNativeResolution).toHaveBeenCalledOnce();
      expect(f.events.filter(event => event.type === 'native-lifecycle-unavailable')).toEqual([]);
      releaseHistorical();
      await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
      start(orphan.turnId);
      f.incoming(terminal(orphan.turnId));
      f.incoming({ method: 'thread/status/changed', params: { threadId: 'thread-a', status: { type: 'idle' } } });
      f.incoming(resolved(orphan.requestId));
      start('turn-b');
      await expect(f.connection.deliver('keep B occupied')).resolves.toBe('busy');
      expect(onNativeResolutionRequest).toHaveBeenCalledExactlyOnceWith('thread-a', orphan.requestId);
      expect((await journal.list())[0]?.state).toBe('unknown');
      expect(f.events.filter(event => event.type === 'native-lifecycle-unavailable')).toEqual([
        { type: 'native-lifecycle-unavailable', conversationId: 'thread-a', turnId: 'historical-turn', reason: 'reattach-terminal-without-timestamp' },
        { type: 'native-lifecycle-unavailable', conversationId: 'thread-a', turnId: orphan.turnId, reason: 'retained-terminal-without-question-proof' }
      ]);
      expect(f.events.filter(event => event.type === 'native-lifecycle' && event.lifecycle.type === 'settled')).toEqual([]);
      release();
      await vi.waitFor(() => expect(f.events).toContainEqual({ type: 'status', key: 'native-answer-recovery' }));
      expect((await journal.list())[0]?.state).toBe('resolved');
      expect(f.events.filter(event => event.type === 'native-lifecycle' && event.lifecycle.type === 'settled')).toEqual([]);
      f.incoming(terminal('unobserved-turn'));
      expect(f.events).toContainEqual({ type: 'native-lifecycle-unavailable', conversationId: 'thread-a', turnId: 'unobserved-turn', reason: 'retained-terminal-without-question-proof' });
      await expect(f.connection.deliver('B remains occupied')).resolves.toBe('busy');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // a second callback cannot settle calendar while a same-turn orphan is unknown
  it('preserves an unavailable retained terminal across known same-turn callback closure', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-retained-mixed-terminal-'));
    try {
      const journal = new NativeAnswerJournal(root);
      const proof = { kind: 'omx' as const, processLaunchGeneration: 'a'.repeat(64), processProofId: 'proof_0123456789abcdef01234567', contextClass: 'b'.repeat(64), admittedAt: new Date().toISOString() };
      const binding = bindNativeAnswerJournal(journal, proof, { pid: 123, startTime: '456' });
      const orphan = { kind: 'omx' as const, questionId: 'missing-callback', threadId: 'thread-a', turnId: 'turn-a', itemId: 'old-item', method: 'item/tool/requestUserInput', requestId: 91, questionIds: ['color', 'note'] };
      await expect(binding.authorizeNativeAnswer(orphan, { color: { answers: ['Green'] }, note: { answers: ['fixture'] } }, vi.fn(), true)).resolves.toBe(true);
      let release!: () => void;
      const closure = new Promise<void>(resolve => { release = resolve; });
      const onNativeResolution = vi.fn<NonNullable<CodexAgentClientOptions['onNativeResolution']>>(async identity => {
        await closure;
        await binding.onNativeResolution(identity);
      });
      const context: ClientContext = { cwd: '/repo', attached: { dropped: 20, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
      const current = { id: 92, method: 'item/tool/requestUserInput', params: nativeParams };
      const f = fixture({ ...binding, onNativeResolution, stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach: async () => true } }, context, [current]);
      const start = (id: string): void => f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn: { id, status: 'inProgress', items: [] } } });
      const resolve = (requestId: number): void => f.incoming({ method: 'serverRequest/resolved', params: { threadId: 'thread-a', requestId } });
      const unavailable = { type: 'native-lifecycle-unavailable', conversationId: 'thread-a', turnId: orphan.turnId, reason: 'retained-terminal-without-question-proof' };
      const cleared = { type: 'status', key: 'native-answer-recovery' };
      await settle();
      f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: ['waitingOnUserInput'] }, [{ id: orphan.turnId, status: 'inProgress', items: [] }]));
      await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
      expect((await journal.list())[0]?.state).toBe('unknown');
      start(orphan.turnId);
      f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: orphan.turnId, status: 'completed', items: [] } } });
      f.incoming({ method: 'thread/status/changed', params: { threadId: 'thread-a', status: { type: 'idle' } } });
      resolve(current.id);
      start('turn-b');
      await expect(f.connection.deliver('hold for B')).resolves.toBe('busy');
      expect(f.events).not.toContainEqual(unavailable);
      release();
      await vi.waitFor(() => expect(f.events).toContainEqual(unavailable));
      const receipt = f.events.findIndex(event => event.type === 'native-lifecycle' && event.lifecycle.type === 'question-resolved' && event.lifecycle.requestId === current.id);
      const invalidated = f.events.findIndex(event => event.type === 'native-lifecycle-unavailable' && event.turnId === orphan.turnId);
      expect(receipt).toBeGreaterThanOrEqual(0);
      expect(invalidated).toBeGreaterThan(receipt);
      expect((await journal.list())[0]?.state).toBe('unknown');
      expect(f.events).not.toContainEqual(cleared);
      resolve(orphan.requestId);
      await vi.waitFor(() => expect(f.events).toContainEqual(cleared));
      expect(f.events.filter(event => event.type === 'native-lifecycle' && event.lifecycle.type === 'settled')).toEqual([]);
      await expect(f.connection.deliver('B remains occupied')).resolves.toBe('busy');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // a generic recovery warning clears only when the same thread journal has no uncertainty
  it('rechecks the retained journal before clearing a warning without a known request', async () => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 20, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
    const onNativeResume = vi.fn<NonNullable<CodexAgentClientOptions['onNativeResume']>>()
      .mockResolvedValueOnce('unknown').mockResolvedValueOnce('unknown').mockResolvedValueOnce('none');
    const f = fixture({ stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach: async () => true }, onNativeResume, onNativeResolutionRequest: async () => true }, context);
    const clear = { type: 'status', key: 'native-answer-recovery' };
    await settle();
    f.respond('thread/resume', threadResult());
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
    f.incoming({ method: 'serverRequest/resolved', params: { threadId: 'thread-a', requestId: 89 } });
    await settle();
    expect(f.events).not.toContainEqual(clear);
    f.incoming({ method: 'serverRequest/resolved', params: { threadId: 'thread-a', requestId: 92 } });
    await settle();
    expect(onNativeResume.mock.calls).toEqual(Array.from({ length: 3 }, () => ['thread-a', undefined, []]));
    expect(f.events).toContainEqual(clear);
  });

  // a callback after the reply still needs the exact unresolved waiting identity
  it.each(['different turn', 'different wait kind', 'already resolved'] as const)('refuses a post-response retained callback with %s', async scenario => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 20, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
    const onNativeResume = vi.fn(async () => 'unanswered' as const);
    const f = fixture({ stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach: async () => true }, onNativeResume }, context);
    await settle();
    const flag = scenario === 'different wait kind' ? 'waitingOnApproval' : 'waitingOnUserInput';
    f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: [flag] }, [{ id: 'turn-a', status: 'inProgress', items: [] }]));
    if (scenario === 'already resolved') f.incoming({ method: 'serverRequest/resolved', params: { threadId: 'thread-a', requestId: 94 } });
    const turnId = scenario === 'different turn' ? 'turn-other' : 'turn-a';
    f.incoming({ id: 94, method: 'item/tool/requestUserInput', params: { ...nativeParams, turnId } });
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(false);
    expect(onNativeResume).not.toHaveBeenCalled();
    expect(f.events.filter(event => event.type === 'question' || event.type === 'history')).toEqual([]);
  });

  // retained idle waits for exact journal closure and can be superseded by activity
  it.each([false, true])('rechecks retained idle after durable callback closure (new activity=%s)', async superseded => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 20, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
    let releaseResolution!: () => void;
    const resolutionJournal = new Promise<void>(resolve => { releaseResolution = resolve; });
    const onNativeResolution = vi.fn(() => resolutionJournal);
    const f = fixture({ stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach: async () => true }, onNativeResume: async () => 'unanswered', onNativeResolution },
      context, [{ id: 93, method: 'item/tool/requestUserInput', params: nativeParams }]);
    await settle();
    f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: ['waitingOnUserInput'] }, [{ id: 'turn-a', status: 'inProgress', items: [] }]));
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
    f.incoming({ method: 'serverRequest/resolved', params: { threadId: 'thread-a', requestId: 93 } });
    f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'turn-a', status: 'completed', items: [] } } });
    f.incoming({ method: 'thread/status/changed', params: { threadId: 'thread-a', status: { type: 'idle' } } });
    if (superseded) f.incoming({ method: 'thread/status/changed', params: { threadId: 'thread-a', status: { type: 'active' } } });
    await expect(f.connection.deliver('wait for the journal')).resolves.toBe('busy');
    expect(f.events.filter(event => event.type === 'native-thread-status').map(event => event.working)).toEqual([true]);
    releaseResolution();
    await settle();
    expect(onNativeResolution).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestId: 93 }));
    expect(f.events.filter(event => event.type === 'native-thread-status').map(event => event.working)).toEqual(superseded ? [true] : [true, false]);
    expect(f.events.filter(event => event.type === 'turn')).toEqual([]);
    expect(f.events.filter(event => event.type === 'question-closed')).toHaveLength(1);
  });

  // a known settlement cannot release public idle ahead of the durable callback
  it.each([
    { scenario: 'A settles', terminalFirst: false },
    { scenario: 'new active status', terminalFirst: false },
    { scenario: 'B starts', terminalFirst: false },
    { scenario: 'A settles', terminalFirst: true },
    { scenario: 'new active status', terminalFirst: true },
    { scenario: 'B starts', terminalFirst: true }
  ] as const)('orders retained settlement after journal closure ($scenario, terminal first=$terminalFirst)', async ({ scenario, terminalFirst }) => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 20, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
    let release!: () => void;
    const resolutionJournal = new Promise<void>(resolve => { release = resolve; });
    const onNativeResolution = vi.fn(() => resolutionJournal);
    const f = fixture({ stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach: async () => true }, onNativeResume: async () => 'unanswered', onNativeResolution },
      context, [{ id: 93, method: 'item/tool/requestUserInput', params: nativeParams }]);
    const start = (id: string): void => f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn: { id, status: 'inProgress', items: [] } } });
    await settle();
    f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: ['waitingOnUserInput'] }, [{ id: 'turn-a', status: 'inProgress', items: [] }]));
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
    start('turn-a');
    const resolution = { method: 'serverRequest/resolved', params: { threadId: 'thread-a', requestId: 93 } };
    if (!terminalFirst) f.incoming(resolution);
    f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'turn-a', status: 'completed', items: [] } } });
    f.incoming({ method: 'thread/status/changed', params: { threadId: 'thread-a', status: { type: 'idle' } } });
    if (terminalFirst) {
      expect(f.events.some(event => event.type === 'native-lifecycle' && event.lifecycle.type === 'settled')).toBe(false);
      await expect(f.connection.deliver('wait for resolution')).resolves.toBe('busy');
      f.incoming(resolution);
    }
    if (scenario === 'new active status') f.incoming({ method: 'thread/status/changed', params: { threadId: 'thread-a', status: { type: 'active' } } });
    if (scenario === 'B starts') {
      start('turn-b');
      f.incoming({ id: 95, method: 'item/tool/requestUserInput', params: { ...nativeParams, turnId: 'turn-b', itemId: 'item-b' } });
    }
    await expect(f.connection.deliver('wait for durable closure')).resolves.toBe('busy');
    expect(f.events.some(event => event.type === 'turn' && event.turn.type === 'settled' || event.type === 'native-thread-status' && !event.working)).toBe(false);
    expect(f.events.filter(event => event.type === 'question')).toHaveLength(1);
    release();
    await settle();
    const resolved = f.events.findIndex(event => event.type === 'native-lifecycle' && event.lifecycle.type === 'question-resolved');
    const settled = f.events.findIndex(event => event.type === 'native-lifecycle' && event.lifecycle.type === 'settled');
    const terminal = f.events.findIndex(event => event.type === 'turn' && event.nativeTurnId === 'turn-a' && event.turn.type === 'settled');
    expect(resolved).toBeGreaterThan(-1);
    expect(settled).toBeGreaterThan(resolved);
    if (scenario === 'A settles') {
      expect(terminal).toBeGreaterThan(settled);
      const delivery = f.connection.deliver('next delivery');
      await settle();
      f.respond('turn/start', { turn: { id: 'turn-next' } });
      await expect(delivery).resolves.toBe('started');
    } else {
      expect(terminal).toBe(-1);
      await expect(f.connection.deliver('still occupied')).resolves.toBe('busy');
    }
    if (scenario === 'B starts') expect(f.events.findIndex(event => event.type === 'native-lifecycle' && event.lifecycle.type === 'question-opened' && event.lifecycle.turnId === 'turn-b')).toBeGreaterThan(settled);
  });

  // an exact delta can extend a proven history prefix but cannot rehabilitate mixed text
  it.each(['missing turn', 'invalid turn', 'full repair'] as const)('uses only a proven assistant prefix for a retained answer (%s)', async scenario => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 20, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
    const f = fixture({ stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach: async () => true }, onNativeResume: async () => 'none' }, context);
    const turn = { id: 'turn-b', status: 'inProgress', items: [{ id: 'reply', type: 'agentMessage', text: 'rotated prefix' }] };
    const delta = (text: string): void => f.incoming({ method: 'item/agentMessage/delta', params: { threadId: 'thread-a', turnId: turn.id, itemId: 'reply', delta: text } });
    const item = (text: string, turnId?: string): void => f.incoming({ method: 'item/completed', params: { threadId: 'thread-a', turnId, item: { id: 'reply', type: 'agentMessage', text } } });
    await settle();
    f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: [] }, [turn]));
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
    f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn } });
    delta(' plus exact delta');
    const transcript = () => f.events.filter(event => event.type === 'transcript' && event.item.id === 'reply');
    expect(transcript().at(-1)).toMatchObject({ nativeTurnId: turn.id, item: { text: 'rotated prefix plus exact delta' } });
    item('unproved replacement', scenario === 'invalid turn' ? '\u0000bad' : undefined);
    delta(' plus exact suffix');
    expect(transcript().at(-1)).toEqual({ type: 'transcript', item: { id: 'reply', kind: 'message', role: 'assistant', text: 'unproved replacement plus exact suffix' } });
    if (scenario === 'full repair') {
      item('proven repair', turn.id);
      delta(' with suffix');
      expect(transcript().at(-1)).toMatchObject({ nativeTurnId: turn.id, item: { text: 'proven repair with suffix' } });
    }
    f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { ...turn, status: 'completed' } } });
    expect(f.events.filter(event => event.type === 'turn').at(-1)).toEqual(scenario === 'full repair'
      ? { type: 'turn', nativeTurnId: turn.id, turn: { type: 'settled', message: 'proven repair with suffix' }, previewAnswer: 'proven repair with suffix' }
      : { type: 'turn', nativeTurnId: turn.id, turn: { type: 'settled', message: '' } });
  });

  // only an unchanged completed final assistant item proves a response source
  it.each([
    { label: 'commentary', method: 'item/completed', phase: 'commentary', suggest: false },
    { label: 'unknown phase', method: 'item/completed', suggest: false },
    { label: 'unfinished final item', method: 'item/started', phase: 'final_answer', suggest: false },
    { label: 'unfinished delta', suffix: 'streamed text', suggest: false },
    { label: 'changed final item', method: 'item/completed', phase: 'final_answer', suffix: ' changed', suggest: false },
    { label: 'replaced final item', method: 'item/completed', phase: 'final_answer', replacement: 'replaced answer', suggest: false },
    { label: 'empty final replacement', method: 'item/completed', phase: 'final_answer', replacement: '', suggest: false },
    { label: 'valid final after empty replacement', method: 'item/completed', phase: 'final_answer', replacement: '', restored: 'restored final answer', suggest: true },
    { label: 'completed final item', method: 'item/completed', phase: 'final_answer', suggest: true },
    { label: 'completed final with no-op delta', method: 'item/completed', phase: 'final_answer', suffix: '', suggest: true }
  ])('separates retained preview text from suggestion evidence ($label)', async ({ method, phase, suggest, suffix, replacement, restored }) => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 20, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
    const f = fixture({ stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach: async () => true }, onNativeResume: async () => 'none' }, context);
    const turn = { id: 'turn-b', status: 'inProgress', items: [] };
    const item = { id: 'response-b', type: 'agentMessage', text: 'native answer', phase };
    const scope = { threadId: 'thread-a', turnId: turn.id };
    await settle();
    f.respond('thread/resume', threadResult());
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
    f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn } });
    f.incoming({ method: 'item/started', params: { ...scope, item: { id: 'prompt-b', type: 'userMessage', content: [{ type: 'text', text: 'fresh prompt' }] } } });
    if (method !== undefined) f.incoming({ method, params: { ...scope, item } });
    if (suffix !== undefined) f.incoming({ method: 'item/agentMessage/delta', params: { ...scope, itemId: item.id, delta: suffix } });
    if (replacement !== undefined) f.incoming({ method: 'item/started', params: { ...scope, item: { ...item, text: replacement } } });
    if (restored !== undefined) f.incoming({ method: 'item/completed', params: { ...scope, item: { ...item, text: restored, phase: 'final_answer' } } });
    f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { ...turn, status: 'completed' } } });
    const answer = restored ?? (replacement || `${method === undefined ? '' : item.text}${suffix ?? ''}`);
    expect(f.events.filter(event => event.type === 'turn').at(-1)).toEqual({
      type: 'turn', nativeTurnId: turn.id, turn: { type: 'settled', message: answer }, previewAnswer: answer,
      ...(suggest ? { previewAnswerItemId: item.id } : {})
    });
  });

  // an update after native terminal revokes held or published response identity
  it.each([
    { label: 'held empty', held: true, text: '' },
    { label: 'held malformed', held: true, text: null },
    { label: 'held same-text commentary', held: true, text: 'final preview', phase: 'commentary' },
    { label: 'held same-text unfinished item', held: true, text: 'final preview', method: 'item/started', phase: 'final_answer' },
    { label: 'held changed final', held: true, text: 'changed preview', phase: 'final_answer' },
    { label: 'held late delta', held: true, suffix: ' changed' },
    { label: 'published empty', held: false, text: '' },
    { label: 'published same-text unknown phase', held: false, text: 'final preview' }
  ])('revokes retained finality after terminal ($label)', async ({ held, text, phase, method, suffix }) => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 20, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
    let release!: () => void;
    const resolutionJournal = new Promise<void>(resolve => { release = resolve; });
    const f = fixture({ stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach: async () => true },
      onNativeResume: async () => held ? 'unanswered' : 'none', onNativeResolution: () => resolutionJournal },
    context, held ? [{ id: 93, method: 'item/tool/requestUserInput', params: nativeParams }] : []);
    const scope = { threadId: 'thread-a', turnId: 'turn-a' };
    const final = { id: 'response-a', type: 'agentMessage', phase: 'final_answer', text: 'final preview' };
    const turn = { id: scope.turnId, status: 'inProgress', items: [] };
    await settle();
    f.respond('thread/resume', held ? threadResult('thread-a', { type: 'active', activeFlags: ['waitingOnUserInput'] }, [turn]) : threadResult());
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
    f.incoming({ method: 'turn/started', params: { threadId: scope.threadId, turn } });
    f.incoming({ method: 'item/completed', params: { ...scope, item: final } });
    if (held) f.incoming({ method: 'serverRequest/resolved', params: { threadId: scope.threadId, requestId: 93 } });
    f.incoming({ method: 'turn/completed', params: { threadId: scope.threadId, turn: { ...turn, status: 'completed' } } });
    const published = () => f.events.filter(event => event.type === 'turn' && event.turn.type === 'settled');
    if (held) expect(published()).toEqual([]);
    else expect(published()).toEqual([expect.objectContaining({ previewAnswerItemId: final.id })]);
    if (suffix === undefined) f.incoming({ method: method ?? 'item/completed', params: { ...scope, item: { ...final, text, phase } } });
    else f.incoming({ method: 'item/agentMessage/delta', params: { ...scope, itemId: final.id, delta: suffix } });
    expect(f.events.filter(event => event.type === 'native-response-unavailable')).toEqual([
      { type: 'native-response-unavailable', conversationId: scope.threadId, turnId: scope.turnId, itemId: final.id }
    ]);
    release();
    await settle();
    if (held) expect(published()).toEqual([{ type: 'turn', nativeTurnId: scope.turnId, turn: { type: 'settled', message: final.text }, previewAnswer: final.text }]);
    else expect(published()).toEqual([expect.objectContaining({ previewAnswerItemId: final.id })]);
  });

  // a retained command delta needs the same proof for its visible output prefix
  it('keeps an unattributed command prefix out of a retained active preview', async () => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 20, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
    const f = fixture({ stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach: async () => true }, onNativeResume: async () => 'none' }, context);
    const command = { id: 'command-b', type: 'commandExecution', command: 'fixture', status: 'inProgress', aggregatedOutput: 'proven command prefix' };
    const turn = { id: 'turn-b', status: 'inProgress', items: [command] };
    const delta = (): void => f.incoming({ method: 'item/commandExecution/outputDelta', params: { threadId: 'thread-a', turnId: turn.id, itemId: command.id, delta: ' plus suffix' } });
    const output = () => f.events.filter(event => event.type === 'transcript' && event.item.id === command.id).at(-1);
    await settle();
    f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: [] }, [turn]));
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
    f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn } });
    delta();
    expect(output()).toMatchObject({ nativeTurnId: turn.id, item: { output: 'proven command prefix plus suffix' } });
    f.incoming({ method: 'item/started', params: { threadId: 'thread-a', item: { ...command, aggregatedOutput: 'unproved command prefix' } } });
    delta();
    expect(output()).toMatchObject({ item: { output: 'unproved command prefix plus suffix' } });
    expect(output()).not.toHaveProperty('nativeTurnId');
  });

  // late assistant output updates its transcript but cannot become a successor's answer
  it('keeps a late retained item and delta out of another turn settlement', async () => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 20, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
    const f = fixture({ stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach: async () => true }, onNativeResume: async () => 'none' }, context);
    await settle();
    f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: [] }, [{ id: 'turn-a', status: 'inProgress', items: [] }]));
    f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'turn-a', status: 'completed', items: [] } } });
    f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn: { id: 'turn-b', status: 'inProgress', items: [] } } });
    f.incoming({ method: 'item/completed', params: { threadId: 'thread-a', turnId: 'turn-a', item: { id: 'late-item', type: 'agentMessage', text: 'old answer' } } });
    f.incoming({ method: 'item/agentMessage/delta', params: { threadId: 'thread-a', turnId: 'turn-a', itemId: 'late-item', delta: ' only' } });
    f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'turn-b', status: 'completed', items: [] } } });
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
    expect(f.events.filter(event => event.type === 'transcript' && event.item.id === 'late-item')).toEqual(['old answer', 'old answer only'].map(text => ({ type: 'transcript', nativeTurnId: 'turn-a', item: { id: 'late-item', kind: 'message', role: 'assistant', text } })));
    expect(f.events.filter(event => event.type === 'turn')).toEqual([{ type: 'turn', nativeTurnId: 'turn-b', turn: { type: 'started' } }, { type: 'turn', nativeTurnId: 'turn-b', turn: { type: 'settled', message: '' } }]);
  });

  // a successor callback behind the resume reply carries only its own question authority
  it('reconciles a stale snapshot callback before publishing its post-response successor', async () => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 20, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
    let release!: () => void;
    let releaseResolution!: () => void;
    const resumeJournal = new Promise<void>(resolve => { release = resolve; });
    const resolutionJournal = new Promise<void>(resolve => { releaseResolution = resolve; });
    const onNativeResume = vi.fn(async () => { await resumeJournal; return 'unanswered' as const; });
    const onNativeResolution = vi.fn(() => resolutionJournal);
    const old = { id: 90, method: 'item/tool/requestUserInput', params: nativeParams };
    const successor = { id: 91, method: old.method, params: { ...nativeParams, turnId: 'turn-b', itemId: 'item-b' } };
    const f = fixture({
      stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach: async () => true },
      verifyReattachedCapabilities: async () => ({ turnSteer: true }),
      onNativeResume, onNativeResolution
    }, context, [old]);
    await settle();
    f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: ['waitingOnUserInput'] },
      [{ id: 'turn-a', status: 'inProgress', items: [] }]));
    await settle();
    expect(onNativeResume).toHaveBeenCalledExactlyOnceWith('thread-a', expect.objectContaining({ requestId: old.id }), []);
    f.incoming({ method: 'serverRequest/resolved', params: { threadId: 'thread-a', requestId: old.id } });
    f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'turn-a', status: 'completed', items: [] } } });
    f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn: { id: 'turn-b', status: 'inProgress', items: [] } } });
    f.incoming(successor);
    expect(f.events.filter(event => event.type === 'history' || event.type === 'question')).toEqual([]);
    release();
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
    expect(onNativeResolution).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestId: old.id, turnId: 'turn-a' }));
    expect(f.events.filter(event => event.type === 'native-lifecycle' || event.type === 'question')).toEqual([]);
    releaseResolution();
    await settle();
    expect(f.events.filter(event => event.type === 'question')).toEqual([expect.objectContaining({
      question: expect.objectContaining({ id: codexQuestionId(successor as never) })
    })]);
    expect(f.events.filter(event => event.type === 'native-lifecycle').map(event => [event.lifecycle.type, event.lifecycle.turnId])).toEqual([
      ['question-resolved', 'turn-a'], ['settled', 'turn-a'], ['question-opened', 'turn-b']
    ]);
    await expect(f.connection.steer?.('wait for the successor question')).resolves.toBe(false);
    expect(f.sent.filter(message => message.method?.startsWith('turn/'))).toEqual([]);
  });

  // ambiguous unfinished waiting history cannot authorize even an exact replayed callback
  it('refuses retained waiting history with multiple unfinished turns', async () => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 20, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
    const onNativeResume = vi.fn(async () => 'unanswered' as const);
    const f = fixture({ stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach: async () => true }, onNativeResume },
      context, [{ id: 90, method: 'item/tool/requestUserInput', params: nativeParams }]);
    await settle();
    f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: ['waitingOnUserInput'] },
      ['old-turn', 'turn-a'].map(id => ({ id, status: 'inProgress', items: [] }))));
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(false);
    expect(onNativeResume).not.toHaveBeenCalled();
    expect(f.events.filter(event => event.type === 'history' || event.type === 'question')).toEqual([]);
    expect(f.sent.filter(message => message.method?.startsWith('turn/'))).toEqual([]);
  });

  // invalid target-bearing notices cannot open retained interrupt or steer
  it.each([
    { threadId: 'thread-a', id: '', status: 'inProgress' },
    { threadId: 'thread-a', id: 'x'.repeat(513), status: 'inProgress' },
    { threadId: 'thread-a', id: 'control\u0000id', status: 'inProgress' },
    { threadId: 'thread-a', id: 'terminal-id', status: 'completed' },
    { threadId: 'thread-a', id: 'missing-status' },
    { threadId: 'thread-b', id: 'other-thread', status: 'inProgress' }
  ])('ignores an invalid retained turn start (case %#)', async ({ threadId, id, status }) => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 20, conversation: 'thread-a' }, nativeCodex: { kind: 'omx', resume: 'thread-a' } };
    const f = fixture({
      stockOmxActivation: { prepare: async () => [], prove: async () => false, reattach: async () => true },
      verifyReattachedCapabilities: async () => ({ turnSteer: true }),
      onNativeResume: async () => 'none'
    }, context);
    await settle();
    f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: [] },
      [{ id: 'turn-a', status: 'inProgress', items: [] }]));
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
    f.incoming({ method: 'turn/started', params: { threadId, turn: { id, status, items: [] } } });
    await expect(f.connection.cancel()).resolves.toBeUndefined();
    await expect(f.connection.steer?.('invalid start')).resolves.toBe(false);
    expect(f.sent.filter(message => message.method?.startsWith('turn/'))).toEqual([]);
  });

  // an exact historical resolution removes its callback before the next replay frame
  it.each(['idle snapshot', 'later pending question'])('reconciles a resolved question before publishing %s', async scenario => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 0, conversation: 'thread-a' }, nativeCodex: { kind: 'codex', resume: 'thread-a' } };
    const hasPending = scenario === 'later pending question';
    let finishResolution!: () => void;
    const journal = new Promise<void>(resolve => { finishResolution = resolve; });
    const onNativeResolution = vi.fn(() => journal);
    const onNativeResume = vi.fn(async () => hasPending ? 'unanswered' as const : 'none' as const);
    const old = { id: 97, method: 'item/tool/requestUserInput', params: nativeParams };
    const resolved = { method: 'serverRequest/resolved', params: { requestId: 97, threadId: 'thread-a' } };
    const pending = { id: 98, method: 'item/tool/requestUserInput', params: { ...nativeParams, turnId: 'turn-b', itemId: 'item-b' } };
    const f = fixture({ onNativeResolution, onNativeResume }, context, [old, resolved, ...(hasPending ? [pending] : [])]);
    f.respond('thread/resume', hasPending
      ? threadResult('thread-a', { type: 'active', activeFlags: ['waitingOnUserInput'] }, [{ id: 'turn-b', status: 'inProgress', items: [] }])
      : threadResult());
    await settle();
    expect(onNativeResolution).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestId: old.id, threadId: 'thread-a', turnId: 'turn-a' }));
    expect(onNativeResume).not.toHaveBeenCalled();
    expect(f.events.some(event => event.type === 'exited' || event.type === 'history' || event.type === 'question')).toBe(false);

    finishResolution();
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
    expect(onNativeResume).toHaveBeenCalledExactlyOnceWith('thread-a', hasPending ? expect.objectContaining({ requestId: pending.id, turnId: 'turn-b' }) : undefined, []);
    expect(f.events.filter(event => event.type === 'question')).toEqual(hasPending ? [expect.objectContaining({
      question: expect.objectContaining({ id: codexQuestionId(pending as never) })
    })] : []);
    expect(f.sent.filter(message => message.method === 'thread/resume')).toHaveLength(1);
    expect(f.sent.every(message => message.method !== undefined && !message.method.startsWith('turn/'))).toBe(true);
  });

  // a failed journal check cannot turn historical input into usable history
  it('refuses reattach when the exact replay resolution cannot be persisted', async () => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 0, conversation: 'thread-a' }, nativeCodex: { kind: 'codex', resume: 'thread-a' } };
    const onNativeResume = vi.fn(async () => 'none' as const);
    const onNativeLoss = vi.fn(async () => {});
    // reject only the durable write for the exact replayed resolution
    const onNativeResolution = async (): Promise<void> => { throw new Error('journal write failed'); };
    const f = fixture({ onNativeResolution, onNativeLoss, onNativeResume }, context, [
      { id: 97, method: 'item/tool/requestUserInput', params: nativeParams },
      { method: 'serverRequest/resolved', params: { requestId: 97, threadId: 'thread-a' } }
    ]);
    f.respond('thread/resume', threadResult());
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(false);
    expect(f.events).toContainEqual({ type: 'exited' });
    expect(f.events.some(event => event.type === 'history' || event.type === 'question' || event.type === 'question-closed')).toBe(false);
    expect(onNativeResume).not.toHaveBeenCalled();
    expect(onNativeLoss).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestId: 97 }), 'resolution-callback-failed');
    expect(f.sent.map(message => message.method)).toEqual(['thread/resume']);
  });

  // a later request needs its own exact native snapshot and journal check
  it('does not publish a different question that arrives during resume reconciliation', async () => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 0, conversation: 'thread-a' }, nativeCodex: { kind: 'codex', resume: 'thread-a' } };
    let finishResume!: () => void;
    const resumed = new Promise<void>(resolve => { finishResume = resolve; });
    // hold the journal check for the original pending request
    const onNativeResume = vi.fn(async () => { await resumed; return 'unanswered' as const; });
    const f = fixture({ onNativeResume }, context, [{ id: 97, method: 'item/tool/requestUserInput', params: nativeParams }]);
    f.respond('thread/resume', threadResult('thread-a', { type: 'active', activeFlags: ['waitingOnUserInput'] }, [{ id: 'turn-a', status: 'inProgress', items: [] }]));
    await settle();
    expect(onNativeResume).toHaveBeenCalledExactlyOnceWith('thread-a', expect.objectContaining({ requestId: 97 }), []);

    f.incoming({ method: 'serverRequest/resolved', params: { requestId: 97, threadId: 'thread-a' } });
    f.incoming({ id: 98, method: 'item/tool/requestUserInput', params: { ...nativeParams, turnId: 'turn-b', itemId: 'item-b' } });
    finishResume();
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(false);
    expect(f.events).toContainEqual({ type: 'exited' });
    expect(f.events.some(event => event.type === 'history' || event.type === 'question')).toBe(false);
    expect(f.sent.map(message => message.method)).toEqual(['thread/resume']);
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

  // a long saved conversation must report in after bounded transcript hydration
  it('restarts on a native history larger than the ordinary protocol budget', async () => {
    const context: ClientContext = { cwd: '/repo', nativeCodex: { kind: 'codex', nonce: 'large-resume', runtimeVersion: 'newer', resume: 'thread-a' } };
    const f = fixture({}, context);
    f.respond('initialize', { userAgent: 'remote-agent-console/newer' });
    await settle();
    f.respond('experimentalFeature/list', { data: [{ name: 'default_mode_request_user_input', enabled: true }] });
    await settle();
    const output = 'x'.repeat(9 * 1024 * 1024);
    f.respond('thread/resume', threadResult('thread-a', { type: 'idle' }, [{ id: 'turn-a', status: 'completed', items: [{ id: 'tool-a', type: 'commandExecution', command: 'fixture', status: 'completed', aggregatedOutput: output }] }]));
    await settle();
    expect(f.events).toContainEqual({ type: 'report', report: { loaded: true, sandbox: { engaged: false }, version: 'newer', nonce: 'large-resume' } });
    const hydrated = f.events.find(event => event.type === 'history');
    expect(hydrated).toMatchObject({ type: 'history', conversationId: 'thread-a', items: expect.arrayContaining([expect.objectContaining({ id: 'tool-a', kind: 'tool', output: expect.any(String) })]) });
    // the protocol envelope does not bypass the transcript's retained-output bound
    const tool = hydrated?.type === 'history' ? hydrated.items.find(item => item.id === 'tool-a') : undefined;
    expect(tool?.kind === 'tool' && tool.output?.length).toBeLessThan(output.length);
    expect(f.events).not.toContainEqual({ type: 'exited' });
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

  // require one exact native write only after the accepted first turn settles
  it.each([false, true])('names a new conversation once without delaying delivery (early completion: %s)', async early => {
    const f = fixture({ schema: { threadSetName: true } });
    await startFresh(f, unnamedThread());
    expect(f.sent.filter(message => message.method === 'thread/name/set')).toHaveLength(0);
    await completePrompt(f, 'Add a Ferry email importer\n\nAttached files:\n@/work/private.csv', { early });
    expect(f.request('thread/name/set').params).toEqual({ threadId: 'thread-a', name: 'Add a Ferry email importer' });

    // naming does not own the prompt path even without a reply or notification
    await completePrompt(f, 'Improve upload validation', { turnId: 'turn-next' });
    expect(f.sent.filter(message => message.method === 'thread/name/set')).toHaveLength(1);
    expect(f.events).not.toContainEqual({ type: 'conversation', id: 'thread-a', name: 'Add a Ferry email importer' });
    f.respond('thread/name/set', {});
    f.incoming({ method: 'thread/name/updated', params: { threadId: 'thread-a', threadName: 'Add a Ferry email importer' } });
    expect(f.events).toContainEqual({ type: 'conversation', id: 'thread-a', name: 'Add a Ferry email importer' });
    f.connection.close();
  });

  // an unsafe label or unsuccessful turn does not name a conversation
  it('skips private, attachment-only, and interrupted inputs', async () => {
    const f = fixture({ schema: { threadSetName: true } });
    await startFresh(f, unnamedThread());
    await completePrompt(f, 'Read /home/user/secret.txt', { turnId: 'turn-path' });
    await completePrompt(f, 'Attached files:\n@/work/private.csv', { turnId: 'turn-attachment' });
    await completePrompt(f, 'The password is private', { turnId: 'turn-secret' });
    await completePrompt(f, 'Improve upload validation', { turnId: 'turn-interrupted', status: 'interrupted' });
    await completePrompt(f, 'Improve upload validation', { turnId: 'turn-failed', status: 'failed' });
    expect(f.sent.filter(message => message.method === 'thread/name/set')).toHaveLength(0);
    await completePrompt(f, 'Fix token refresh handling');
    expect(f.request('thread/name/set').params).toEqual({ threadId: 'thread-a', name: 'Fix token refresh handling' });
    f.connection.close();
  });

  // segmented identifiers must never become durable conversation labels
  it.each([
    'Review card 4111 1111 1111 1111',
    'Review card 4111-1111-1111-1111',
    'Check SSN 123-45-6789',
    'Call customer 555-123-4567',
    'Call customer (555) 123-4567',
    'Check account 1234 5678'
  ])('leaves segmented private input unnamed: %s', async prompt => {
    const f = fixture({ schema: { threadSetName: true } });
    await startFresh(f, unnamedThread());
    await completePrompt(f, prompt);
    expect(f.sent.filter(message => message.method === 'thread/name/set')).toHaveLength(0);
    await completePrompt(f, 'Plan release for May 2026', { turnId: 'turn-safe' });
    expect(f.request('thread/name/set').params).toEqual({ threadId: 'thread-a', name: 'Plan release for May 2026' });
    expect(f.sent.filter(message => message.method === 'thread/name/set')).toHaveLength(1);
    f.connection.close();
  });

  // short order references remain useful labels rather than ambiguous long identifiers
  it('names ordinary prose containing a short order number', async () => {
    const f = fixture({ schema: { threadSetName: true } });
    await startFresh(f, unnamedThread());
    await completePrompt(f, 'Review order 1234');
    expect(f.request('thread/name/set').params).toEqual({ threadId: 'thread-a', name: 'Review order 1234' });
    f.connection.close();
  });

  // a restored thread is never retroactively named from a follow-up prompt
  it('leaves existing names and resumes unchanged but names a fresh replacement', async () => {
    const f = fixture({ schema: { threadSetName: true } });
    await startFresh(f);
    await completePrompt(f, 'Add a Ferry email importer');
    const switched = f.connection.switchConversation?.('thread-b');
    await settle();
    f.respond('thread/resume', unnamedThread('thread-b'));
    await expect(switched).resolves.toBe(true);
    await completePrompt(f, 'Follow up on code review', { threadId: 'thread-b', turnId: 'turn-follow-up' });
    expect(f.sent.filter(message => message.method === 'thread/name/set')).toHaveLength(0);
    const created = f.connection.newConversation();
    await settle();
    f.respond('thread/start', unnamedThread('thread-c'));
    await expect(created).resolves.toBe(true);
    await completePrompt(f, 'Explain our billing report', { threadId: 'thread-c', turnId: 'turn-fresh' });
    expect(f.request('thread/name/set').params).toEqual({ threadId: 'thread-c', name: 'Explain our billing report' });
    f.connection.close();
  });

  // a reattached client can create a genuinely fresh conversation after recovery
  it('names a fresh conversation created after reattaching a holder', async () => {
    const context: ClientContext = { cwd: '/repo', attached: { dropped: 0 }, nativeCodex: { kind: 'codex', resume: 'thread-a' } };
    const f = fixture({ verifyReattachedCapabilities: async () => ({ threadSetName: true }) }, context);
    f.respond('thread/resume', unnamedThread());
    await expect(f.connection.reconcileNative?.('thread-a')).resolves.toBe(true);
    await completePrompt(f, 'Follow up on the older conversation', { turnId: 'turn-resumed' });
    expect(f.sent.filter(message => message.method === 'thread/name/set')).toHaveLength(0);

    const created = f.connection.newConversation();
    await settle();
    f.respond('thread/start', unnamedThread('thread-b'));
    await expect(created).resolves.toBe(true);
    await completePrompt(f, 'Improve Ferry import reliability', { threadId: 'thread-b' });
    expect(f.request('thread/name/set').params).toEqual({ threadId: 'thread-b', name: 'Improve Ferry import reliability' });
    f.connection.close();
  });

  // unsupported methods and protected roles must not receive optional background writes
  it.each([false, true])('skips naming without ordinary naming authority (protected: %s)', async protectedRole => {
    const context: ClientContext = { cwd: '/repo', nativeCodex: { kind: 'codex', nonce: 'launch-nonce', runtimeVersion: 'newer' }, ...(protectedRole ? { role: 'conductor' } : {}) };
    const f = fixture({ schema: { threadSetName: protectedRole } }, context);
    await startFresh(f, unnamedThread());
    await completePrompt(f, 'Add a Ferry email importer');
    expect(f.sent.filter(message => message.method === 'thread/name/set')).toHaveLength(0);
    f.connection.close();
  });

  // a refused start or detached candidate cannot publish a name
  it('does not name a refused start or accept a terminal after detach', async () => {
    const f = fixture({ schema: { threadSetName: true } });
    await startFresh(f, unnamedThread());
    const refused = f.connection.deliver('Add a Ferry email importer');
    await settle();
    f.incoming({ id: f.request('turn/start').id, error: { code: -32602, message: 'refused' } });
    await expect(refused).resolves.toBe('refused');
    const started = f.connection.deliver('Explain our billing report');
    await settle();
    f.respond('turn/start', { turn: { id: 'turn-detached', status: 'inProgress', items: [] } });
    await expect(started).resolves.toBe('started');
    f.connection.close();
    f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'turn-detached', status: 'completed' } } });
    expect(f.sent.filter(message => message.method === 'thread/name/set')).toHaveLength(0);
  });

  // an operator rename is ordered after the in-flight automatic write
  it('lets the manual name win and ignores a foreign name event', async () => {
    const f = fixture({ schema: { threadSetName: true } });
    await startFresh(f, unnamedThread());
    await completePrompt(f, 'Add a Ferry email importer');
    const renamed = f.connection.renameConversation('My Ferry imports');
    await settle();
    expect(f.sent.filter(message => message.method === 'thread/name/set')).toHaveLength(1);
    f.respond('thread/name/set', {});
    await settle();
    expect(f.request('thread/name/set').params).toEqual({ threadId: 'thread-a', name: 'My Ferry imports' });
    f.respond('thread/name/set', {});
    f.incoming({ method: 'thread/name/updated', params: { threadName: 'My Ferry imports' } });
    f.incoming({ method: 'thread/name/updated', params: { threadId: 'thread-old', threadName: 'My Ferry imports' } });
    expect(f.events).not.toContainEqual({ type: 'conversation', id: 'thread-a', name: 'My Ferry imports' });
    f.incoming({ method: 'thread/name/updated', params: { threadId: 'thread-a', threadName: 'My Ferry imports' } });
    await expect(renamed).resolves.toBe(true);
    f.connection.close();
  });

  // a lost auto receipt refuses only a racing manual write to the same thread
  it('bounds manual name ordering without unblocking an ambiguous older write', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const f = fixture({ schema: { threadSetName: true } });
      await startFresh(f, unnamedThread());
      await completePrompt(f, 'Add a Ferry email importer');
      const oldWrite = f.request('thread/name/set');
      const renamed = f.connection.renameConversation('My Ferry imports');
      await settle();
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(renamed).resolves.toBe(false);
      await expect(f.connection.renameConversation('My Ferry imports')).resolves.toBe(false);
      const switched = f.connection.switchConversation?.('thread-b');
      await settle();
      f.respond('thread/resume', unnamedThread('thread-b'));
      await expect(switched).resolves.toBe(true);
      f.incoming({ id: oldWrite.id, result: {} });
      f.incoming({ method: 'thread/name/updated', params: { threadId: 'thread-a', threadName: 'Add a Ferry email importer' } });
      // the old native event is fenced after selection changes
      expect(f.sent.filter(message => message.method === 'thread/name/set')).toHaveLength(1);
      expect(f.events).not.toContainEqual({ type: 'conversation', id: 'thread-b', name: 'Add a Ferry email importer' });
      f.connection.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses proved native methods for model, naming, and compaction operations', async () => {
    const f = fixture({ schema: { modelList: true, threadSetName: true, turnStartModel: true, turnStartServiceTier: true, threadCompactStart: true } });
    await startFresh(f);

    const listed = f.connection.models();
    await settle();
    const modelPage = { data: [{ id: 'gpt-test', displayName: 'GPT Test', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }, { id: 'gpt-next', displayName: 'GPT Next', supportedReasoningEfforts: [{ reasoningEffort: 'xhigh' }], serviceTiers: [{ id: 'priority', name: 'Fast', description: 'Faster responses' }] }], nextCursor: null };
    f.respond('model/list', modelPage);
    await expect(listed).resolves.toEqual([{ id: 'gpt-test', name: 'GPT Test', provider: 'openai', efforts: ['high'] }, { id: 'gpt-next', name: 'GPT Next', provider: 'openai', efforts: ['xhigh'], serviceTiers: [{ id: 'priority', name: 'Fast', description: 'Faster responses' }] }]);

    const renamed = f.connection.renameConversation('Renamed');
    await settle();
    f.respond('thread/name/set', {});
    f.incoming({ method: 'thread/name/updated', params: { threadId: 'thread-a', threadName: 'Renamed' } });
    await expect(renamed).resolves.toBe(true);
    await expect(f.connection.setModel({ model: 'gpt-next', effort: 'xhigh' })).resolves.toBe(true);
    expect(f.events).toContainEqual({ type: 'model-pending', pending: { model: 'gpt-next', effort: 'xhigh' } });
    const tierChanged = f.connection.setServiceTier?.('priority');
    await settle();
    f.respond('model/list', modelPage);
    await expect(tierChanged).resolves.toBe(true);
    expect(f.events).toContainEqual({ type: 'service-tier-pending', pending: 'priority' });
    const delivered = f.connection.deliver('next', { clientUserMessageId: 'managed-prompt-a' });
    await settle();
    expect(f.request('turn/start').params).toMatchObject({ model: 'gpt-next', effort: 'xhigh', serviceTier: 'priority', clientUserMessageId: 'managed-prompt-a' });
    f.respond('turn/start', { turn: { id: 'turn-model', status: 'inProgress', items: [] } });
    await expect(delivered).resolves.toBe('started');
    f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn: { id: 'turn-model', status: 'inProgress', items: [] } } });
    f.incoming({ method: 'thread/settings/updated', params: { threadId: 'thread-a', threadSettings: { model: 'gpt-next', effort: 'xhigh', serviceTier: 'priority' } } });
    f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'turn-model', status: 'completed', items: [] } } });
    expect(f.events).toContainEqual({ type: 'model', current: { model: 'gpt-next', effort: 'xhigh' } });
    expect(f.events).toContainEqual({ type: 'model-pending' });
    expect(f.events).toContainEqual({ type: 'service-tier', current: 'priority' });
    expect(f.events).toContainEqual({ type: 'service-tier-pending' });
    const compacted = f.connection.compact({});
    await settle();
    f.respond('thread/compact/start', {});
    f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn: { id: 'turn-unrelated', status: 'inProgress', items: [] } } });
    f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'turn-unrelated', status: 'completed', items: [] } } });
    f.incoming({ method: 'turn/started', params: { threadId: 'thread-a', turn: { id: 'turn-compact', status: 'inProgress', items: [] } } });
    f.incoming({ method: 'item/completed', params: { threadId: 'thread-a', turnId: 'turn-compact', item: { id: 'compact-a', type: 'contextCompaction' } } });
    f.incoming({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'turn-compact', status: 'completed', items: [] } } });
    await expect(compacted).resolves.toBeUndefined();
  });

  it('forks only through the latest settled boundary and selects the exact new thread', async () => {
    const turns = [{ id: 'turn-boundary', status: 'completed', items: [{ id: 'answer-boundary', type: 'agentMessage', text: 'done', phase: 'final_answer' }] }];
    const f = fixture({ schema: { threadFork: true } });
    await startFresh(f, threadResult('thread-a', { type: 'idle' }, turns));

    const forked = f.connection.forkConversation?.();
    await settle();
    expect(f.request('thread/fork').params).toEqual({ threadId: 'thread-a', lastTurnId: 'turn-boundary' });
    f.respond('thread/fork', threadResult('thread-b', { type: 'idle' }, turns));
    await settle();
    expect(f.request('thread/resume').params).toEqual({ threadId: 'thread-b' });
    f.respond('thread/resume', threadResult('thread-b', { type: 'idle' }, turns));
    await expect(forked).resolves.toBe(true);
    expect(f.events).toContainEqual({ type: 'conversation', id: 'thread-b', name: 'Native thread' });
  });

  it('refuses native fork without a settled boundary', async () => {
    const f = fixture({ schema: { threadFork: true } });
    await startFresh(f);

    await expect(f.connection.forkConversation?.()).resolves.toBe(false);
    expect(f.sent.some(message => message.method === 'thread/fork')).toBe(false);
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
