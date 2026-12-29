import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { buildApp } from '../src/app.js';
import { AnalyticsJournal } from '../src/analytics/journal.js';
import { AnalyticsService } from '../src/analytics/service.js';
import type { DiscoveryService } from '../src/discovery/service.js';
import { PromptService, type UndeliveredDrain } from '../src/prompts/service.js';
import type { TmuxAdapter } from '../src/tmux/adapter.js';
import { analyticsStamp, NativeAnalyticsAttempt, type AnalyticsSourceEvent } from '../src/analytics/sources.js';
import { PromptHistoryService } from '../src/prompt-history/service.js';
import { Dispatches } from '../src/conductor/dispatches.js';
import { promptScope, QueuedPromptService } from '../src/prompts/queue.js';
import { createCodexAgentClient } from '../src/transports/codex-agent.js';
import { StructuredAgents, type StructuredProcesses } from '../src/transports/structured-agents.js';
import type { ClientContext, LineChannel, StructuredConnection, StructuredEvent } from '../src/transports/structured.js';
import { authenticatedHeaders, testAuthService, testHost } from './helpers/auth.js';
import { testConfig, testWorktree } from './helpers/config.js';

type Wire = { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: unknown };
const threadId = 'thread-local-fixture';
const turnId = 'turn-local-fixture';
const content = 'synthetic private text for analytics tests';

// drive a real codex connection through a synthetic holder
function nativeHolder(nonce: string, cwd: string, events: (event: StructuredEvent) => void, selectedThread = threadId) {
  let receive: (line: string) => void = () => undefined;
  let turnRequest: string | number | undefined;
  let interruptRequest: string | number | undefined;
  const answers: Wire[] = [];
  // send exact native envelopes to the production decoder
  const incoming = (message: Wire) => receive(JSON.stringify(message));
  const channel: LineChannel = {
    // provide only the implemented protocol capabilities and a pending turn id
    send(line) {
      const message = JSON.parse(line) as Wire;
      // native answer callbacks have a different request namespace
      if (message.id === 20) {
        answers.push(message);
        return;
      }
      // ignore notification acknowledgements
      if (message.id === undefined) return;
      // the test owns ordering between turn results and notifications
      if (message.method === 'turn/start') {
        turnRequest = message.id;
        return;
      }
      // await the exact interrupt acknowledgement independently of turn settlement
      if (message.method === 'turn/interrupt') {
        interruptRequest = message.id;
        return;
      }
      let result: unknown;
      switch (message.method) {
        case 'initialize':
          result = { userAgent: 'remote-agent-console/fixture', codexHome: '/synthetic', platformFamily: 'unix', platformOs: 'linux' };
          break;
        case 'experimentalFeature/list':
          result = { data: [{ name: 'default_mode_request_user_input', enabled: true }] };
          break;
        case 'thread/start':
          result = { thread: { id: selectedThread, status: { type: 'idle' }, turns: [], model: 'gpt-test' }, model: 'gpt-test' };
          break;
        default:
          queueMicrotask(() => incoming({ id: message.id, error: { code: -32601 } }));
          return;
      }
      queueMicrotask(() => incoming({ id: message.id, result }));
    },
    // attach the synthetic line receiver
    onLine: listener => { receive = listener; },
    // fixture teardown does not need recovery
    onClose: () => {},
    close: () => {}
  };
  const connection = createCodexAgentClient({
    // preserve the existing one-shot acceptance seam
    authorizeNativeAnswer: async (_identity, _answers, submit, operator) => {
      // refuse any nonoperator rather than granting test-only authority
      if (!operator) return false;
      submit();
      return true;
    }
  })(channel, events, { cwd, nativeCodex: { kind: 'codex', nonce, runtimeVersion: 'fixture' } } as ClientContext);

  return {
    connection, incoming, answers,
    // wait for the exact managed queue reservation to reach this real adapter
    turnPending: () => turnRequest !== undefined,
    // preserve wire order when resolving only this exact request
    confirm: () => incoming({ id: turnRequest, result: { turn: { id: turnId, items: [], status: 'inProgress' } } }),
    // separate interrupt ownership from its final wire events
    interruptPending: () => interruptRequest !== undefined,
    // an acknowledgement alone does not close the question
    interruptAcknowledged: () => incoming({ id: interruptRequest, result: {} }),
    // refuse an issued turn without confirming its provisional metadata
    refuse: () => incoming({ id: turnRequest, error: { code: -32602 } })
  };
}

// create a real structured owner with a controlled native or ordinary transport
async function fixture(kind: 'codex' | 'pi', exactCodex = true, selectedThread = threadId) {
  const root = await mkdtemp(join(tmpdir(), 'rac-analytics-source-'));
  const events: AnalyticsSourceEvent[] = [];
  const worktree = testWorktree({ path: root });
  let native: ReturnType<typeof nativeHolder> | undefined;
  let emit: (event: StructuredEvent) => void = () => undefined;
  const ordinaryAnswer = vi.fn(async (..._args: Parameters<StructuredConnection['answer']>) => true);
  const ordinaryDelivery = vi.fn(async (): Promise<'started' | 'refused'> => 'started');
  const processes: StructuredProcesses = {
    // replace the child process only, leaving the actual managed owner in use
    start: async (launch, listener) => {
      emit = listener;
      let connection: StructuredConnection;
      // start the real native protocol decoder for the codex slice
      if (kind === 'codex' && exactCodex) {
        native = nativeHolder(launch.nonce, root, listener, selectedThread);
        connection = native.connection;
      } else {
        connection = {
          deliver: ordinaryDelivery, newConversation: async () => true, renameConversation: async () => true,
          compact: async () => undefined, models: async () => [], setModel: async () => true, steer: async () => false,
          cancel: async () => [], answer: ordinaryAnswer, close: () => {}
        };
        queueMicrotask(() => {
          listener({ type: 'conversation', id: 'ordinary-thread' });
          listener({ type: 'report', report: { loaded: true, nonce: launch.nonce, sandbox: { engaged: false }, version: 'fixture' } });
        });
      }
      return { connection, holder: { agentId: launch.id, socket: join(root, 'holder.sock'), pane: '%2', pid: 4321, startTime: '100' } };
    },
    attach: async () => undefined,
    stop: async () => {},
    stderr: async () => undefined
  };
  const agents = new StructuredAgents(processes, { file: join(root, 'agents.json'), reportTimeoutMs: 2_000 });
  const queue = new QueuedPromptService(join(root, 'queue.json'));
  const history = new PromptHistoryService(join(root, 'history.json'));
  const app = await buildApp(testConfig(), {
    auth: await testAuthService(), structuredAgents: agents, queuedPrompts: queue, promptHistory: history,
    // capture only observer projections before any durable analytics schema
    analyticsSource: event => { events.push(event); },
    discovery: {
      worktreesNow: () => [worktree],
      dashboard: async () => ({ generation: 1, places: [], agents: [], projects: [] })
    } as never
  });
  // remove only isolated fixtures after close and save
  const close = async () => {
    await app.close();
    await agents.saved();
    await rm(root, { recursive: true, force: true });
  };
  try {
    const id = await agents.launch({ id: worktree.id, kind: 'worktree', projectId: worktree.projectId, label: 'Test worktree', home: root }, kind);
    expect(id).toBeDefined();
    const headers = await authenticatedHeaders(app);
    return { app, agents, id: id!, headers, events, native, ordinaryAnswer, ordinaryDelivery, queue, root, emit: (event: StructuredEvent) => emit(event), worktree, close };
  } catch (error) {
    await close();
    throw error;
  }
}

// rebuild the production queue coordinator without substituting the delivery owner
function promptsFor(f: Awaited<ReturnType<typeof fixture>>, queue: QueuedPromptService, drain?: UndeliveredDrain): PromptService {
  const history = new PromptHistoryService(join(f.root, 'owned-history.json'));
  const prompts = new PromptService({} as DiscoveryService, {} as TmuxAdapter,
    history, queue, drain, undefined, undefined, undefined, undefined, undefined, f.agents.turns);
  // retain the real delegated admission across coordinator and queue reloads
  const dispatches = new Dispatches({
    file: join(f.root, 'owned-dispatches.json'),
    submit: async () => undefined,
    queued: id => queue.list(promptScope(id)),
    hasQueuedPrompt: id => queue.hasQueuedPrompt(id),
    history: (id, entry, prompt) => history.findDispatchEntry(promptScope(id), entry, prompt, true),
    inFlight: id => prompts.inFlight(id)?.promptId
  });
  prompts.useDispatches(dispatches);
  // collect committed queue boundaries alongside the live transport's evidence
  prompts.useAnalyticsSource(event => { f.events.push(event); }, () => f.worktree.id);
  return prompts;
}

// read production events through the actual journal reducer and summary
async function summaryFor(path: string, events: AnalyticsSourceEvent[]) {
  const journal = new AnalyticsJournal(join(path, 'source-analytics'));
  const analytics = new AnalyticsService(journal);
  try {
    await journal.start();
    events.forEach(analytics.observe);
    await journal.flush();
    expect(journal.available).toBe(true);
    return journal.summary({ group: 'global', from: Math.min(...events.map(event => event.at)), to: Date.now() + 1 });
  } finally { await analytics.close(); }
}

// produce one exact notification from the selected native thread
function item(tool: boolean, completed: boolean, selectedThread = threadId): Wire {
  return { method: completed ? 'item/completed' : 'item/started', params: {
    threadId: selectedThread, turnId,
    item: tool
      ? { id: 'tool-local', type: 'commandExecution', command: content, status: completed ? 'completed' : 'inProgress', durationMs: 5, aggregatedOutput: content }
      : { id: 'message-local', type: 'agentMessage', text: content }
  } };
}

describe('analytics source qualification', () => {
  // prove calendar-independent timing in either wire order
  it.each([false, true])('tracks the exact browser prompt, turn and native answer with early response=%s', async early => {
    const f = await fixture('codex');
    try {
      const url = `/api/agents/${encodeURIComponent(f.id)}/prompt`;
      const absent = await f.app.inject({ method: 'POST', url, headers: { host: testHost }, payload: { prompt: content } });
      expect(absent.statusCode).not.toBe(204);
      expect(f.events.filter(event => event.type === 'prompt-accepted')).toHaveLength(0);
      const response = f.app.inject({ method: 'POST', url, headers: f.headers, payload: { prompt: content } });
      const native = f.native!;
      await vi.waitFor(() => expect(native.turnPending()).toBe(true));
      native.incoming({ method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress', items: [] } } });
      native.incoming(item(true, false));
      // foreign wire turn data may not attach to the reserved request
      native.incoming({ method: 'item/completed', params: { threadId, turnId: 'other-turn', item: { id: 'foreign-tool', type: 'commandExecution', status: 'completed' } } });
      // put response/result in the same event-loop task to test the wire clock
      if (early) native.incoming(item(false, false));
      native.confirm();
      native.incoming(item(false, false));
      expect((await response).statusCode).toBe(204);
      native.incoming({ id: 20, method: 'item/tool/requestUserInput', params: {
        threadId, turnId, itemId: 'question-local', isBlocking: false, autoResolutionMs: null,
        questions: [{ id: 'choice', header: 'Choice', question: content, options: null, isOther: true }]
      } });
      await vi.waitFor(() => expect(f.events.some(event => event.type === 'question-opened')).toBe(true));
      const question = f.events.find(event => event.type === 'question-opened')!;
      expect('questionId' in question).toBe(true);
      const answerUrl = `/api/agents/${encodeURIComponent(f.id)}/question`;
      const unproved = await f.app.inject({ method: 'POST', url: answerUrl, headers: { ...f.headers, 'x-csrf-token': '' }, payload: { questionId: 'questionId' in question ? question.questionId : '', answers: { choice: content } } });
      expect(unproved.statusCode).toBe(403);
      const rejected = await f.app.inject({ method: 'POST', url: answerUrl, headers: f.headers, payload: { questionId: 'foreign-question', answers: { choice: content } } });
      expect(rejected.statusCode).toBe(404);
      expect(f.events.filter(event => event.type === 'question-answered')).toHaveLength(0);
      const answer = await f.app.inject({ method: 'POST', url: answerUrl, headers: f.headers, payload: { questionId: 'questionId' in question ? question.questionId : '', answers: { choice: content } } });
      expect(answer.statusCode).toBe(204);
      expect(native.answers).toHaveLength(1);
      native.incoming(item(true, true));
      native.incoming({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [] } } });

      const accepted = f.events.find(event => event.type === 'prompt-accepted')!;
      const delivered = f.events.find(event => event.type === 'prompt-delivered')!;
      const first = f.events.find(event => event.type === 'first-response')!;
      const start = f.events.find(event => event.type === 'turn-started')!;
      const settle = f.events.find(event => event.type === 'turn-settled')!;
      const answered = f.events.find(event => event.type === 'question-answered')!;
      expect(accepted).toMatchObject({ actor: 'human', agentId: f.id, conversationId: threadId, worktreeId: f.worktree.id });
      expect(delivered).toMatchObject({ requestId: 'requestId' in accepted ? accepted.requestId : '', turnId, conversationId: threadId });
      expect(f.events.filter(event => event.type === 'first-response')).toHaveLength(1);
      expect(f.events.filter(event => event.type === 'prompt-delivered')).toHaveLength(1);
      expect(f.events.filter(event => event.type === 'native-coverage-unavailable')).toHaveLength(0);
      expect(first.monotonic === delivered.monotonic).toBe(false);
      expect(first.monotonic < delivered.monotonic).toBe(early);
      expect(settle.monotonic).toBeGreaterThan(start.monotonic);
      expect(answered.monotonic).toBeGreaterThan(question.monotonic);
      expect(f.events.find(event => event.type === 'tool-ended')).toMatchObject({ tool: 'shell', toolId: 'tool-local', turnId, failed: false, durationMs: 5 });
      expect(f.events.filter(event => event.type === 'conversation-started')).toHaveLength(1);
      expect(JSON.stringify(f.events)).not.toContain('foreign-tool');
      expect(JSON.stringify(f.events)).not.toContain(content);
    } finally { await f.close(); }
  });

  // an unsupported ordinary codex callback still yields a proven delivery
  it('records one generic Codex delivery with explicit missing native coverage', async () => {
    const f = await fixture('codex', false);
    try {
      const url = `/api/agents/${encodeURIComponent(f.id)}/prompt`;
      const response = await f.app.inject({ method: 'POST', url, headers: f.headers, payload: { prompt: content } });
      expect(response.statusCode).toBe(204);
      const requestId = response.headers['x-rac-prompt-id'];
      const reported = f.events.filter(event => 'requestId' in event && event.requestId === requestId);
      expect(reported).toMatchObject([
        { type: 'prompt-accepted', requestId, actor: 'human', queued: true },
        { type: 'prompt-delivered', requestId, actor: 'human', kind: 'codex', transport: 'structured' },
        { type: 'native-coverage-unavailable', requestId, kind: 'codex', transport: 'structured' }
      ]);
      expect(reported.every(event => !('turnId' in event))).toBe(true);
      expect(JSON.stringify(reported)).not.toContain(content);
    } finally { await f.close(); }
  });

  // accepted work that never started is not resurrected from provisional wire data
  it('retains exact queued human provenance after a refused dispatch', async () => {
    const f = await fixture('codex');
    try {
      const url = `/api/agents/${encodeURIComponent(f.id)}/prompt`;
      const result = f.app.inject({ method: 'POST', url, headers: f.headers, payload: { prompt: 'Refused synthetic turn' } });
      await vi.waitFor(() => expect(f.native!.turnPending()).toBe(true));
      f.native!.incoming(item(true, true));
      f.native!.refuse();
      const response = await result;
      expect(response.statusCode).toBe(204);
      const promptId = response.headers['x-rac-prompt-id'];
      expect(await f.queue.next(promptScope(f.id))).toMatchObject({ id: promptId, analyticsActor: 'human' });
      expect(f.events.filter(event => event.type === 'prompt-accepted')).toMatchObject([{ requestId: promptId, actor: 'human' }]);
      expect(f.events.filter(event => event.type === 'prompt-delivered' || event.type === 'tool-ended' || event.type === 'native-coverage-unavailable' || event.type === 'prompt-failed' || event.type === 'prompt-cancelled')).toHaveLength(0);
    } finally { await f.close(); }
  });

  // prove a bounded provisional overflow cannot manufacture any completed work
  it('labels provisional overflow without publishing buffered evidence', () => {
    const observer = vi.fn();
    const attempt = new NativeAnalyticsAttempt(threadId, observer);
    // fill the buffer past its declared limit with early receipts
    for (let index = 0; index < 33; index += 1) {
      attempt.observe({ ...analyticsStamp(), type: 'tool-started', turnId, toolId: `tool-${index}`, tool: 'shell' });
    }
    attempt.confirm(turnId);
    attempt.accept();
    expect(observer.mock.calls.map(args => args[1].type)).toEqual(['native-confirmed', 'turn-gap']);
  });

  // prove the distinct ordinary prompt-service answer branch
  it('measures accepted explicit ordinary replies, not permission grants or dismissals', async () => {
    const f = await fixture('pi');
    try {
      const url = `/api/agents/${encodeURIComponent(f.id)}/question`;
      const ask = (id: string, permission?: true) => f.emit({ type: 'question', question: { id, text: content, field: { kind: 'text', multiline: false }, permission } });
      ask('ordinary-question');
      const answer = await f.app.inject({ method: 'POST', url, headers: f.headers, payload: { questionId: 'ordinary-question', text: content } });
      expect(answer.statusCode).toBe(204);
      expect(f.ordinaryAnswer).toHaveBeenCalledWith('ordinary-question', content, true);
      ask('dismissed-question');
      // pi may close a widget before accepting its explicit dismissal
      f.ordinaryAnswer.mockImplementationOnce(async questionId => {
        f.emit({ type: 'question-closed', id: questionId });
        return true;
      });
      const dismissed = await f.app.inject({ method: 'POST', url, headers: f.headers, payload: { questionId: 'dismissed-question', dismiss: true } });
      expect(dismissed.statusCode).toBe(204);
      ask('permission-question', true);
      ask('provider-closed-question');
      f.emit({ type: 'question-closed', id: 'provider-closed-question' });
      expect(f.events.filter(event => event.type === 'question-opened')).toHaveLength(3);
      expect(f.events.filter(event => event.type === 'question-dismissed')).toMatchObject([{ questionId: 'dismissed-question' }]);
      expect(f.events.filter(event => event.type === 'question-closed')).toMatchObject([{ questionId: 'provider-closed-question' }]);
      expect(f.events.filter(event => event.type === 'question-unanswered' || event.type === 'question-cancelled')).toHaveLength(0);
      const accepted = f.events.filter(event => event.type === 'question-answered');
      expect(accepted).toHaveLength(1);
      expect(accepted[0]).toMatchObject({ questionId: 'ordinary-question' });
      expect(JSON.stringify(f.events)).not.toContain(content);
    } finally { await f.close(); }
  });

  // operate the actual queue over two service instances and a reloaded store
  it('counts agent and automation queue provenance independently after durable reload and delivery', async () => {
    const f = await fixture('pi');
    try {
      f.emit({ type: 'turn', turn: { type: 'started' } });
      const first = promptsFor(f, f.queue);
      const agentPrompt = await first.submitFrom(f.id, 'agent dispatch', { from: 'sending-agent' });
      const automationPrompt = await first.submitFrom(f.id, 'automated report', { label: 'report' });
      expect(agentPrompt).toBeDefined();
      expect(automationPrompt).toBeDefined();
      expect(f.ordinaryDelivery).not.toHaveBeenCalled();
      const reloaded = new QueuedPromptService(join(f.root, 'queue.json'));
      await expect(reloaded.next(promptScope(f.id), item => item.id === agentPrompt)).resolves.toMatchObject({ analyticsActor: 'agent' });
      await expect(reloaded.next(promptScope(f.id), item => item.id === automationPrompt)).resolves.toMatchObject({ analyticsActor: 'automation' });
      const resumed = promptsFor(f, reloaded);
      // each observed settlement releases only its queued successor
      for (const _ of [agentPrompt, automationPrompt]) {
        f.emit({ type: 'turn', turn: { type: 'settled', message: 'done' } });
        await resumed.observe((await f.agents.agents())[0]!);
      }
      expect(f.events.filter(event => event.type === 'prompt-delivered')).toMatchObject([
        { requestId: agentPrompt, actor: 'agent' },
        { requestId: automationPrompt, actor: 'automation' }
      ]);
      expect(await reloaded.list(promptScope(f.id))).toEqual([]);
      const summary = await summaryFor(f.root, f.events);
      expect(summary.totals.agentPrompts.value).toBe(1);
      expect(summary.totals.automationPrompts.value).toBe(1);
      expect(summary.totals.queuedPrompts.value).toBe(2);
      expect(summary.totals.deliveredPrompts.value).toBe(2);
    } finally { await f.close(); }
  });

  // failed writes and refusals must leave the prompt logically queued
  it('reports durable drain failure and explicit queue cancellation only after their owning mutations', async () => {
    const f = await fixture('pi');
    try {
      f.ordinaryDelivery.mockResolvedValue('refused');
      const saveNote = vi.fn<UndeliveredDrain>().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      const prompts = promptsFor(f, f.queue, saveNote);
      const failed = await prompts.submitFrom(f.id, 'undelivered request', { from: 'source-agent' });
      expect(failed).toBeDefined();
      expect(await f.queue.list(promptScope(f.id))).toHaveLength(1);
      // a failed drain has not removed the prompt
      await prompts.observe((await f.agents.agents())[0]!);
      expect(f.events.filter(event => event.type === 'prompt-failed')).toHaveLength(0);
      expect(saveNote).toHaveBeenCalledTimes(1);
      await prompts.observe((await f.agents.agents())[0]!);
      expect(saveNote).toHaveBeenCalledTimes(2);
      expect(f.events.filter(event => event.type === 'prompt-failed')).toMatchObject([{ requestId: failed }]);
      expect(await f.queue.list(promptScope(f.id))).toHaveLength(0);

      f.emit({ type: 'turn', turn: { type: 'started' } });
      const cancelled = await prompts.submitFrom(f.id, 'withdrawn request', { label: 'report' });
      expect(cancelled).toBeDefined();
      expect(await prompts.removeQueued(f.id, cancelled!, true)).toBe(true);
      expect(await prompts.removeQueued(f.id, cancelled!, true)).toBe(false);
      expect(f.events.filter(event => event.type === 'prompt-cancelled')).toMatchObject([{ requestId: cancelled }]);
      const summary = await summaryFor(f.root, f.events);
      expect(summary.totals.failedPrompts.value).toBe(1);
      expect(summary.totals.cancelledPrompts.value).toBe(1);
      expect(f.events.filter(event => event.type === 'prompt-delivered')).toHaveLength(0);
    } finally { await f.close(); }
  });

  // use the same native tool and turn ids on two independently confirmed threads
  it('keeps identical wire tool ids separate across native Conversations', async () => {
    const first = await fixture('codex', true, 'first-thread');
    const second = await fixture('codex', true, 'second-thread');
    try {
      // a real holder rpc result qualifies each thread independently
      for (const [f, thread] of [[first, 'first-thread'], [second, 'second-thread']] as const) {
        const request = f.app.inject({ method: 'POST', url: `/api/agents/${encodeURIComponent(f.id)}/prompt`, headers: f.headers, payload: { prompt: content } });
        await vi.waitFor(() => expect(f.native!.turnPending()).toBe(true));
        f.native!.incoming(item(true, false, thread));
        f.native!.confirm();
        f.native!.incoming(item(true, true, thread));
        expect((await request).statusCode).toBe(204);
        expect(f.events.filter(event => event.type === 'tool-ended')).toMatchObject([{ toolId: 'tool-local', turnId, conversationId: thread }]);
      }
      const summary = await summaryFor(first.root, [...first.events, ...second.events]);
      expect(summary.totals.tools.value).toBe(2);
      expect(summary.totals.toolCompletions.value).toBe(2);
      expect(summary.totals.conversationsStarted.value).toBe(2);
    } finally { await first.close(); await second.close(); }
  });

  // require a matched native interruption and request resolution rather than a guessed outcome
  it('distinguishes an explicit native cancellation from a resolved question with unknown disposition', async () => {
    const f = await fixture('codex');
    const native = f.native!;
    try {
      const url = `/api/agents/${encodeURIComponent(f.id)}`;
      const request = f.app.inject({ method: 'POST', url: `${url}/prompt`, headers: f.headers, payload: { prompt: content } });
      await vi.waitFor(() => expect(native.turnPending()).toBe(true));
      native.confirm();
      expect((await request).statusCode).toBe(204);
      // open distinct protocol callbacks on the exact active turn
      const open = (id: number) => native.incoming({ id, method: 'item/tool/requestUserInput', params: {
        threadId, turnId, itemId: `question-${id}`, isBlocking: false, autoResolutionMs: null,
        questions: [{ id: 'choice', header: 'Choice', question: content, options: null, isOther: true }]
      } });
      // mark resolution without saying whether the operator answered
      const resolve = (requestId: number) => native.incoming({ method: 'serverRequest/resolved', params: { threadId, requestId } });
      open(20);
      resolve(20);
      await vi.waitFor(() => expect(f.events.filter(event => event.type === 'question-closed')).toHaveLength(1));
      open(21);
      const cancel = f.app.inject({ method: 'POST', url: `${url}/cancel`, headers: f.headers });
      await vi.waitFor(() => expect(native.interruptPending()).toBe(true));
      native.interruptAcknowledged();
      native.incoming({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'interrupted', items: [] } } });
      expect(f.events.filter(event => event.type === 'question-cancelled')).toHaveLength(0);
      resolve(21);
      expect((await cancel).statusCode).toBe(200);
      expect(f.events.filter(event => event.type === 'question-cancelled')).toHaveLength(1);
      expect(f.events.filter(event => event.type === 'question-answered' || event.type === 'question-unanswered')).toHaveLength(0);
      expect(native.answers).toHaveLength(0);
    } finally { await f.close(); }
  });

  // a wire completion alone does not prove a tool failure status
  it('counts a tool completion whose unrecognized status still leaves failures unavailable', async () => {
    const f = await fixture('codex');
    try {
      const native = f.native!;
      const request = f.app.inject({ method: 'POST', url: `/api/agents/${encodeURIComponent(f.id)}/prompt`, headers: f.headers, payload: { prompt: content } });
      await vi.waitFor(() => expect(native.turnPending()).toBe(true));
      native.confirm();
      expect((await request).statusCode).toBe(204);
      native.incoming({ method: 'item/completed', params: { threadId, turnId, item: {
        id: 'tool-unknown-status', type: 'commandExecution', command: content, status: 'unspecified', durationMs: 4
      } } });
      const tool = f.events.find(event => event.type === 'tool-ended');
      expect(tool).toMatchObject({ toolId: 'tool-unknown-status' });
      expect(tool).not.toHaveProperty('failed');
      const summary = await summaryFor(f.root, f.events);
      expect(summary.totals.tools.value).toBe(1);
      expect(summary.totals.toolCompletions.value).toBe(1);
      expect(summary.totals.failedTools).toMatchObject({ quality: 'unavailable', value: null });
    } finally { await f.close(); }
  });
});
