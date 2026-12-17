import { expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildApp } from '../src/app.js';
import type { ValidatedConfig } from '../src/config/schema.js';
import { DeviceService } from '../src/auth/devices.js';
import { MaintenanceGate } from '../src/maintenance/gate.js';
import { QueuedPromptService } from '../src/prompts/queue.js';
import { NativeReplySuggestionRuntime } from '../src/reply-suggestions/native-runtime.js';
import type { NativeReplySuggestionSource } from '../src/reply-suggestions/types.js';
import type { ReplySuggestionService } from '../src/reply-suggestions/service.js';
import { StructuredAgents } from '../src/transports/structured-agents.js';
import { authenticatedHeaders, testAuthService } from './helpers/auth.js';
import { nativeReadinessFixture } from './helpers/native-compatibility.js';

const config: ValidatedConfig = {
  name: 'Maintenance test',
  remoteServers: [],
  listen: { host: '127.0.0.1', port: 8787 },
  publicOrigin: new URL('https://agents.example.com'),
  trustedProxyIps: new Set(['127.0.0.1']),
  pollIntervalMs: 500,
  adapters: {},
  projects: []
};

// exercise the real HTTP routing/auth boundary without contacting any actual holder
it('holds an admitted API operation through drain and preserves only explicit pending-question settlement', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'rac-maintenance-app-'));
  const gate = await MaintenanceGate.load(join(directory, 'gate.json'));
  const agents = new StructuredAgents({} as never, { file: join(directory, 'agents.json'), maintenance: gate });
  vi.spyOn(agents, 'has').mockResolvedValue(true);
  let release!: () => void;
  let entered!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const resume = vi.spyOn(agents, 'resume').mockImplementation(async () => { entered(); await pending; return true; });
  const answer = vi.spyOn(agents, 'answerNative').mockResolvedValue(true);
  const app = await buildApp(config, {
    maintenance: gate,
    auth: await testAuthService(),
    devices: new DeviceService(join(directory, 'devices.json')),
    nativeCodexRuntime: nativeReadinessFixture(),
    queuedPrompts: new QueuedPromptService(join(directory, 'queue.json')),
    structuredAgents: agents
  });
  try {
    const headers = await authenticatedHeaders(app);
    const admitted = app.inject({ method: 'POST', url: '/api/agents/native/resume', headers }).then(response => response);
    await started;
    const controller = 'fixture-controller';
    const drain = await gate.beginDrain(controller);
    if (!drain.ok) throw new Error(drain.reason);
    expect((await app.inject({ method: 'POST', url: '/api/agents/native/resume', headers })).json()).toMatchObject({ error: 'maintenance_in_progress', reason: 'maintenance_draining' });
    expect(resume).toHaveBeenCalledTimes(1);
    expect((await gate.freezeQueue(drain.epoch, controller, () => [])).ok).toBe(false);
    release();
    expect((await admitted).statusCode).toBe(204);
    expect((await gate.freezeQueue(drain.epoch, controller, () => [])).ok).toBe(true);
    // the pending-question exception still runs the original browser and CSRF checks
    const question = { questionId: 'question-1', answers: { choice: 'Yes' } };
    expect((await app.inject({ method: 'POST', url: '/api/agents/native/question', headers: { ...headers, 'x-csrf-token': 'wrong' }, payload: question })).statusCode).toBe(403);
    expect(answer).not.toHaveBeenCalled();
    expect((await app.inject({ method: 'POST', url: '/api/agents/native/question', headers, payload: question })).statusCode).toBe(204);
    expect(answer).toHaveBeenCalledWith('native', 'question-1', { choice: 'Yes' }, true);
    // proof digests are fixture-only, not live holder evidence
    const closed = await gate.close(drain.epoch, controller, () => ({ settledProofDigest: 'a'.repeat(64), holderProofDigest: 'b'.repeat(64) }));
    expect(closed.ok).toBe(true);
    expect((await app.inject({ method: 'POST', url: '/api/agents/native/question', headers, payload: question })).statusCode).toBe(503);
    expect(answer).toHaveBeenCalledTimes(1);
    expect((await app.inject({ method: 'GET', url: '/api/auth/session', headers })).statusCode).toBe(200);
  } finally {
    release();
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});


const suggestedReplies = [{ label: 'Run local test', text: 'Run the local test.' }];

// exercise production suggestion composition while replacing only the native boundary
async function replyFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'rac-maintenance-replies-'));
  const gate = await MaintenanceGate.load(join(directory, 'gate.json'));
  const agents = new StructuredAgents({} as never, { file: join(directory, 'agents.json'), maintenance: gate });
  const source = vi.spyOn(agents, 'replySuggestionSource').mockImplementation(async agentId => ({
    kind: 'codex', transport: 'structured', agentId, identity: `response-${agentId}`,
    sourceGeneration: 1, processGeneration: 1, runtimeGeneration: 'fixture-runtime', conversationId: agentId,
    model: { model: 'test-model', effort: 'high' }, nativeModel: { provider: 'openai', id: 'test-model' },
    nativeScope: { kind: 'codex', program: '/fixture/codex', home: directory, configDir: directory, process: { pid: 1, startTime: '1' }, fingerprint: 'fixture' },
    messages: [{ id: 'assistant-1', role: 'assistant', text: 'The local test is ready.' }]
  } satisfies NativeReplySuggestionSource));
  const route = vi.spyOn(NativeReplySuggestionRuntime.prototype, 'routeFingerprint').mockResolvedValue('fixture-route');
  const generate = vi.spyOn(NativeReplySuggestionRuntime.prototype, 'generate').mockResolvedValue(suggestedReplies);
  let service!: ReplySuggestionService;
  const discovery = {
    projectsNow: () => [], worktreesNow: () => [],
    dashboard: async () => ({ agents: [], projects: [], places: [] }),
    // capture the real app-owned coordinator rather than replacing its admission callback
    useReplySuggestions: (value: ReplySuggestionService) => { service = value; }
  };
  const app = await buildApp({ ...config, replySuggestions: true }, {
    maintenance: gate, auth: await testAuthService(), devices: new DeviceService(join(directory, 'devices.json')),
    nativeCodexRuntime: nativeReadinessFixture(), queuedPrompts: new QueuedPromptService(join(directory, 'queue.json')),
    structuredAgents: agents, discovery: discovery as never
  });
  // release app-owned resources and restore only this fixture's runtime replacements
  const close = async () => {
    await app.close();
    source.mockRestore(); route.mockRestore(); generate.mockRestore();
    await rm(directory, { recursive: true, force: true });
  };
  return { gate, service, generate, close };
}

// refused work remains due even when a live caller context predates the drain
it('retries an unchanged response after maintenance refusal and reopening', async () => {
  const f = await replyFixture();
  let epoch = '';
  try {
    await f.gate.withAdmission(async () => {
      const drain = await f.gate.beginDrain('fixture-controller');
      if (!drain.ok) throw new Error(drain.reason);
      epoch = drain.epoch;
      const key = (await f.service.prepare('codex-1'))!;
      await f.service.request('codex-1', key, () => true);
      expect(f.generate).not.toHaveBeenCalled();
      expect(f.gate.snapshot()).toMatchObject({ activeAdmissions: 1, phase: 'draining' });
    });
    expect((await f.gate.abortDrain(epoch, 'fixture-controller')).ok).toBe(true);
    const key = (await f.service.prepare('codex-1'))!;
    expect(await f.service.request('codex-1', key, () => true)).toMatchObject({ status: 'ready', suggestions: suggestedReplies });
    expect(f.generate).toHaveBeenCalledTimes(1);
    expect(f.gate.snapshot().activeAdmissions).toBe(0);
  } finally { await f.close(); }
});

// queued refusal must not consume a model attempt when maintenance interrupts dispatch
it('retries pre-drain queued suggestions after reopening', async () => {
  const f = await replyFixture();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  f.generate.mockImplementation(async current => {
    // hold the two admitted providers while the third response waits for capacity
    if (current.agentId !== 'codex-3') await held;
    return suggestedReplies;
  });
  try {
    const keys = await Promise.all(['codex-1', 'codex-2', 'codex-3'].map(id => /* schedule independent completed responses */ f.service.prepare(id)));
    await vi.waitFor(() => expect(f.generate).toHaveBeenCalledTimes(2));
    const drain = await f.gate.beginDrain('fixture-controller');
    if (!drain.ok) throw new Error(drain.reason);
    const waiting = f.service.request('codex-3', keys[2]!, () => true);
    release();
    expect(await waiting).toEqual({ status: 'stale' });
    expect(f.generate).toHaveBeenCalledTimes(2);
    expect(f.gate.snapshot().activeAdmissions).toBe(0);
    expect((await f.gate.abortDrain(drain.epoch, 'fixture-controller')).ok).toBe(true);
    const key = (await f.service.prepare('codex-3'))!;
    expect(await f.service.request('codex-3', key, () => true)).toMatchObject({ status: 'ready', suggestions: suggestedReplies });
    expect(f.generate).toHaveBeenCalledTimes(3);
  } finally { release(); await f.close(); }
});

// timeout settles readers but the provider still owns its lease until actual settlement
it.each(['success', 'failure'] as const)('holds maintenance admission through ignored abort and provider %s', async outcome => {
  const f = await replyFixture();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let signal: AbortSignal | undefined;
  f.generate.mockImplementation(async (_current, abort) => {
    signal = abort;
    await held;
    // a rejected provider must release the same lease as a successful provider
    if (outcome === 'failure') throw new Error('fixture provider failure');
    return suggestedReplies;
  });
  try {
    vi.useFakeTimers();
    const key = (await f.service.prepare('codex-1'))!;
    await vi.advanceTimersByTimeAsync(0);
    expect(f.generate).toHaveBeenCalledTimes(1);
    expect(f.gate.snapshot().activeAdmissions).toBe(1);
    const drain = await f.gate.beginDrain('fixture-controller');
    if (!drain.ok) throw new Error(drain.reason);
    const waiting = f.service.request('codex-1', key, () => true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await waiting).toMatchObject({ status: 'ready', suggestions: [], timedOut: true });
    expect(signal?.aborted).toBe(true);
    expect(f.gate.snapshot().activeAdmissions).toBe(1);
    expect((await f.gate.freezeQueue(drain.epoch, 'fixture-controller', () => [])).ok).toBe(false);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.gate.snapshot().activeAdmissions).toBe(0);
    expect((await f.gate.freezeQueue(drain.epoch, 'fixture-controller', () => [])).ok).toBe(true);
  } finally { release(); vi.useRealTimers(); await f.close(); }
});
