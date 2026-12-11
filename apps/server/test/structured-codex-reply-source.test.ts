import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as conversations from '../src/adapters/codex-conversations.js';
import * as nativeScope from '../src/reply-suggestions/native-scope.js';
import { fakeReadyNativeOmxHolder } from './helpers/native-omx-owner.js';
import { StructuredAgents, type StructuredProcesses } from '../src/transports/structured-agents.js';
import type { StructuredConnection, StructuredEvent } from '../src/transports/structured.js';

const roots: string[] = [];
const agentsToSave: StructuredAgents[] = [];
const thread = '11111111-1111-4111-8111-111111111111';
const answer = 'Which option should we choose?';
const settings = { model: 'gpt-test', effort: 'high' };

// remove only isolated test state
const omxFixtureCloses: Array<() => void> = [];
afterEach(async () => {
  for (const close of omxFixtureCloses.splice(0)) close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(agentsToSave.splice(0).map(agents => agents.saved()));
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

// construct one native admitted holder without a real process or model call
async function fixture(kind: 'codex' | 'omx') {
  const home = await mkdtemp(join(tmpdir(), 'rac-native-reply-'));
  roots.push(home);
  let emit: (event: StructuredEvent) => void = () => {};
  const connection: StructuredConnection = {
    deliver: vi.fn(async () => 'started' as const), newConversation: async () => true, renameConversation: async () => true,
    compact: async () => undefined, models: async () => [], setModel: async () => true, steer: async () => false,
    cancel: async () => [], answer: async () => false, close: () => {}
  };
  const processes: StructuredProcesses = {
    start: async (launch, events) => {
      emit = events;
      let nativeHolder: Awaited<ReturnType<typeof fakeReadyNativeOmxHolder>>['holder'] | undefined;
      // the fake OMX process has its own isolated test-only owner proof
      if (kind === 'omx') {
        const owner = await fakeReadyNativeOmxHolder(home, launch.id, thread);
        nativeHolder = owner.holder;
        omxFixtureCloses.push(owner.close);
        queueMicrotask(() => events({ type: 'conversation', id: thread }));
      }
      queueMicrotask(() => events({ type: 'report', report: { loaded: true, nonce: launch.nonce, sandbox: { engaged: false }, version: 'fixture' } }));
      return { holder: { agentId: launch.id, socket: join(home, 'holder.sock'), pane: '%2', pid: 4321, startTime: '100', nativeProof: { kind, processLaunchGeneration: 'a'.repeat(64), contextClass: 'b'.repeat(64), processProofId: 'proof_123456789012345678901234', admittedAt: new Date().toISOString() }, ...nativeHolder }, connection };
    },
    attach: async () => undefined, stderr: async () => undefined, stop: async () => {}
  };
  const agents = new StructuredAgents(processes, { file: join(home, 'agents.json') });
  agentsToSave.push(agents);
  const id = (await agents.launch({ id: `scratch:${home}`, kind: 'scratch', projectId: 'scratch', label: 'Scratch', home }, kind))!;
  expect(id).toBeDefined();
  emit({ type: 'conversation', id: thread });
  emit({ type: 'model', current: settings });
  emit({ type: 'history', conversationId: thread, items: [{ id: 'a', kind: 'message', role: 'assistant', text: answer }] });
  await vi.waitFor(async () => expect((await agents.agent(id))?.structured?.preparing).toBeUndefined());
  return { agents, id, home, connection, emit: (event: StructuredEvent) => emit(event) };
}

// the source reader supplies only authored bounded messages and exact actual settings
const snapshot = { conversationId: thread, provider: 'openai', model: settings.model, effort: settings.effort, messages: [{ id: 'a', role: 'assistant' as const, text: answer }], transcriptGeneration: 'rollout-generation' };

describe('structured Codex reply suggestions', () => {
  // support both kinds through the same proven direct app-server account
  it.each(['codex', 'omx'] as const)('uses the exact %s holder rollout and route', async kind => {
    const f = await fixture(kind);
    const scope = { kind: 'codex' as const, program: '/native/codex', home: f.home, configDir: join(f.home, '.codex'), process: { pid: 4321, startTime: '100' }, fingerprint: 'exact-route' };
    const inspect = vi.spyOn(nativeScope, 'nativeReplyScope').mockResolvedValue(scope);
    const read = vi.spyOn(conversations, 'codexStructuredReplyConversation').mockResolvedValue(snapshot);
    expect(await f.agents.replySuggestionSource(f.id)).toMatchObject({ kind, transport: 'structured', model: settings, nativeScope: scope, messages: snapshot.messages });
    expect(inspect).toHaveBeenCalledWith('codex', scope.process, process.env, thread, 'structured');
    expect(read).toHaveBeenCalledWith({ pid: 4321, conversationId: thread, cwd: f.home, configDir: scope.configDir });
    // mismatched provider or final response cannot become a suggestion source
    read.mockResolvedValue({ ...snapshot, provider: 'another' });
    expect(await f.agents.replySuggestionSource(f.id)).toBeUndefined();
    read.mockResolvedValue({ ...snapshot, messages: [{ id: 'different', role: 'assistant', text: 'Different answer?' }] });
    expect(await f.agents.replySuggestionSource(f.id)).toBeUndefined();
  });

  // reject a source read that races another native turn
  it('fences an idle-away-idle transition during a private route read', async () => {
    const f = await fixture('omx');
    const scope = { kind: 'codex' as const, program: '/native/codex', home: f.home, configDir: join(f.home, '.codex'), process: { pid: 4321, startTime: '100' }, fingerprint: 'exact-route' };
    vi.spyOn(nativeScope, 'nativeReplyScope').mockResolvedValue(scope);
    let resolveRead: (value: typeof snapshot) => void = () => {};
    const read = vi.spyOn(conversations, 'codexStructuredReplyConversation').mockImplementation(async () => await new Promise(resolve => { resolveRead = resolve; }));
    const pending = f.agents.replySuggestionSource(f.id);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    f.emit({ type: 'turn', turn: { type: 'started' } });
    f.emit({ type: 'turn', turn: { type: 'settled', message: answer } });
    resolveRead(snapshot);
    expect(await pending).toBeUndefined();
  });

  // use an exact mounted history inode without falling back to directory history
  it('reads only the selected direct holder rollout from the matching account', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-rollout-'));
    roots.push(root);
    const home = join(root, 'profile');
    const proc = join(root, 'proc');
    const cwd = join(root, 'workspace');
    const file = join(home, 'sessions', '2026', `rollout-fixture-${thread}.jsonl`);
    const fd = join(proc, '4321', 'fd');
    await mkdir(dirname(file), { recursive: true });
    await mkdir(fd, { recursive: true });
    await mkdir(cwd);
    // the fake mount namespace points to the same physical configuration directory
    await symlink('/', join(proc, '4321', 'root'));
    vi.stubEnv('RAC_HOST_PROC', proc);
    vi.stubEnv('CODEX_HOME', home);
    await writeFile(file, [
      { type: 'session_meta', payload: { id: thread, cwd, originator: 'remote-agent-console', source: 'vscode' } },
      { ordinal: 1, type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: thread, thread_settings: { model: settings.model, model_provider_id: 'openai', reasoning_effort: settings.effort } } },
      { ordinal: 2, type: 'response_item', payload: { type: 'message', id: 'a', role: 'assistant', content: [{ type: 'output_text', text: answer }] } }
    ].map(record => JSON.stringify(record)).join('\n') + '\n');
    const input = { pid: 4321, conversationId: thread, cwd, configDir: home };
    expect(await conversations.codexStructuredReplyConversation(input)).toBeUndefined();
    await symlink(file, join(fd, '8'));
    expect(await conversations.codexStructuredReplyConversation(input)).toMatchObject({ model: settings.model, effort: settings.effort, provider: 'openai', messages: [{ role: 'assistant', text: answer }] });
    const other = join(root, 'other-profile');
    await mkdir(other);
    expect(await conversations.codexStructuredReplyConversation({ ...input, configDir: other })).toBeUndefined();
  });
});

describe('native managed Calendar correlation', () => {
  // reserve the durable request id before exposing a turn to the native protocol
  it('requires exact echoed client identity and turn before publishing lifecycle', async () => {
    const f = await fixture('omx');
    const observe = vi.fn(async (_event: import('../src/google-calendar/lifecycle.js').StructuredCalendarLifecycleEvent) => {});
    const invalidate = vi.fn(async () => {});
    f.agents.useCalendarLifecycle(observe, invalidate);
    expect(await f.agents.deliver(f.id, 'Run the task', { activityId: 'activity-one' })).toBe('started');
    const stored = JSON.parse(await readFile(join(f.home, 'agents.json'), 'utf8'))[0].calendarActivity;
    expect(stored).toMatchObject({ activityId: 'activity-one', conversationId: thread, processGeneration: 1 });
    expect(f.connection.deliver).toHaveBeenCalledWith('Run the task', { clientUserMessageId: stored.clientUserMessageId });
    const at = Date.now();
    f.emit({ type: 'native-lifecycle', lifecycle: { type: 'started', conversationId: thread, turnId: 'wrong-turn', clientUserMessageId: 'wrong-client', at } });
    f.emit({ type: 'native-lifecycle', lifecycle: { type: 'settled', conversationId: thread, turnId: 'wrong-turn', outcome: 'done', at } });
    f.emit({ type: 'native-lifecycle', lifecycle: { type: 'started', conversationId: thread, turnId: 'actual-turn', clientUserMessageId: stored.clientUserMessageId, at } });
    f.emit({ type: 'native-lifecycle', lifecycle: { type: 'question-opened', conversationId: thread, turnId: 'actual-turn', requestId: 'req', itemId: 'item', at } });
    f.emit({ type: 'native-lifecycle', lifecycle: { type: 'question-resolved', conversationId: thread, turnId: 'actual-turn', requestId: 'req', itemId: 'item', at } });
    f.emit({ type: 'native-lifecycle', lifecycle: { type: 'settled', conversationId: thread, turnId: 'actual-turn', outcome: 'done', at } });
    await vi.waitFor(() => expect(observe).toHaveBeenCalledTimes(4));
    expect(observe.mock.calls.map(([event]) => event)).toEqual([
      expect.objectContaining({ activityId: 'activity-one', type: 'started', turnId: 'actual-turn', holderPid: 4321, processGeneration: 1 }),
      expect.objectContaining({ type: 'question-opened', turnId: 'actual-turn', requestId: 'req' }),
      expect.objectContaining({ type: 'question-resolved', turnId: 'actual-turn', requestId: 'req' }),
      expect.objectContaining({ type: 'settled', turnId: 'actual-turn', outcome: 'done' })
    ]);
    expect(invalidate).not.toHaveBeenCalled();
  });

  // command controls never reach the model through a plain delivery path
  it('refuses an unsupported operator control instead of a model turn', async () => {
    const f = await fixture('codex');
    expect(await f.agents.deliver(f.id, '/approve')).toBe('refused');
    expect(f.connection.deliver).not.toHaveBeenCalled();
  });
});
