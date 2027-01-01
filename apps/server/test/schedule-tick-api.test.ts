// croner reads the process zone dynamically; pin it so the due-instant math is deterministic anywhere.
process.env.TZ = 'America/Los_Angeles';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { MaintenanceGate, type MaintenanceCloseProof, type MaintenanceQueueEntry } from '../src/maintenance/gate.js';
import { WorktreeNoteService } from '../src/notes/service.js';
import { QueuedPromptService, promptScope } from '../src/prompts/queue.js';
import type { PushMessage } from '../src/notifications.js';
import { NotificationLifecycle } from '../src/notification-lifecycle.js';
import { createAgentNotificationEvent } from '../src/notification-events.js';
import type { Schedule, ScheduleLastRun, ScheduleTarget } from '../src/schedule/types.js';
import type { Agent } from '../src/domain/models.js';
import { worktreePlace } from '../src/places/places.js';
import { StructuredAgents, type StructuredProcesses, type StructuredRecord } from '../src/transports/structured-agents.js';
import type { StructuredEvent } from '../src/transports/structured.js';
import { testConfig, testProject, testWorktree } from './helpers/config.js';
import { testSocket } from './helpers/discovery-stubs.js';
import { appearingDiscovery, launchFake, recordingTmux, zeroPollDelay } from './helpers/run.js';

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

const auth = { unsign: () => 'session', get: () => ({ id: 'session', csrf: 'csrf' }), csrf: () => true } as never;
const control = { connect: () => true } as never;
const dashboardUpdates = { setLoader: () => {}, refresh: async () => {}, close: () => {} } as never;

const worktree = testWorktree({ id: 'wt-main', projectId: 'proj', label: 'Proj · main', path: '/repo', identity: '/repo', main: true });
const projects = [testProject({ id: 'proj' })];
const codexPane = { id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/repo', worktreeId: 'wt-main', title: 'Ready', kind: 'codex' as const };

// boot and settings-change both precede the Jan-5 due instant, so a tick at Jan-5 10:00 fires it once.
const bootPast = new Date('2026-01-01T00:00:00-08:00');
const oldUpdatedAt = '2026-01-01T00:00:00-08:00';
const tickNow = new Date('2026-01-05T10:00:00-08:00');
const dueInstant = '2026-01-05T17:00:00.000Z';

// a ready browser transport records delivery without contacting a provider
function pushRecorder(): { messages: PushMessage[]; push: never } {
  const messages: PushMessage[] = [];
  return { messages, push: { notify: async (message: PushMessage) => { messages.push(message); }, enabled: true } as never };
}

// seed one Project-keyed scheduled note; `previousAgentId` records a prior Run so a tick can reuse its pane
async function seed(schedule: Partial<Schedule> & { target: ScheduleTarget }, options: { previousAgentId?: string; text?: string } = {}): Promise<{ notes: WorktreeNoteService; queued: QueuedPromptService; noteId: string }> {
  const root = await mkdtemp(join(tmpdir(), 'rac-schedule-tick-')); dirs.push(root);
  const notes = new WorktreeNoteService(join(root, 'notes.json'));
  const created = await notes.create('proj', 'Weekly report');
  const text = options.text ?? 'Draft the weekly report';
  if (text) await notes.update('proj', created!.id, text);
  await notes.setSchedule('proj', created!.id, { cron: '0 9 * * *', kind: 'codex', enabled: true, updatedAt: oldUpdatedAt, ...schedule });
  if (options.previousAgentId !== undefined) await notes.recordLastRun('proj', created!.id, { at: new Date(0).toISOString(), status: 'launched', agentId: options.previousAgentId });
  return { notes, queued: new QueuedPromptService(join(root, 'queue.json')), noteId: created!.id };
}

// share project labels between application config and discovery
async function tickApp(deps: Record<string, unknown>, bootAt = bootPast) {
  return await buildApp(testConfig({ projects }), { auth, control, dashboardUpdates, launchPollDelay: zeroPollDelay, scheduleBootAt: bootAt, ...deps } as never);
}

const lastRunOf = async (notes: WorktreeNoteService, noteId: string) => (await notes.list('proj'))?.find(note => note.id === noteId)?.schedule?.lastRun;

// a discovery that resolves one live agent for the reconcile pass (no fresh launch this tick)
const staticDiscovery = (agent: Agent) => ({
  invalidateWorktrees: () => {},
  // use the same project labels as the application fixture
  projectsNow: () => projects,
  worktreesNow: () => [worktree],
  worktrees: async () => [worktree],
  dashboard: async () => ({ generation: 1, places: [], adapters: {}, agents: [agent], projects: [] }),
  target: async (id: string) => (id === agent.id ? { agent, socket: testSocket } : undefined),
});

// seed a scheduled note already mid-managed-Run (lastRun.status === 'running'), so a tick reconciles it.
// startedAt defaults to now (reconcile measures elapsed against the wall clock), well inside the window.
async function seedRunning(lastRun: Partial<ScheduleLastRun> = {}): Promise<{ notes: WorktreeNoteService; queued: QueuedPromptService; noteId: string }> {
  const base = await seed({ target: { worktreeId: 'wt-main' } });
  await base.notes.recordLastRun('proj', base.noteId, { at: dueInstant, status: 'running', agentId: 'agent-1', startedAt: new Date().toISOString(), sawWorking: false, ...lastRun });
  return base;
}

const mutate = { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: '__Host-rac=x', 'x-csrf-token': 'csrf' };
const runNow = (noteId: string) => ({ method: 'POST' as const, url: `/api/worktrees/wt-main/notes/${noteId}/schedule/run`, headers: mutate });

// create one isolated drain with a frozen queue for reconciliation tests
async function drainingMaintenance(entries: readonly MaintenanceQueueEntry[] = []) {
  const root = await mkdtemp(join(tmpdir(), 'rac-schedule-drain-'));
  dirs.push(root);
  const gate = await MaintenanceGate.load(join(root, 'gate.json'));
  const controller = 'schedule-drain-controller';
  const drain = await gate.beginDrain(controller);
  // fail the fixture before attempting any schedule effect
  if (!drain.ok) throw new Error(drain.reason);
  const frozen = await gate.freezeQueue(drain.epoch, controller, () => entries);
  // fixture-only evidence permits observing the maintenance close boundary
  if (!frozen.ok) throw new Error(frozen.reason);
  const proof = (): MaintenanceCloseProof => ({ settledProofDigest: 'a'.repeat(64), holderProofDigest: 'b'.repeat(64) });
  return { root, gate, closeGate: () => gate.close(drain.epoch, controller, proof) };
}

describe('scheduler tick fires Schedules unattended', () => {
  it('launches fresh at the due instant, records running, pushes nothing, and does not re-fire', async () => {
    const idle: Agent = { ...codexPane, attention: 'finished' };
    const discovery = appearingDiscovery({ worktree, agent: idle, socket: testSocket, working: () => submissions.length > 0 });
    const { messages, push } = pushRecorder();
    const { notes, queued, noteId } = await seed({ target: { worktreeId: 'wt-main' } });
    const attachment = { name: 'scheduled.txt', data: Buffer.from('scheduled').toString('base64') };
    await notes.appendAttachments('proj', noteId, [attachment]);
    const tmux = recordingTmux();
    const launch = launchFake();
    const submissions: unknown[] = [];
    const prompts = { submit: async (_agentId: string, _text: string, attachments: unknown[]) => { submissions.push(attachments); return true; } };
    const server = await tickApp({ notes, queued, tmux, launch, discovery, push, prompts });
    try {
      await server.scheduler.tick(tickNow);
      const lastRun = await lastRunOf(notes, noteId);
      // a managed Run records `running` at the due instant with the watch anchors; it never reuses a pane
      expect(lastRun).toMatchObject({ at: dueInstant, status: 'running', agentId: 'agent-1', sawWorking: false });
      expect(typeof lastRun?.startedAt).toBe('string');
      expect(submissions).toEqual([[attachment]]);
      expect(tmux.pasted.some(text => text.trim() === '/new')).toBe(false);
      // a running Run stays quiet
      expect(messages).toEqual([]);
      // a second tick reconciles the running Run rather than launching a second agent
      await server.scheduler.tick(tickNow);
      expect(launch.kinds).toEqual(['codex']);
      expect(await lastRunOf(notes, noteId)).toMatchObject({ status: 'running' });
    } finally { await server.close(); }
  }, 15_000);

  // keep failure alerts scoped only while their proven launch owner is still live
  it.each(['live', 'attended', 'replaced', 'gone'] as const)('publishes a fresh delivery failure with the %s target', async targetState => {
    const owner: Agent = { ...codexPane, attention: 'finished', recoveryProcessKey: 'launch-owner' };
    const successor: Agent = { ...owner, recoveryProcessKey: 'replacement-owner' };
    const base = appearingDiscovery({ worktree, agent: owner, socket: testSocket });
    const lifecycle = new NotificationLifecycle(null);
    lifecycle.observe([owner]);
    const earlier = createAgentNotificationEvent({
      agentId: owner.id, eventId: 'earlier', eventEpoch: 'fixture-schedule-epoch', eventSequence: 1,
      generatedAt: Date.now(), kind: 'question', url: '/#agent=agent-1'
    });
    const original = { ...lifecycle.reserve(owner, earlier)!, title: 'Earlier alert', body: 'Fixture' };
    let changed = false;
    const discovery = {
      ...base,
      // make the exact replacement visible only after the result reaches persistence
      dashboard: async () => {
        const snapshot = await base.dashboard();
        return changed ? { ...snapshot, agents: targetState === 'replaced' ? [successor] : [] } : snapshot;
      }
    };
    const { messages, push } = pushRecorder();
    const { notes, queued, noteId } = await seed({ target: { worktreeId: 'wt-main' } });
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const record = notes.recordLastRun.bind(notes);
    // hold the failed run across a new physical observation
    vi.spyOn(notes, 'recordLastRun').mockImplementation(async (...args) => {
      entered.resolve();
      await finish.promise;
      return await record(...args);
    });
    const tmux = recordingTmux();
    const prompts = { submit: async () => true, beginAgentMutation: () => () => {} };
    const server = await tickApp({
      notes, queued, tmux, launch: launchFake(), discovery, push, prompts, notificationLifecycle: lifecycle,
      control: { connect: () => true, reservationGeneration: () => 'fixture-generation' }
    });
    try {
      const running = targetState === 'attended' ? server.inject(runNow(noteId)) : server.scheduler.tick(tickNow);
      await entered.promise;
      let replacement;
      // reserve a later real event before the delayed publisher resumes
      if (targetState === 'replaced') {
        lifecycle.observe([successor]);
        replacement = { ...lifecycle.reserve(successor, { ...earlier, eventId: 'replacement', eventSequence: 2 })!, title: 'Successor', body: 'Fixture' };
      }
      changed = targetState === 'replaced' || targetState === 'gone';
      finish.resolve();
      await running;
      expect(await lastRunOf(notes, noteId)).toMatchObject({ status: 'failed', agentId: owner.id });
      expect(tmux.submits).toBeGreaterThan(1);
      // the unsent note stays visible in its pane, and the operator is told
      expect(tmux.closed).toEqual([]);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({ kind: 'schedule', url: '/#agent=agent-1' });
      // the same live owner can acknowledge the failed delivery from the prompt
      if (targetState === 'live' || targetState === 'attended') {
        const message = messages[0]!;
        expect(message).toMatchObject({ agentId: owner.id, cursor: { scopeId: original.cursor!.scopeId } });
        const focus = await server.inject({
          method: 'POST', url: '/api/agents/agent-1/notifications/dismiss', headers: mutate,
          payload: { protocolVersion: 2, cursor: 'cursor' in message ? message.cursor : undefined }
        });
        expect(focus.statusCode).toBe(204);
        expect(lifecycle.allows(message)).toBe(false);
      } else {
        expect(messages[0]).not.toHaveProperty('cursor');
      }
      // the old publication cannot fence or reuse the replacement's scope
      if (replacement !== undefined) {
        expect(lifecycle.allows(original)).toBe(false);
        expect(lifecycle.allows(replacement)).toBe(true);
      }
    } finally { finish.resolve(); await server.close(); }
  }, 15_000);

  it('records running once a re-pressed Enter starts the note', async () => {
    const tmux = recordingTmux();
    const discovery = appearingDiscovery({ worktree, agent: { ...codexPane, attention: 'finished' }, socket: testSocket, working: () => tmux.submits > 0 });
    const { notes, queued, noteId } = await seed({ target: { worktreeId: 'wt-main' } });
    const prompts = { submit: async () => true, beginAgentMutation: () => () => {} };
    const server = await tickApp({ notes, queued, tmux, launch: launchFake(), discovery, prompts });
    try {
      await server.scheduler.tick(tickNow);
      expect(await lastRunOf(notes, noteId)).toMatchObject({ status: 'running', agentId: 'agent-1' });
      expect(tmux.submits).toBe(1);
    } finally { await server.close(); }
  }, 15_000);

  // a reused pane retains dismissal authority only for its exact physical process
  it('attaches a rejected Run now prompt to the verified reused agent', async () => {
    const idle: Agent = { ...codexPane, attention: 'finished', recoveryProcessKey: 'reused-owner' };
    const { notes, queued, noteId } = await seed({ target: { worktreeId: 'wt-main' } }, { previousAgentId: idle.id });
    const lifecycle = new NotificationLifecycle(null);
    const { messages, push } = pushRecorder();
    const launch = launchFake();
    let polls = 0;
    const base = staticDiscovery(idle);
    const prompts = {
      // report the spinner and its completion after the reset is accepted
      submitReset: vi.fn(async () => { polls = 1; return true; }),
      submit: vi.fn().mockResolvedValue(false)
    };
    const discovery = {
      ...base,
      // the reset changes attention but preserves physical ownership
      target: async (id: string) => {
        const current = await base.target(id);
        return current !== undefined && polls > 0 && polls++ === 1 ? { ...current, agent: { ...idle, attention: 'working' as const } } : current;
      }
    };
    const server = await tickApp({ notes, queued, tmux: recordingTmux(), launch, discovery, push, prompts, notificationLifecycle: lifecycle });
    try {
      const response = await server.inject(runNow(noteId));
      expect(response.statusCode).toBe(200);
      expect(response.json().schedule.lastRun).toMatchObject({ status: 'failed', agentId: idle.id, detail: 'the note could not be delivered' });
      expect(prompts.submitReset).toHaveBeenCalledExactlyOnceWith(idle.id, '/new');
      expect(prompts.submit).toHaveBeenCalledOnce();
      expect(launch.kinds).toEqual([]);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({ kind: 'schedule', agentId: idle.id, url: '/#agent=agent-1', cursor: { ordinal: 1 } });
    } finally { await server.close(); }
  });

  it('never pastes the note after a rename the fresh agent did not take', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'rac-schedule-rename-')); dirs.push(configDir);
    const savedConfigDir = process.env.RAC_CLAUDE_CONFIG_DIR;
    // no transcript is ever written, so the rename never reads back
    process.env.RAC_CLAUDE_CONFIG_DIR = configDir;
    const claude: Agent = { ...codexPane, kind: 'claude', conversationId: '11111111-2222-4333-8444-555555555555', attention: 'finished' };
    const discovery = { ...appearingDiscovery({ worktree, agent: claude, socket: testSocket }), conversationId: async () => claude.conversationId, paneDirectory: () => '/repo' };
    const { messages, push } = pushRecorder();
    const { notes, queued, noteId } = await seed({ kind: 'claude', target: { worktreeId: 'wt-main' } });
    const tmux = recordingTmux();
    const submitted: string[] = [];
    const prompts = { submit: async (_agentId: string, text: string) => { submitted.push(text); return true; }, beginAgentMutation: () => () => {}, /* preserve the unwatched lifecycle boundary */ withExternalActivity: async (_id: string, effect: () => unknown | Promise<unknown>) => await effect() };
    const server = await tickApp({ notes, queued, tmux, launch: launchFake(), discovery, push, prompts, conversationNamePollDelay: async () => {} });
    try {
      await server.scheduler.tick(tickNow);
      expect(await lastRunOf(notes, noteId)).toMatchObject({ status: 'failed', detail: 'the agent did not accept input' });
      expect(tmux.pasted).toEqual([expect.stringMatching(/^\/rename ⏰ Weekly report — /u)]);
      expect(tmux.submits).toBe(3);
      expect(submitted).toEqual([]);
      expect(messages).toHaveLength(1);
    } finally {
      await server.close();
      if (savedConfigDir === undefined) delete process.env.RAC_CLAUDE_CONFIG_DIR; else process.env.RAC_CLAUDE_CONFIG_DIR = savedConfigDir;
    }
  }, 15_000);

  it('closes the pane and records completed once a managed Run has finished', async () => {
    const { messages, push } = pushRecorder();
    const { notes, queued, noteId } = await seedRunning({ sawWorking: true });
    const tmux = recordingTmux();
    const server = await tickApp({ notes, queued, tmux, launch: launchFake(), discovery: staticDiscovery({ ...codexPane, attention: 'finished' }), push });
    try {
      await server.scheduler.tick(tickNow);
      const lastRun = await lastRunOf(notes, noteId);
      // the finished pane is closed and recorded completed, dropping the (now dead) agent id; a completed Run stays quiet
      expect(lastRun).toMatchObject({ at: dueInstant, status: 'completed' });
      expect(lastRun?.agentId).toBeUndefined();
      expect(tmux.closed).toEqual(['%1']);
      expect(messages).toEqual([]);
    } finally { await server.close(); }
  });

  // a persisted terminal id cannot authorize teardown after the server loses its launch receipt
  it('settles a restored terminal Run without closing its unproved pane', async () => {
    const { notes, queued, noteId } = await seedRunning({ sawWorking: true });
    const tmux = recordingTmux();
    const launch = { ...launchFake(), observeLaunch: vi.fn() };
    const server = await tickApp({ notes, queued, tmux, launch, discovery: staticDiscovery({ ...codexPane, attention: 'finished' }) });
    try {
      await server.scheduler.tick(tickNow);
      expect(await lastRunOf(notes, noteId)).toMatchObject({ status: 'failed', detail: 'the original run agent could not be verified' });
      expect(tmux.closed).toEqual([]);
      expect(launch.observeLaunch).not.toHaveBeenCalled();
    } finally { await server.close(); }
  });

  // refusal and failure retain ownership until one exact close and terminal write succeed
  it('settles a finished pane during drain only after Close succeeds and the note is durable', async () => {
    const { root, gate, closeGate } = await drainingMaintenance();
    const { notes, queued, noteId } = await seedRunning({ sawWorking: true });
    const structuredAgents = new StructuredAgents({} as never, { file: join(root, 'agents.json'), maintenance: gate });
    const tmux = recordingTmux();
    const close = vi.spyOn(tmux, 'close').mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('pane close failed'));
    const record = notes.recordLastRun.bind(notes);
    let releaseWrite!: () => void;
    let markWriteEntered!: () => void;
    const writePending = new Promise<void>(resolve => { releaseWrite = resolve; });
    const writeEntered = new Promise<'writing'>(resolve => { markWriteEntered = () => resolve('writing'); });
    // let the real note service publish only after checking the live gate
    const write = vi.spyOn(notes, 'recordLastRun').mockImplementation(async (...args) => {
      markWriteEntered();
      await writePending;
      return await record(...args);
    });
    const discovery = staticDiscovery({ ...codexPane, attention: 'finished' });
    const { messages, push } = pushRecorder();
    const server = await tickApp({ notes, queuedPrompts: queued, tmux, discovery, launch: launchFake(), push, structuredAgents, maintenance: gate });
    let finishing: Promise<'finished'> | undefined;
    try {
      // detect unexpected terminalization without waiting on the intentionally blocked write
      for (const attempt of [1, 2]) {
        finishing = server.scheduler.tick(tickNow).then(() => 'finished' as const);
        expect(await Promise.race([writeEntered, finishing])).toBe('finished');
        expect(close).toHaveBeenCalledTimes(attempt);
        expect(await lastRunOf(notes, noteId)).toMatchObject({ status: 'running', agentId: 'agent-1' });
        expect(write).not.toHaveBeenCalled();
        expect(messages).toEqual([]);
      }

      finishing = server.scheduler.tick(tickNow).then(() => 'finished' as const);
      expect(await Promise.race([writeEntered, finishing])).toBe('writing');
      expect(tmux.closed).toEqual(['%1']);
      expect(gate.snapshot()).toMatchObject({ activeAdmissions: 0, activeSettlements: 1 });
      await expect(closeGate()).resolves.toEqual({ ok: false, reason: 'maintenance_leases_active' });
      expect(await lastRunOf(notes, noteId)).toMatchObject({ status: 'running', agentId: 'agent-1' });
      releaseWrite();
      await finishing;

      expect(gate.snapshot().activeSettlements).toBe(0);
      await expect(closeGate()).resolves.toMatchObject({ ok: true });
      await server.scheduler.tick(tickNow);
      expect(await lastRunOf(notes, noteId)).toEqual({ at: dueInstant, status: 'completed' });
      expect(write).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledTimes(3);
    } finally {
      releaseWrite();
      await finishing;
      await server.close();
    }
  });

  // the structured owner must accept only its scheduler's settlement exception
  it('reconciles an exited structured run during drain without admitting an ordinary Close', async () => {
    const { notes, queued, noteId } = await seedRunning();
    const scope = promptScope('agent-1');
    const pending = await queued.enqueue(scope, 'unsent managed-run follow-up', [], { home: worktree.path });
    const { root, gate } = await drainingMaintenance([{ scope, promptId: pending!.id }]);
    const file = join(root, 'agents.json');
    const record: StructuredRecord = {
      id: 'agent-1', kind: 'codex', home: worktree.path, placeId: worktree.id, sandboxed: false,
      lifecycle: 'exited', origin: 'operator', launchedAt: Date.now()
    };
    await writeFile(file, JSON.stringify([record]), { mode: 0o600 });
    const structuredAgents = new StructuredAgents({} as never, { file, maintenance: gate });
    const { messages, push } = pushRecorder();
    const discovery = staticDiscovery({ ...codexPane, id: 'other-agent', attention: 'finished' });
    const tmux = recordingTmux();
    const server = await tickApp({ notes, queuedPrompts: queued, tmux, discovery, push, structuredAgents, maintenance: gate });
    try {
      expect(await structuredAgents.close(record.id)).toBe(false);
      expect(await structuredAgents.turns.closeScheduledRun(record.id)).toBe(false);
      expect(await structuredAgents.has(record.id)).toBe(true);
      await server.scheduler.tick(tickNow);
      expect(await structuredAgents.has(record.id)).toBe(false);
      expect(await lastRunOf(notes, noteId)).toEqual({ at: dueInstant, status: 'failed', detail: 'the agent exited before the run finished' });
      expect(await queued.list(scope)).toEqual([]);
      expect(await notes.list('proj')).toContainEqual(expect.objectContaining({ text: expect.stringContaining('unsent managed-run follow-up') }));
      expect(tmux.closed).toEqual([]);
      expect(messages).toHaveLength(1);
      await server.scheduler.tick(tickNow);
      expect(messages).toHaveLength(1);
    } finally { await server.close(); }
  });

  // restoring a note's Agent id cannot adopt its holder or undelivered input
  it('leaves a restored native holder and queue intact after reattach fails', async () => {
    const { notes, queued, noteId } = await seedRunning({ sawWorking: true });
    const root = await mkdtemp(join(tmpdir(), 'rac-schedule-restored-holder-'));
    dirs.push(root);
    const gate = await MaintenanceGate.load(join(root, 'gate.json'));
    const file = join(root, 'agents.json');
    const holder = {
      agentId: 'agent-1', socket: '/fixture/holder', pane: '%9', pid: 4242, startTime: '111',
      nativeProof: { kind: 'codex' as const, processLaunchGeneration: 'a'.repeat(64), processProofId: 'proof_123456789012345678901234',
        contextClass: 'b'.repeat(64), admittedAt: new Date().toISOString() }
    };
    const record: StructuredRecord = {
      id: holder.agentId, kind: 'codex', home: worktree.path, placeId: worktree.id, sandboxed: false,
      lifecycle: 'live', origin: 'operator', holder, launchedAt: Date.now(), processGeneration: 1, conversationId: 'restored-thread'
    };
    await writeFile(file, JSON.stringify([record]), { mode: 0o600 });
    const attach = vi.fn(async () => undefined);
    const stop = vi.fn(async () => {});
    const holderRunning = vi.fn(async () => true);
    const structuredAgents = new StructuredAgents({
      attach, stop, holderRunning, start: async () => undefined, stderr: async () => undefined
    }, { file, maintenance: gate });
    await structuredAgents.reattach();
    expect(attach).toHaveBeenCalledOnce();
    expect(holderRunning).toHaveBeenCalledExactlyOnceWith(holder);
    expect((await structuredAgents.agent(record.id))?.structured).toMatchObject({ lifecycle: 'failed', nativeHolderReconnect: true });
    const scope = promptScope(record.id);
    const pending = (await queued.enqueue(scope, 'restored native work stays queued', [], { home: worktree.path }))!;
    const drain = await gate.beginDrain('restored-run-drain');
    // obtain the real scheduled settlement context for a frozen queue
    if (!drain.ok) throw new Error(drain.reason);
    expect((await gate.freezeQueue(drain.epoch, 'restored-run-drain', () => [{ scope, promptId: pending.id }])).ok).toBe(true);
    const launch = { ...launchFake(), observeLaunch: vi.fn() };
    const discovery = staticDiscovery({ ...codexPane, id: 'other-agent', attention: 'finished' });
    const server = await tickApp({ notes, queuedPrompts: queued, discovery, launch, structuredAgents, maintenance: gate });
    try {
      await server.scheduler.tick(tickNow);
      expect(stop).not.toHaveBeenCalled();
      expect(JSON.parse(await readFile(file, 'utf8'))).toContainEqual(expect.objectContaining({ id: record.id, holder, lifecycle: 'failed' }));
      expect(await queued.list(scope)).toContainEqual(expect.objectContaining({ id: pending.id }));
      expect(await notes.list('proj')).not.toContainEqual(expect.objectContaining({ text: pending.text }));
      expect(await lastRunOf(notes, noteId)).toEqual({ at: dueInstant, status: 'failed', detail: 'the original run agent could not be verified' });
    } finally { await server.close(); }
  });

  // drive provider-reported exits through a Run launched by the current controller
  it.each(['original', 'unproved', 'successor', 'successor before census'] as const)('preserves exact scheduled holder ownership (%s)', async exit => {
    const { notes, queued, noteId } = await seed({ target: { worktreeId: worktree.id } });
    const root = await mkdtemp(join(tmpdir(), 'rac-schedule-native-'));
    dirs.push(root);
    const gate = await MaintenanceGate.load(join(root, 'gate.json'));
    const stop = vi.fn(async () => {});
    const check = Promise.withResolvers<boolean>();
    const holderRunning = vi.fn(async () => exit === 'original' ? await check.promise : exit === 'unproved');
    const deliver = vi.fn(async () => 'started' as const);
    let emit: ((event: StructuredEvent) => void) | undefined;
    let pid = 4242;
    const processes: StructuredProcesses = {
      // report each exact process separately while retaining the provider's Agent id
      start: async (launch, events) => {
        emit = events;
        events({ type: 'report', report: { loaded: true, version: '1.0.0', nonce: launch.nonce, sandbox: { engaged: false } } });
        return {
          holder: { agentId: launch.id, socket: '/fixture/holder', pane: '%9', pid: pid++, startTime: '111' },
          connection: { close: () => {}, deliver, renameConversation: async () => true } as never
        };
      },
      // allow the explicit same-Agent restart through the provider's admission seam
      admitNative: async kind => ({
        kind, processLaunchGeneration: 'a'.repeat(64), processProofId: 'proof_123456789012345678901234',
        contextClass: 'b'.repeat(64), admittedAt: new Date().toISOString()
      }),
      attach: async () => undefined, stderr: async () => undefined, holderRunning, stop
    };
    const structuredAgents = new StructuredAgents(processes, { file: join(root, 'agents.json'), maintenance: gate });
    let id: string | undefined;
    let attemptedReplacement = false;
    const launch = {
      ...launchFake(),
      // launch through the real structured owner and return its new id internally
      launch: async () => (id = await structuredAgents.launch(worktreePlace(worktree), 'codex')) !== undefined,
      // model the receipt that LaunchService returns for the allocated native id
      observeLaunch: async (start: () => Promise<boolean>) => ({
        launched: await start(), receipt: { matches: (agent: Agent) => agent.id === id, current: async () => true }
      })
    };
    const discovery = {
      ...staticDiscovery(codexPane),
      // discover real provider rows without relying on a terminal inventory
      dashboard: async () => {
        // replace the first holder after allocation but before publishing its first census row
        if (exit === 'successor before census' && id !== undefined && !attemptedReplacement) {
          attemptedReplacement = true;
          await structuredAgents.restart(id);
        }
        return {
          generation: 1, places: [], adapters: {}, projects: [],
          agents: (await structuredAgents.agents()).map(agent => ({ ...agent, worktreeId: worktree.id }))
        };
      }
    };
    const server = await tickApp({ notes, queuedPrompts: queued, discovery, launch, structuredAgents, maintenance: gate });
    try {
      await server.scheduler.tick(tickNow);
      // an ID-only launch must not send or reassign a prompt to a pre-census successor
      if (exit === 'successor before census') {
        expect(await structuredAgents.processGeneration(id!)).toBe(2);
        expect(deliver).not.toHaveBeenCalled();
        expect(await queued.list(promptScope(id!))).toEqual([]);
        expect(await lastRunOf(notes, noteId)).toMatchObject({ status: 'failed' });
        expect((await structuredAgents.agent(id!))?.structured?.lifecycle).toBe('live');
        expect(stop).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pid: 4242 }), expect.anything());
        return;
      }
      expect(await lastRunOf(notes, noteId)).toMatchObject({ status: 'running', agentId: id });
      expect(deliver).toHaveBeenCalledOnce();
      const original = (await structuredAgents.agent(id!))!;
      expect(original.structured?.lifecycle).toBe('live');
      // finish the initial turn so an explicit restart can exercise a successor under the same Agent id
      if (exit === 'successor') {
        emit!({ type: 'turn', turn: { type: 'settled', message: 'Done' } });
        expect(await structuredAgents.restart(id!)).toBe(true);
        expect(await structuredAgents.processGeneration(id!)).toBe(2);
        stop.mockClear();
      }
      const scope = promptScope(id!);
      const pending = (await queued.enqueue(scope, 'retain undelivered native Run work', [], { home: worktree.path }))!;
      const drain = await gate.beginDrain('native-run-drain');
      expect(drain.ok).toBe(true);
      // freeze the unsent note before proving the selected holder's exit
      if (!drain.ok) throw new Error(drain.reason);
      expect((await gate.freezeQueue(drain.epoch, 'native-run-drain', () => [{ scope, promptId: pending.id }])).ok).toBe(true);
      emit!({ type: 'exited' });
      // a disconnected active Turn must wait for the exact absence check
      if (exit === 'original') {
        await vi.waitFor(() => expect(holderRunning).toHaveBeenCalledOnce());
        await server.scheduler.tick(tickNow);
        expect(await lastRunOf(notes, noteId)).toMatchObject({ status: 'running', agentId: id });
        expect(stop).not.toHaveBeenCalled();
        check.resolve(false);
      }
      await vi.waitFor(async () => expect((await structuredAgents.agent(id!))?.structured?.lifecycle).toBe(exit === 'unproved' ? 'failed' : 'exited'));
      expect((await structuredAgents.agent(id!))?.recoveryProcessKey).not.toBe(original.recoveryProcessKey);
      expect(holderRunning).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pid: exit === 'successor' ? 4243 : 4242 }));
      await server.scheduler.tick(tickNow);
      // only an exact witnessed close recovers the undelivered queued note
      if (exit === 'original') {
        expect(await lastRunOf(notes, noteId)).toEqual({ at: dueInstant, status: 'failed', detail: 'the agent exited before the run finished' });
        expect(await structuredAgents.has(id!)).toBe(false);
        expect(await queued.list(scope)).toEqual([]);
        expect(await notes.list('proj')).toContainEqual(expect.objectContaining({ text: expect.stringContaining(pending.text) }));
        expect(stop).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pid: 4242 }), expect.anything());
      } else {
        expect(await lastRunOf(notes, noteId)).toEqual({ at: dueInstant, status: 'failed', detail: 'the original run agent could not be verified' });
        expect(await structuredAgents.has(id!)).toBe(true);
        expect(await queued.list(scope)).toContainEqual(expect.objectContaining({ id: pending.id }));
        expect(stop).not.toHaveBeenCalled();
      }
    } finally { check.resolve(false); await server.close(); }
  });

  // a closed epoch freezes both progress writes and holder mutations
  it('leaves an active schedule untouched while maintenance is closed', async () => {
    const { root, gate, closeGate } = await drainingMaintenance();
    const { notes, queued, noteId } = await seedRunning();
    const structuredAgents = new StructuredAgents({} as never, { file: join(root, 'agents.json'), maintenance: gate });
    const discovery = staticDiscovery({ ...codexPane, attention: 'working', title: '⠋ Working' });
    const tmux = recordingTmux();
    const server = await tickApp({ notes, queuedPrompts: queued, tmux, discovery, structuredAgents, maintenance: gate });
    try {
      await expect(closeGate()).resolves.toMatchObject({ ok: true });
      await server.scheduler.tick(tickNow);
      expect(await lastRunOf(notes, noteId)).toMatchObject({ status: 'running', agentId: 'agent-1', sawWorking: false });
      expect(tmux.closed).toEqual([]);
    } finally { await server.close(); }
  });

  it('keeps the exact pane through a question, notifies once, and closes only after an explicit answer resumes and finishes', async () => {
    const { messages, push } = pushRecorder();
    const { notes, queued, noteId } = await seedRunning({ sawWorking: true });
    const tmux = recordingTmux();
    let observed: Agent = { ...codexPane, attention: 'question', recoveryProcessKey: 'question-owner' };
    const base = staticDiscovery(observed);
    const discovery = { ...base, target: async (id: string) => (id === observed.id ? { agent: observed, socket: testSocket } : undefined) };
    const server = await tickApp({ notes, queued, tmux, launch: launchFake(), discovery, push });
    try {
      await server.scheduler.tick(tickNow);
      expect(await lastRunOf(notes, noteId)).toMatchObject({ at: dueInstant, status: 'needs-input', detail: 'the run is waiting for an answer', agentId: 'agent-1' });
      expect(tmux.closed).toEqual([]);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({ kind: 'schedule', title: 'Scheduled run needs input in Proj', body: 'Weekly report · the run is waiting for an answer', tag: `schedule-${noteId}`, url: '/#agent=agent-1', agentId: 'agent-1', cursor: { ordinal: 1, proof: expect.any(String), eventHash: expect.any(String) } });
      // the exact question target must not be replaced by its worktree destination
      expect(messages[0]).not.toHaveProperty('worktreeId');

      // repeated ticks preserve the unanswered question without duplicate notifications
      await server.scheduler.tick(tickNow);
      expect(await lastRunOf(notes, noteId)).toMatchObject({ status: 'needs-input', agentId: 'agent-1' });
      expect(messages).toHaveLength(1);
      expect(tmux.closed).toEqual([]);
      expect((await server.inject(runNow(noteId))).statusCode).toBe(409);

      // an explicit operator answer makes the exact holder work again
      observed = { ...observed, attention: 'working', title: '⠋ Working' };
      await server.scheduler.tick(tickNow);
      expect(await lastRunOf(notes, noteId)).toMatchObject({ status: 'running', agentId: 'agent-1', sawWorking: true });
      expect(tmux.closed).toEqual([]);

      observed = { ...observed, attention: 'finished', title: 'Ready' };
      await server.scheduler.tick(tickNow);
      expect(await lastRunOf(notes, noteId)).toMatchObject({ status: 'completed' });
      expect(tmux.closed).toEqual(['%1']);
      expect(messages).toHaveLength(1);
    } finally { await server.close(); }
  });

  it('records failed when the managed pane is gone before the run finished', async () => {
    const { messages, push } = pushRecorder();
    const { notes, queued, noteId } = await seedRunning({ sawWorking: true });
    // the remembered agent id resolves to nothing (a manual stop, crash, or restart that outlived it)
    const discovery = staticDiscovery({ ...codexPane, id: 'someone-else', attention: 'finished' });
    const server = await tickApp({ notes, queued, tmux: recordingTmux(), launch: launchFake(), discovery, push });
    try {
      await server.scheduler.tick(tickNow);
      expect(await lastRunOf(notes, noteId)).toMatchObject({ status: 'failed', detail: 'the agent was closed before the run finished' });
      expect(messages).toEqual([{ kind: 'schedule', title: 'Scheduled run failed in Proj', body: 'Weekly report · the agent was closed before the run finished', tag: `schedule-${noteId}`, url: '/#worktree=wt-main', worktreeId: 'wt-main' }]);
    } finally { await server.close(); }
  });

  it('closes the pane and records timed-out when a managed Run overruns the max', async () => {
    const { messages, push } = pushRecorder();
    const overran = new Date(Date.now() - 31 * 60 * 1_000).toISOString();
    const { notes, queued, noteId } = await seedRunning({ sawWorking: true, startedAt: overran });
    const tmux = recordingTmux();
    const server = await tickApp({ notes, queued, tmux, launch: launchFake(), discovery: staticDiscovery({ ...codexPane, attention: 'working', title: '⠋ Working' }), push });
    try {
      await server.scheduler.tick(tickNow);
      expect(await lastRunOf(notes, noteId)).toMatchObject({ status: 'timed-out' });
      expect(tmux.closed).toEqual(['%1']);
      expect(messages[0]).toMatchObject({ kind: 'schedule', title: 'Scheduled run timed out in Proj' });
    } finally { await server.close(); }
  });

  it('flips sawWorking while a managed Run is still working, without closing it or notifying', async () => {
    const { messages, push } = pushRecorder();
    const { notes, queued, noteId } = await seedRunning({ sawWorking: false });
    const tmux = recordingTmux();
    const server = await tickApp({ notes, queued, tmux, launch: launchFake(), discovery: staticDiscovery({ ...codexPane, attention: 'working', title: '⠋ Working' }), push });
    try {
      await server.scheduler.tick(tickNow);
      expect(await lastRunOf(notes, noteId)).toMatchObject({ status: 'running', sawWorking: true, agentId: 'agent-1' });
      expect(tmux.closed).toEqual([]);
      expect(messages).toEqual([]);
    } finally { await server.close(); }
  });

  it('pushes a schedule notification for a failed Run, deep-linking to the Worktree when there is no pane', async () => {
    const { messages, push } = pushRecorder();
    const { notes, queued, noteId } = await seed({ target: { worktreeId: 'wt-main' } });
    const discovery = appearingDiscovery({ worktree, agent: { ...codexPane, attention: 'finished' }, socket: testSocket });
    const server = await tickApp({ notes, queued, tmux: recordingTmux(), launch: launchFake({ refuse: true }), discovery, push });
    try {
      await server.scheduler.tick(tickNow);
      expect(await lastRunOf(notes, noteId)).toMatchObject({ at: dueInstant, status: 'failed', detail: 'launch refused' });
      expect(messages).toEqual([{ kind: 'schedule', title: 'Scheduled run failed in Proj', body: 'Weekly report · launch refused', tag: `schedule-${noteId}`, url: '/#worktree=wt-main', worktreeId: 'wt-main' }]);
    } finally { await server.close(); }
  });

  it('drops the closed pane id when a fresh launch is blocked, deep-linking the notification to the Worktree', async () => {
    const { messages, push } = pushRecorder();
    const { notes, queued, noteId } = await seed({ target: { worktreeId: 'wt-main' }, kind: 'claude' });
    const claude: Agent = { id: 'agent-9', pane: { paneId: '%9', sessionId: 'socket:$9', socketFingerprint: 'socket' }, home: '/repo', worktreeId: 'wt-main', title: 'Ready', kind: 'claude', attention: 'finished' };
    const discovery = appearingDiscovery({ worktree, agent: claude, socket: testSocket });
    // Claude's readiness sees the Quick safety check dialog and blocks; runFresh then closes the pane
    const tmux = recordingTmux({ capture: () => 'Quick safety check: Is this a project you trust?' });
    const server = await tickApp({ notes, queued, tmux, launch: launchFake(), discovery, push });
    try {
      await server.scheduler.tick(tickNow);
      const lastRun = await lastRunOf(notes, noteId);
      expect(lastRun).toMatchObject({ at: dueInstant, status: 'failed' });
      // the created pane was torn down, so no dead agent id is remembered or deep-linked
      expect(lastRun?.agentId).toBeUndefined();
      expect(tmux.closed).toEqual(['%9']);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({ kind: 'schedule', title: 'Scheduled run failed in Proj', url: '/#worktree=wt-main', worktreeId: 'wt-main' });
    } finally { await server.close(); }
  }, 15_000);

  it('does not fire a Schedule whose updatedAt is still ahead of the tick', async () => {
    const { messages, push } = pushRecorder();
    // created at 9:30, after today's 9:00: its first run is tomorrow, so a 10:00 tick fires nothing
    const { notes, queued, noteId } = await seed({ target: { worktreeId: 'wt-main' }, updatedAt: '2026-01-05T09:30:00-08:00' }, { previousAgentId: 'agent-1' });
    const idle: Agent = { ...codexPane, attention: 'finished' };
    const discovery = appearingDiscovery({ worktree, agent: idle, socket: testSocket });
    const server = await tickApp({ notes, queued, tmux: recordingTmux(), launch: launchFake(), discovery, push });
    try {
      await server.scheduler.tick(tickNow);
      expect(await lastRunOf(notes, noteId)).toMatchObject({ status: 'launched', agentId: 'agent-1', at: new Date(0).toISOString() });
      expect(messages).toEqual([]);
    } finally { await server.close(); }
  });

  it('never replays a missed instant after a fresh boot', async () => {
    const { messages, push } = pushRecorder();
    const { notes, queued, noteId } = await seed({ target: { worktreeId: 'wt-main' } });
    const discovery = appearingDiscovery({ worktree, agent: { ...codexPane, attention: 'finished' }, socket: testSocket });
    // booted Jan-6 00:00, after the Jan-5 09:00 instant; a Jan-6 08:00 tick must not replay Jan-5
    const server = await tickApp({ notes, queued, tmux: recordingTmux(), launch: launchFake(), discovery, push }, new Date('2026-01-06T00:00:00-08:00'));
    try {
      await server.scheduler.tick(new Date('2026-01-06T08:00:00-08:00'));
      expect(await lastRunOf(notes, noteId)).toBeUndefined();
      expect(messages).toEqual([]);
    } finally { await server.close(); }
  });

  it('never fires a disabled Schedule', async () => {
    const { messages, push } = pushRecorder();
    const { notes, queued, noteId } = await seed({ target: { worktreeId: 'wt-main' }, enabled: false });
    const discovery = appearingDiscovery({ worktree, agent: { ...codexPane, attention: 'finished' }, socket: testSocket });
    const server = await tickApp({ notes, queued, tmux: recordingTmux(), launch: launchFake(), discovery, push });
    try {
      await server.scheduler.tick(tickNow);
      expect(await lastRunOf(notes, noteId)).toBeUndefined();
      expect(messages).toEqual([]);
    } finally { await server.close(); }
  });

  it('skips a tick for a Schedule whose Run now is still in flight, via the shared flight guard', async () => {
    const { notes, queued, noteId } = await seed({ target: { worktreeId: 'wt-main' } });
    const tmux = recordingTmux();
    const discovery = appearingDiscovery({ worktree, agent: { ...codexPane, attention: 'finished' }, socket: testSocket, working: () => tmux.submits > 0 });
    // gate the fresh launch so Run now stays in flight (holding the shared flight key) while we tick
    let releaseLaunch!: () => void;
    const launchGate = new Promise<void>(resolve => { releaseLaunch = resolve; });
    const launched: string[] = [];
    const launch = { launch: async (_id: string, kind?: string) => { launched.push(kind ?? 'codex'); await launchGate; return true; }, launchProjectDirectory: async () => true, launchHome: async () => true, isLaunchableKind: () => true };
    const server = await tickApp({ notes, queued, tmux, launch, discovery });
    try {
      const runNowResponse = server.inject(runNow(noteId));
      // wait until Run now has entered the (gated) launch, so its flight key is held
      await expect.poll(() => launched.length).toBe(1);
      // a tick for the same Schedule must see the in-flight guard and not launch a second agent
      await server.scheduler.tick(tickNow);
      expect(launched).toEqual(['codex']);
      releaseLaunch();
      expect((await runNowResponse).json().schedule.lastRun).toMatchObject({ status: 'launched' });
    } finally { await server.close(); }
  }, 15_000);
});
