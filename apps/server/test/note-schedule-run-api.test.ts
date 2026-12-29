import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { WorktreeNoteService } from '../src/notes/service.js';
import { QueuedPromptService } from '../src/prompts/queue.js';
import { PromptService, type PromptAttachment } from '../src/prompts/service.js';
import type { Schedule, ScheduleTarget } from '../src/schedule/types.js';
import type { Agent, Dashboard } from '../src/domain/models.js';
import { testConfig, testProject, testWorktree } from './helpers/config.js';
import { testSocket } from './helpers/discovery-stubs.js';
import { appearingDiscovery, launchFake, recordingTmux, reuseWorld, zeroPollDelay } from './helpers/run.js';
import { StructuredAgents } from '../src/transports/structured-agents.js';
import { NativeStructuredLaunchError } from '../src/transports/native-launch-error.js';
import type { LaunchedPane } from '../src/tmux/adapter.js';

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

const auth = { unsign: () => 'session', get: () => ({ id: 'session', csrf: 'csrf' }), csrf: () => true } as never;
const control = { connect: () => true } as never;
const host = 'agents.example.com';
const mutate = { host, origin: `https://${host}`, cookie: '__Host-rac=x', 'x-csrf-token': 'csrf' };
const dashboardUpdates = { setLoader: () => {}, refresh: async () => {}, close: () => {} } as never;

const worktree = testWorktree({ id: 'wt-main', projectId: 'proj', label: 'Proj · main', path: '/repo', identity: '/repo', main: true });
const codexPane = { id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/repo', worktreeId: 'wt-main', title: 'Ready', kind: 'codex' as const };
const claudePane = { ...codexPane, kind: 'claude' as const };

// seed a scheduled note and expose its file for fresh-service reads
async function scheduledNote(schedule: Partial<Schedule> & { target: ScheduleTarget }, previousAgentId?: string, text = 'Draft the weekly report'): Promise<{ notes: WorktreeNoteService; queued: QueuedPromptService; noteId: string; file: string }> {
  const root = await mkdtemp(join(tmpdir(), 'rac-schedule-run-')); dirs.push(root);
  const file = join(root, 'notes.json');
  const notes = new WorktreeNoteService(file);
  const created = await notes.create('proj');
  if (text) await notes.update('proj', created!.id, text);
  await notes.setSchedule('proj', created!.id, { cron: '0 9 * * *', kind: 'codex', enabled: true, updatedAt: new Date().toISOString(), ...schedule });
  if (previousAgentId !== undefined) await notes.recordLastRun('proj', created!.id, { at: new Date(0).toISOString(), status: 'launched', agentId: previousAgentId });
  return { notes, queued: new QueuedPromptService(join(root, 'queue.json')), noteId: created!.id, file };
}

const defaultProjects = [testProject({ id: 'proj' })];
async function runApp({ queued, projects = defaultProjects, ...deps }: Record<string, unknown>) {
  // pass the per-test queue under the key buildApp reads, so tests never share the default file
  return await buildApp(testConfig({ publicOrigin: new URL(`https://${host}`), projects: projects as never }), { auth, control, dashboardUpdates, launchPollDelay: zeroPollDelay, queuedPrompts: queued, ...deps } as never);
}

const runNow = (noteId: string, worktreeId = 'wt-main') => ({ method: 'POST' as const, url: `/api/worktrees/${worktreeId}/notes/${noteId}/schedule/run`, headers: mutate });

// a discovery that always resolves one live agent (for the skipped-state paths)
const staticDiscovery = (agent: Agent) => ({
  invalidateWorktrees: () => {},
  // use the same project labels as the application fixture
  projectsNow: () => defaultProjects,
  worktreesNow: () => [worktree],
  worktrees: async () => [worktree],
  dashboard: async (): Promise<Dashboard> => ({ generation: 1, places: [], adapters: {}, agents: [agent], projects: [] }),
  target: async (id: string) => (id === agent.id ? { agent, socket: testSocket } : undefined),
});

describe('POST /api/worktrees/:id/notes/:noteId/schedule/run', () => {
  // a replacement with the same pane id cannot receive a fresh managed note or its cleanup
  it.each(['readiness', 'paste'] as const)('leaves a same-pane replacement untouched at %s', async phase => {
    const { notes, queued, noteId } = await scheduledNote({ target: { worktreeId: worktree.id } });
    const original: Agent = { ...codexPane, transport: 'tmux', panel: 'terminal', attention: 'finished', recoveryProcessKey: 'original-process' };
    const replacement: Agent = { ...original, recoveryProcessKey: 'replacement-process' };
    const pane: LaunchedPane = { socket: testSocket, paneId: '%1', server: { pid: 17, startTime: '1' }, pane: { pid: 21, startTime: '2' } };
    let started = false;
    let replaced = false;
    const tmux = recordingTmux();
    const guardedPaste = vi.fn(async (_socket: unknown, _pane: string, _buffer: string, _prompt: string, authorize?: () => Promise<boolean>, receipt?: LaunchedPane) => {
      // swap the process after managed delivery selected the original pane
      replaced = true;
      expect(receipt).toEqual(pane);
      return await authorize?.() === true;
    });
    const closeLaunchedPane = vi.fn(async () => true);
    const discovery = {
      ...staticDiscovery(original),
      // make the launch visible before replacing it in the managed lifecycle
      dashboard: async () => ({ generation: 1, agents: started ? [original] : [], adapters: {}, projects: [], places: [] }),
      // expose the recognized process evidence needed to attempt guarded input
      submissionSnapshot: () => replaced ? replacement : original,
      // change only the process lifetime within the same physical pane
      target: async () => {
        if (phase === 'readiness') replaced = true;
        return { agent: replaced ? replacement : original, socket: testSocket };
      }
    };
    const launch = {
      ...launchFake(),
      launch: async () => { started = true; return true; },
      observeLaunch: async (dispatch: () => Promise<boolean>) => ({ launched: await dispatch(), receipt: {
        pane,
        // let the app pin the recognized process in addition to these coordinates
        matches: (candidate: Agent) => candidate.id === original.id,
        // simulate exact pane birth changing before guarded work can occur
        current: async () => !replaced
      } })
    };
    const server = await runApp({ notes, queued, tmux: { ...tmux, pastePrompt: guardedPaste, closeLaunchedPane }, launch, discovery });
    try {
      const response = await server.inject(runNow(noteId));
      expect(response.statusCode).toBe(200);
      expect(response.json().schedule.lastRun).toMatchObject({ status: 'failed' });
      expect(response.json().schedule.lastRun.agentId).toBeUndefined();
      expect(guardedPaste).toHaveBeenCalledTimes(phase === 'paste' ? 1 : 0);
      expect(tmux.submits).toBe(0);
      expect(tmux.closed).toEqual([]);
      expect(closeLaunchedPane).not.toHaveBeenCalled();
    } finally { await server.close(); }
  });

  // a persisted recovery identity is not a pane the next run can reset
  it('records an ambiguous OMX launch without reusing its retained identity', async () => {
    const { notes, queued, noteId, file } = await scheduledNote({ kind: 'omx', target: { worktreeId: 'wt-main' } });
    const launch = { ...launchFake(), launch: vi.fn(async () => { /* retain a staged attempt */ throw new NativeStructuredLaunchError('omx_stock_launch_recovery_required', 'retained-1'); }) };
    const tmux = recordingTmux();
    const discovery = appearingDiscovery({ worktree, agent: { ...codexPane, attention: 'finished' }, socket: testSocket });
    const structuredAgents = new StructuredAgents({} as never, { file: '/nonexistent/rac-scheduled-recovery.json' });
    const lookUp = vi.spyOn(structuredAgents, 'agent').mockResolvedValue(undefined);
    const server = await runApp({ notes, queued, tmux, launch, discovery, structuredAgents });
    try {
      const response = await server.inject(runNow(noteId));
      expect(response.statusCode).toBe(200);
      const lastRun = response.json().schedule.lastRun;
      expect(lastRun).toEqual({ at: expect.any(String), status: 'failed', detail: 'omx_stock_launch_recovery_required', recoveryAgentId: 'retained-1' });
      await expect(new WorktreeNoteService(file).resolve('proj', noteId)).resolves.toMatchObject({ note: { schedule: { lastRun } } });

      const next = await server.inject(runNow(noteId));
      expect(next.statusCode).toBe(200);
      expect(launch.launch).toHaveBeenCalledTimes(2);
      expect(lookUp).not.toHaveBeenCalledWith('retained-1');
      expect(tmux.pasted).toEqual([]);
      expect(tmux.closed).toEqual([]);
    } finally { await server.close(); }
  });

  it('reuses the remembered Codex pane: resets it, then submits the note only after it settles', async () => {
    const idle: Agent = { ...codexPane, attention: 'finished' };
    const working: Agent = { ...codexPane, attention: 'working', title: '⠋ Working' };
    const { discovery, tmux } = reuseWorld({ worktree, socket: testSocket, agent: idle, afterReset: index => (index === 0 ? working : idle) });
    const { notes, queued, noteId } = await scheduledNote({ target: { worktreeId: 'wt-main' } }, 'agent-1');
    const server = await runApp({ notes, queued, tmux, launch: launchFake(), discovery });
    try {
      const response = await server.inject(runNow(noteId));
      expect(response.statusCode).toBe(200);
      expect(response.json().schedule.lastRun).toMatchObject({ status: 'launched', agentId: 'agent-1' });
      // the reset command is pasted first and the note only after it settled; the transcript is not resumed
      const resetIndex = tmux.pasted.findIndex(text => text.trim() === '/new');
      const noteIndex = tmux.pasted.findIndex(text => text.includes('Draft the weekly report'));
      expect(resetIndex).toBe(0);
      expect(noteIndex).toBeGreaterThan(resetIndex);
      // Codex submits the /new reset with the idle Enter, never Tab (which would swallow the command)
      expect(tmux.sentKeys[0]).toEqual(['Enter']);
    } finally { await server.close(); }
  }, 15_000);

  it('reuses the remembered Claude pane, resetting with /clear before the note', async () => {
    const idle: Agent = { ...claudePane, attention: 'finished', conversationId: 'conv-old' };
    const fresh: Agent = { ...claudePane, attention: 'finished', conversationId: 'conv-new' };
    const { discovery, tmux } = reuseWorld({ worktree, socket: testSocket, agent: idle, afterReset: () => fresh, capture: () => '❯' });
    const { notes, queued, noteId } = await scheduledNote({ kind: 'claude', target: { worktreeId: 'wt-main' } }, 'agent-1');
    const server = await runApp({ notes, queued, tmux, launch: launchFake(), discovery });
    try {
      const response = await server.inject(runNow(noteId));
      expect(response.statusCode).toBe(200);
      expect(response.json().schedule.lastRun).toMatchObject({ status: 'launched', agentId: 'agent-1' });
      expect(tmux.pasted[0].trim()).toBe('/clear');
      expect(tmux.pasted.some(text => text.includes('Draft the weekly report'))).toBe(true);
    } finally { await server.close(); }
  }, 15_000);

  // retain in-process resets and exact protected replacements without consulting a pane
  it.each(['codex', 'omx', 'codex-conductor'] as const)('reuses the remembered structured %s agent without consulting a pane composer', async provider => {
    const protectedConductor = provider === 'codex-conductor';
    const kind = protectedConductor ? 'codex' : provider;
    const before = { ...codexPane, kind, pane: undefined, transport: 'structured', panel: 'structured', attention: 'finished', placeId: worktree.id, conversationId: 'conversation-old', recoveryProcessKey: 'process-one', structured: { lifecycle: 'live', revision: 1, switchable: false, ...(protectedConductor ? { role: 'conductor' } : {}) } } as Agent;
    const after = { ...before, conversationId: 'conversation-new', recoveryProcessKey: kind === 'omx' || protectedConductor ? 'process-two' : before.recoveryProcessKey, structured: { ...before.structured!, revision: 2 } } as Agent;
    let current = before;
    const structuredAgents = new StructuredAgents({} as never, { file: '/nonexistent/rac-scheduled-structured.json' });
    vi.spyOn(structuredAgents, 'agent').mockImplementation(async id => id === before.id ? current : undefined);
    const reset = vi.spyOn(structuredAgents, 'newConversation').mockImplementation(async (id, _revision, settled) => {
      // switch only the selected Agent fixture
      if (id !== before.id) return 'unavailable';
      current = after;
      settled?.({ agentId: id, mode: protectedConductor ? 'codex-conductor-owner-replacement' : kind === 'omx' ? 'stock-owner-replacement' : 'in-process',
        before: { conversationId: before.conversationId!, processKey: before.recoveryProcessKey! },
        after: { conversationId: after.conversationId!, processKey: after.recoveryProcessKey! } });
      return 'ok';
    });
    const discovery = {
      invalidateWorktrees: () => {}, projectsNow: () => defaultProjects, worktreesNow: () => [worktree], worktrees: async () => [worktree],
      dashboard: async (): Promise<Dashboard> => ({ generation: 1, places: [], adapters: {}, agents: [current], projects: [] }),
      target: async () => undefined
    };
    const { notes, queued, noteId } = await scheduledNote({ kind, target: { worktreeId: 'wt-main' } }, before.id);
    const prompts = new PromptService(discovery as never, recordingTmux() as never, undefined, queued);
    const submitted = vi.spyOn(prompts, 'submit').mockResolvedValue(true);
    const server = await runApp({ notes, queued, discovery, prompts, structuredAgents, launch: launchFake() });
    try {
      const response = await server.inject(runNow(noteId));
      expect(response.statusCode).toBe(200);
      expect(response.json().schedule.lastRun).toMatchObject({ status: 'launched', agentId: before.id });
      expect(reset).toHaveBeenCalledOnce();
      expect(reset).toHaveBeenCalledWith(before.id, undefined, expect.any(Function));
      expect(submitted).toHaveBeenCalledWith(before.id, 'Draft the weekly report', [], expect.any(Number));
    } finally { await server.close(); }
  });

  // a reset receipt never permits an unrelated process change or a missing owner proof
  it.each(['missing', 'raced'] as const)('refuses scheduled OMX reuse with a %s replacement receipt', async scenario => {
    const before = { ...codexPane, kind: 'omx', pane: undefined, transport: 'structured', panel: 'structured', attention: 'finished', placeId: worktree.id, conversationId: 'conversation-old', recoveryProcessKey: 'process-one', structured: { lifecycle: 'live', revision: 1, switchable: false } } as Agent;
    const after = { ...before, conversationId: 'conversation-new', recoveryProcessKey: 'process-two' } as Agent;
    let current = before;
    const structuredAgents = new StructuredAgents({} as never, { file: '/nonexistent/rac-scheduled-omx.json' });
    // expose the current selected owner independently of the reset result
    vi.spyOn(structuredAgents, 'agent').mockImplementation(async id => id === before.id ? current : undefined);
    // only the raced scenario supplies an otherwise exact replacement receipt
    vi.spyOn(structuredAgents, 'newConversation').mockImplementation(async (_id, _revision, settled) => {
      current = after;
      // simulate a different process replacing the receipt's owner before delivery
      if (scenario === 'raced') settled?.({ agentId: before.id, mode: 'stock-owner-replacement',
        before: { conversationId: before.conversationId!, processKey: before.recoveryProcessKey! },
        after: { conversationId: after.conversationId!, processKey: 'process-receipt' } });
      return 'ok';
    });
    const discovery = {
      // retain the normal schedule target resolution
      invalidateWorktrees: () => {}, projectsNow: () => defaultProjects, worktreesNow: () => [worktree], worktrees: async () => [worktree],
      // publish only the selected structured agent
      dashboard: async (): Promise<Dashboard> => ({ generation: 1, places: [], adapters: {}, agents: [current], projects: [] }),
      // never consult a terminal pane for a structured reset
      target: async () => undefined
    };
    const { notes, queued, noteId } = await scheduledNote({ kind: 'omx', target: { worktreeId: 'wt-main' } }, before.id);
    const prompts = new PromptService(discovery as never, recordingTmux() as never, undefined, queued);
    const submitted = vi.spyOn(prompts, 'submit').mockResolvedValue(true);
    const server = await runApp({ notes, queued, discovery, prompts, structuredAgents, launch: launchFake() });
    try {
      const response = await server.inject(runNow(noteId));
      expect(response.statusCode).toBe(200);
      expect(response.json().schedule.lastRun).toMatchObject({ status: 'failed', detail: 'reset did not settle', agentId: before.id });
      expect(submitted).not.toHaveBeenCalled();
    } finally { await server.close(); }
  });

  it('skips a remembered pane that is still working, recording the reason and advancing lastRun.at', async () => {
    const working: Agent = { ...codexPane, attention: 'working', title: '⠋ Working' };
    const tmux = recordingTmux();
    const { notes, queued, noteId } = await scheduledNote({ target: { worktreeId: 'wt-main' } }, 'agent-1');
    const server = await runApp({ notes, queued, tmux, launch: launchFake(), discovery: staticDiscovery(working) });
    try {
      const response = await server.inject(runNow(noteId));
      expect(response.statusCode).toBe(200);
      const lastRun = response.json().schedule.lastRun;
      expect(lastRun).toMatchObject({ status: 'skipped', detail: 'previous run still working', agentId: 'agent-1' });
      expect(Date.parse(lastRun.at)).toBeGreaterThan(0);
      expect(tmux.pasted).toEqual([]);
    } finally { await server.close(); }
  });

  it('skips a remembered pane that is asking a question', async () => {
    const asking: Agent = { ...codexPane, attention: 'question' };
    const tmux = recordingTmux();
    const { notes, queued, noteId } = await scheduledNote({ target: { worktreeId: 'wt-main' } }, 'agent-1');
    const server = await runApp({ notes, queued, tmux, launch: launchFake(), discovery: staticDiscovery(asking) });
    try {
      const response = await server.inject(runNow(noteId));
      expect(response.json().schedule.lastRun).toMatchObject({ status: 'skipped', detail: 'previous run is asking a question' });
      expect(tmux.pasted).toEqual([]);
    } finally { await server.close(); }
  });

  it('skips a remembered pane whose composer already holds a draft, never pasting the reset', async () => {
    const idle: Agent = { ...codexPane, attention: 'finished' };
    const { discovery, tmux } = reuseWorld({ worktree, socket: testSocket, agent: idle, afterReset: () => idle, capture: () => '› a half-typed thought' });
    const { notes, queued, noteId } = await scheduledNote({ target: { worktreeId: 'wt-main' } }, 'agent-1');
    const server = await runApp({ notes, queued, tmux, launch: launchFake(), discovery });
    try {
      const response = await server.inject(runNow(noteId));
      expect(response.json().schedule.lastRun).toMatchObject({ status: 'skipped', detail: 'composer has unsent text' });
      expect(tmux.pasted).toEqual([]);
    } finally { await server.close(); }
  });

  it('fails a reset that never settles, leaving the pane and never submitting the note', async () => {
    // Claude with an unchanged conversation id never settles: the /clear was merged (lost)
    const idle: Agent = { ...claudePane, attention: 'finished', conversationId: 'conv-old' };
    const { discovery, tmux } = reuseWorld({ worktree, socket: testSocket, agent: idle, afterReset: () => idle, capture: () => '❯' });
    const { notes, queued, noteId } = await scheduledNote({ kind: 'claude', target: { worktreeId: 'wt-main' } }, 'agent-1');
    const server = await runApp({ notes, queued, tmux, launch: launchFake(), discovery });
    try {
      const response = await server.inject(runNow(noteId));
      expect(response.json().schedule.lastRun).toMatchObject({ status: 'failed', detail: 'reset did not settle' });
      // the reset was attempted but the note never followed
      expect(tmux.pasted.some(text => text.trim() === '/clear')).toBe(true);
      expect(tmux.pasted.some(text => text.includes('Draft the weekly report'))).toBe(false);
      expect(tmux.closed).toEqual([]);
    } finally { await server.close(); }
  }, 15_000);

  // retain real delivery and attachment staging across a reused conversation
  it('submits the note with the reset instant on reuse, so Codex completion anchors on the fresh thread', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'rac-scheduled-attachments-'));
    dirs.push(workspace);
    const runtimeWorktree = { ...worktree, path: workspace, identity: workspace };
    const idle: Agent = { ...codexPane, home: workspace, attention: 'finished' };
    const working: Agent = { ...idle, attention: 'working', title: '⠋ Working' };
    // expose the reset transition before the actual submission
    const { discovery, tmux } = reuseWorld({ worktree: runtimeWorktree, socket: testSocket, agent: idle, afterReset: index => (index === 0 ? working : idle) });
    const { notes, queued, noteId } = await scheduledNote({ target: { worktreeId: 'wt-main' } }, 'agent-1');
    const attachment = { name: 'context.txt', data: Buffer.from('context').toString('base64') };
    await notes.appendAttachments('proj', noteId, [attachment]);
    // a real prompt service over the same fakes, with submit wrapped to observe the reset instant
    const resetAts: Array<number | undefined> = [];
    const submittedAttachments: PromptAttachment[][] = [];
    const prompts = new PromptService(discovery as never, tmux as never, undefined, queued);
    const realSubmit = prompts.submit;
    // observe arguments without replacing delivery behavior
    prompts.submit = (agentId, text, attachments = [], resetAt) => {
      resetAts.push(resetAt);
      submittedAttachments.push(attachments);
      return realSubmit.call(prompts, agentId, text, attachments, resetAt);
    };
    const server = await runApp({ notes, queued, tmux, launch: launchFake(), discovery, prompts });
    try {
      const response = await server.inject(runNow(noteId));
      expect(response.json().schedule.lastRun).toMatchObject({ status: 'launched', agentId: 'agent-1' });
      expect(response.json().attachments).toEqual([{ name: 'context.txt', size: 7 }]);
      expect(JSON.stringify(response.json())).not.toContain(attachment.data);
      // the reuse path submitted the note once, carrying a numeric reset instant (not undefined)
      expect(resetAts.length).toBe(1);
      expect(typeof resetAts[0]).toBe('number');
      expect(submittedAttachments).toEqual([[attachment]]);
      // require the reset and the actual note to reach the pane
      expect(tmux.pasted).toHaveLength(2);
      expect(tmux.pasted[1]).toContain('Draft the weekly report');
      const stagedPath = /@(node_modules\/[^\s]+)/u.exec(tmux.pasted[1]!)?.[1];
      // require a real staged file rather than only recorded arguments
      if (stagedPath === undefined) throw new Error('staged attachment path missing');
      await expect(readFile(join(workspace, stagedPath), 'utf8')).resolves.toBe('context');
      await expect(prompts.listQueued(idle.id)).resolves.toEqual([]);
    } finally { await server.close(); }
  }, 15_000);

  it('skips a remembered pane it cannot read rather than pasting blind', async () => {
    const idle: Agent = { ...codexPane, attention: 'finished' };
    const { discovery, tmux } = reuseWorld({ worktree, socket: testSocket, agent: idle, afterReset: () => idle, capture: () => { throw new Error('capture failed'); } });
    const { notes, queued, noteId } = await scheduledNote({ target: { worktreeId: 'wt-main' } }, 'agent-1');
    const server = await runApp({ notes, queued, tmux, launch: launchFake(), discovery });
    try {
      expect((await server.inject(runNow(noteId))).json().schedule.lastRun).toMatchObject({ status: 'skipped', detail: 'could not read the pane' });
      expect(tmux.pasted).toEqual([]);
    } finally { await server.close(); }
  });

  it('fails a reset when the pane vanishes mid-settle', async () => {
    const idle: Agent = { ...claudePane, attention: 'finished', conversationId: 'conv-old' };
    const { discovery, tmux } = reuseWorld({ worktree, socket: testSocket, agent: idle, afterReset: () => idle, capture: () => '❯', vanishAfterReset: true });
    const { notes, queued, noteId } = await scheduledNote({ kind: 'claude', target: { worktreeId: 'wt-main' } }, 'agent-1');
    const server = await runApp({ notes, queued, tmux, launch: launchFake(), discovery });
    try {
      const lastRun = (await server.inject(runNow(noteId))).json().schedule.lastRun;
      expect(lastRun).toMatchObject({ status: 'failed', detail: 'reset did not settle' });
      // the reset was pasted, but the vanished pane meant the note never followed
      expect(tmux.pasted.some(text => text.trim() === '/clear')).toBe(true);
      expect(tmux.pasted.some(text => text.includes('Draft the weekly report'))).toBe(false);
    } finally { await server.close(); }
  }, 15_000);

  // retain real delivery when a scheduled run needs a fresh pane
  it('launches fresh when the remembered agent is gone, recording the new agent id', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'rac-fresh-scheduled-attachments-'));
    dirs.push(workspace);
    const runtimeWorktree = { ...worktree, path: workspace, identity: workspace };
    const fresh: Agent = { ...codexPane, home: workspace, attention: 'finished' };
    const tmux = recordingTmux();
    const launch = launchFake();
    // the remembered id resolves to nothing; a fresh Codex appears
    const discovery = appearingDiscovery({ worktree: runtimeWorktree, agent: fresh, socket: testSocket, working: () => tmux.submits > 0 });
    const { notes, queued, noteId } = await scheduledNote({ target: { worktreeId: 'wt-main' } }, 'ghost-agent-id');
    const attachment = { name: 'fresh.txt', data: Buffer.from('fresh').toString('base64') };
    await notes.appendAttachments('proj', noteId, [attachment]);
    const prompts = new PromptService(discovery as never, tmux as never, undefined, queued);
    const server = await runApp({ notes, queued, tmux, launch, discovery, prompts });
    try {
      const response = await server.inject(runNow(noteId));
      expect(response.json().schedule.lastRun).toMatchObject({ status: 'launched', agentId: 'agent-1' });
      expect(launch.kinds).toEqual(['codex']);
      // a fresh launch never pastes a reset command
      expect(tmux.pasted.some(text => text.trim() === '/new')).toBe(false);
      expect(tmux.pasted).toHaveLength(1);
      expect(tmux.pasted[0]).toContain('Draft the weekly report');
      const stagedPath = /@(node_modules\/[^\s]+)/u.exec(tmux.pasted[0]!)?.[1];
      // require the attachment to reach a real staged file
      if (stagedPath === undefined) throw new Error('staged attachment path missing');
      await expect(readFile(join(workspace, stagedPath), 'utf8')).resolves.toBe('fresh');
      await expect(prompts.listQueued(fresh.id)).resolves.toEqual([]);
    } finally { await server.close(); }
  }, 15_000);

  it('launches fresh when the remembered agent is a different kind, never touching it', async () => {
    const stale: Agent = { ...claudePane, id: 'stale-agent', attention: 'finished' };
    const fresh: Agent = { ...codexPane, id: 'agent-2', attention: 'finished' };
    let dashboards = 0;
    const discovery = {
      invalidateWorktrees: () => {},
      worktreesNow: () => [worktree],
      worktrees: async () => [worktree],
      dashboard: async (): Promise<Dashboard> => ({ generation: ++dashboards, places: [], adapters: {}, agents: dashboards > 1 ? [stale, fresh] : [stale], projects: [] }),
      target: async (id: string) => (id === stale.id ? { agent: stale, socket: testSocket } : id === fresh.id ? { agent: tmux.submits > 0 ? { ...fresh, attention: 'working' as const } : fresh, socket: testSocket } : undefined),
    };
    const tmux = recordingTmux();
    const launch = launchFake();
    const { notes, queued, noteId } = await scheduledNote({ kind: 'codex', target: { worktreeId: 'wt-main' } }, 'stale-agent');
    const server = await runApp({ notes, queued, tmux, launch, discovery });
    try {
      const response = await server.inject(runNow(noteId));
      expect(response.json().schedule.lastRun).toMatchObject({ status: 'launched', agentId: 'agent-2' });
      expect(launch.kinds).toEqual(['codex']);
      expect(tmux.pasted.some(text => text.trim() === '/new' || text.trim() === '/clear')).toBe(false);
    } finally { await server.close(); }
  }, 15_000);

  it('refuses a second Run now while one of the same Schedule is in flight (409)', async () => {
    let reached!: () => void; const reachedGate = new Promise<void>(resolve => { reached = resolve; });
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    const base = launchFake();
    const launch = { ...base, launch: async (worktreeId: string, kind?: string) => { reached(); await gate; return base.launch(worktreeId, kind); } };
    const discovery = appearingDiscovery({ worktree, agent: { ...codexPane, attention: 'finished' }, socket: testSocket });
    const { notes, queued, noteId } = await scheduledNote({ target: { worktreeId: 'wt-main' } });
    const server = await runApp({ notes, queued, tmux: recordingTmux(), launch, discovery });
    try {
      const first = server.inject(runNow(noteId));
      await reachedGate;
      const second = await server.inject(runNow(noteId));
      expect(second.statusCode).toBe(409);
      release();
      expect((await first).statusCode).toBe(200);
    } finally { await server.close(); }
  }, 15_000);

  // stop a run whose initial lookup raced behind a completed deletion
  it('re-reads the note after claiming its schedule run lock', async () => {
    let reached!: () => void;
    const reachedGate = new Promise<void>(resolve => { reached = resolve; });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const discovery = appearingDiscovery({ worktree, agent: { ...codexPane, attention: 'finished' }, socket: testSocket });
    const { notes, queued, noteId } = await scheduledNote({ target: { worktreeId: 'wt-main' } });
    const resolveNote = notes.resolve.bind(notes);
    let resolves = 0;
    notes.resolve = async (key: string, candidateId: string) => {
      const result = await resolveNote(key, candidateId);
      resolves += 1;
      // hold only the run's first lookup with its stale result
      if (resolves === 1) {
        reached();
        await gate;
      }
      return result;
    };
    const launch = launchFake();
    const server = await runApp({ notes, queued, tmux: recordingTmux(), launch, discovery });
    try {
      const run = server.inject(runNow(noteId));
      await reachedGate;
      const deleted = await server.inject({ method: 'DELETE', url: `/api/worktrees/wt-main/notes/${noteId}`, headers: mutate });
      expect(deleted.statusCode).toBe(200);
      release();
      expect((await run).statusCode).toBe(404);
      expect(launch.calls).toEqual([]);
    } finally {
      release();
      await server.close();
    }
  }, 15_000);

  // canonicalize shared aliases before applying the per-note flight guard
  it('refuses a concurrent Run through another workspace alias of the same shared Schedule', async () => {
    let reached!: () => void;
    const reachedGate = new Promise<void>(resolve => { reached = resolve; });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const base = launchFake();
    const launch = {
      ...base,
      // hold the first launch inside the shared flight
      launch: async (worktreeId: string, kind?: string) => {
        reached();
        await gate;
        return base.launch(worktreeId, kind);
      }
    };
    const alias = testWorktree({ id: 'wt-alias', projectId: 'other', label: 'Other · main', path: '/other', identity: '/other', main: true });
    const appearing = appearingDiscovery({ worktree, agent: { ...codexPane, attention: 'finished' }, socket: testSocket });
    const discovery = {
      ...appearing,
      // expose both note scopes to route resolution
      worktreesNow: () => [worktree, alias],
      worktrees: async () => [worktree, alias]
    };
    const { notes, queued, noteId } = await scheduledNote({ target: { worktreeId: 'wt-main' } });
    await notes.setVisibility('proj', noteId, true);
    const projects = [testProject({ id: 'proj' }), testProject({ id: 'other', label: 'Other', path: '/other', identity: '/other/.git' })];
    const server = await runApp({ notes, queued, tmux: recordingTmux(), launch, discovery, projects });
    try {
      const first = server.inject(runNow(noteId, 'wt-main'));
      await reachedGate;
      const aliasRun = await server.inject(runNow(noteId, 'wt-alias'));
      expect(aliasRun.statusCode).toBe(409);
      const aliasDelete = await server.inject({ method: 'DELETE', url: `/api/worktrees/wt-alias/notes/${noteId}`, headers: mutate });
      expect(aliasDelete.statusCode).toBe(409);
      // retain the scheduled note while its canonical run holds the mutation guard
      await expect(notes.list('proj')).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ id: noteId })]));
      release();
      expect((await first).statusCode).toBe(200);
      expect(base.kinds).toEqual(['codex']);
    } finally {
      release();
      await server.close();
    }
  }, 15_000);

  it('launches fresh for a Scratch target through launchHome', async () => {
    const tmux = recordingTmux();
    const launch = launchFake();
    const discovery = appearingDiscovery({ worktree, agent: { ...codexPane, home: '/scratch', placeId: 'scratch:/scratch', attention: 'finished' }, socket: testSocket, working: () => tmux.submits > 0 });
    const { notes, queued, noteId } = await scheduledNote({ target: { scratch: true } });
    const server = await runApp({ notes, queued, tmux, launch, discovery });
    try {
      const response = await server.inject(runNow(noteId));
      expect(response.json().schedule.lastRun).toMatchObject({ status: 'launched', agentId: 'agent-1' });
      // the Scratch target dispatched to launchHome, not the worktree/project launch methods
      expect(launch.calls).toEqual([{ via: 'home', kind: 'codex' }]);
      expect(tmux.pasted.some(text => text.includes('Draft the weekly report'))).toBe(true);
    } finally { await server.close(); }
  }, 15_000);

  it('launches fresh for a directory Project target through launchProjectDirectory', async () => {
    const tmux = recordingTmux();
    const launch = launchFake();
    const fresh: Agent = { ...codexPane, id: 'agent-1', home: '/dir', placeId: 'dir-proj:/dir-proj', attention: 'finished' };
    const discovery = appearingDiscovery({ worktree, agent: fresh, socket: testSocket, working: () => tmux.submits > 0 });
    const projects = [testProject({ id: 'proj' }), testProject({ id: 'dir-proj', label: 'Dir Proj', mode: 'directory', path: '/dir', identity: '/dir', available: true })];
    const { notes, queued, noteId } = await scheduledNote({ target: { projectId: 'dir-proj' } });
    const server = await runApp({ notes, queued, tmux, launch, discovery, projects });
    try {
      const response = await server.inject(runNow(noteId));
      expect(response.json().schedule.lastRun).toMatchObject({ status: 'launched', agentId: 'agent-1' });
      // the directory-Project target dispatched to launchProjectDirectory
      expect(launch.calls).toEqual([{ via: 'project', kind: 'codex' }]);
      expect(tmux.pasted.some(text => text.includes('Draft the weekly report'))).toBe(true);
    } finally { await server.close(); }
  }, 15_000);

  it('skips when the target worktree is gone, recording the reason', async () => {
    const tmux = recordingTmux();
    const discovery = appearingDiscovery({ worktree, agent: { ...codexPane, attention: 'finished' }, socket: testSocket });
    const { notes, queued, noteId } = await scheduledNote({ target: { worktreeId: 'ghost-wt' } });
    const server = await runApp({ notes, queued, tmux, launch: launchFake(), discovery });
    try {
      expect((await server.inject(runNow(noteId))).json().schedule.lastRun).toMatchObject({ status: 'skipped', detail: 'target is gone' });
      expect(tmux.pasted).toEqual([]);
    } finally { await server.close(); }
  });

  it('skips when the Schedule kind is no longer launchable', async () => {
    const tmux = recordingTmux();
    const discovery = appearingDiscovery({ worktree, agent: { ...codexPane, attention: 'finished' }, socket: testSocket });
    const { notes, queued, noteId } = await scheduledNote({ target: { worktreeId: 'wt-main' } });
    const server = await runApp({ notes, queued, tmux, launch: launchFake({ unlaunchable: true }), discovery });
    try {
      expect((await server.inject(runNow(noteId))).json().schedule.lastRun).toMatchObject({ status: 'skipped', detail: 'codex is not available' });
      expect(tmux.pasted).toEqual([]);
    } finally { await server.close(); }
  });

  it('skips a blank note without launching', async () => {
    const tmux = recordingTmux();
    const launch = launchFake();
    const discovery = appearingDiscovery({ worktree, agent: { ...codexPane, attention: 'finished' }, socket: testSocket });
    const { notes, queued, noteId } = await scheduledNote({ target: { worktreeId: 'wt-main' } }, undefined, '');
    const server = await runApp({ notes, queued, tmux, launch, discovery });
    try {
      expect((await server.inject(runNow(noteId))).json().schedule.lastRun).toMatchObject({ status: 'skipped', detail: 'note is empty' });
      expect(launch.kinds).toEqual([]);
    } finally { await server.close(); }
  });

  it('records a failed fresh launch that was refused', async () => {
    const tmux = recordingTmux();
    const discovery = appearingDiscovery({ worktree, agent: { ...codexPane, attention: 'finished' }, socket: testSocket });
    const { notes, queued, noteId } = await scheduledNote({ target: { worktreeId: 'wt-main' } });
    const server = await runApp({ notes, queued, tmux, launch: launchFake({ refuse: true }), discovery });
    try {
      expect((await server.inject(runNow(noteId))).json().schedule.lastRun).toMatchObject({ status: 'failed', detail: 'launch refused' });
      expect(tmux.pasted).toEqual([]);
    } finally { await server.close(); }
  });

  it('launches fresh when the remembered agent is in another workspace', async () => {
    const stale: Agent = { ...codexPane, id: 'stale-agent', home: '/other', attention: 'finished' };
    const fresh: Agent = { ...codexPane, id: 'agent-2', home: '/repo', attention: 'finished' };
    let dashboards = 0;
    const discovery = {
      invalidateWorktrees: () => {},
      worktreesNow: () => [worktree],
      worktrees: async () => [worktree],
      dashboard: async (): Promise<Dashboard> => ({ generation: ++dashboards, places: [], adapters: {}, agents: dashboards > 1 ? [stale, fresh] : [stale], projects: [] }),
      target: async (id: string) => (id === stale.id ? { agent: stale, socket: testSocket } : id === fresh.id ? { agent: tmux.submits > 0 ? { ...fresh, attention: 'working' as const } : fresh, socket: testSocket } : undefined),
    };
    const tmux = recordingTmux();
    const launch = launchFake();
    const { notes, queued, noteId } = await scheduledNote({ kind: 'codex', target: { worktreeId: 'wt-main' } }, 'stale-agent');
    const server = await runApp({ notes, queued, tmux, launch, discovery });
    try {
      expect((await server.inject(runNow(noteId))).json().schedule.lastRun).toMatchObject({ status: 'launched', agentId: 'agent-2' });
      expect(launch.kinds).toEqual(['codex']);
      expect(tmux.pasted.some(text => text.trim() === '/new')).toBe(false);
    } finally { await server.close(); }
  }, 15_000);

  it("reuses a Scratch Schedule's remembered pane wherever in the Scratch Place it runs", async () => {
    // the pane sits in a subfolder of the Scratch folder: its root is not the Scratch home, its Place is
    const idle: Agent = { ...codexPane, home: '/scratch/probe', worktreeId: undefined, placeId: 'scratch:/scratch', attention: 'finished' };
    const working: Agent = { ...idle, attention: 'working', title: '⠋ Working' };
    const { discovery, tmux } = reuseWorld({ worktree, socket: testSocket, agent: idle, afterReset: index => (index === 0 ? working : idle) });
    const { notes, queued, noteId } = await scheduledNote({ target: { scratch: true } }, 'agent-1');
    const launch = launchFake();
    const server = await runApp({ notes, queued, tmux, launch, discovery });
    try {
      expect((await server.inject(runNow(noteId))).json().schedule.lastRun).toMatchObject({ status: 'launched', agentId: 'agent-1' });
      expect(tmux.pasted[0]?.trim()).toBe('/new');
      expect(launch.calls).toEqual([]);
    } finally { await server.close(); }
  }, 15_000);

  it("launches fresh when a directory Project Schedule's remembered pane is at another Place, waiting for the Agent at the Project's Place", async () => {
    // same folder name, but discovery placed it elsewhere (a deeper Place took it)
    const stale: Agent = { ...codexPane, id: 'stale-agent', home: '/dir-proj', worktreeId: undefined, placeId: 'scratch:/dir-proj', attention: 'finished' };
    const stranger: Agent = { ...codexPane, id: 'agent-3', home: '/elsewhere', worktreeId: undefined, placeId: 'scratch:/elsewhere', attention: 'finished' };
    const fresh: Agent = { ...codexPane, id: 'agent-2', home: '/dir-proj', worktreeId: undefined, placeId: 'dir-proj:/dir-proj', attention: 'finished' };
    let dashboards = 0;
    const discovery = {
      invalidateWorktrees: () => {},
      worktreesNow: () => [worktree],
      worktrees: async () => [worktree],
      // an unrelated Agent appears first, so only the Place match picks the launched one
      dashboard: async (): Promise<Dashboard> => ({ generation: ++dashboards, places: [], adapters: {}, agents: dashboards > 2 ? [stale, stranger, fresh] : dashboards > 1 ? [stale, stranger] : [stale], projects: [] }),
      target: async (id: string) => [stale, stranger, tmux.submits > 0 ? { ...fresh, attention: 'working' as const } : fresh].map(agent => ({ agent, socket: testSocket })).find(target => target.agent.id === id),
    };
    const tmux = recordingTmux();
    const launch = launchFake();
    const projects = [testProject({ id: 'proj' }), testProject({ id: 'dir-proj', label: 'Dir Proj', mode: 'directory', path: '/dir-proj', identity: '/dir-proj', available: true })];
    const { notes, queued, noteId } = await scheduledNote({ kind: 'codex', target: { projectId: 'dir-proj' } }, 'stale-agent');
    const server = await runApp({ notes, queued, tmux, launch, discovery, projects });
    try {
      expect((await server.inject(runNow(noteId))).json().schedule.lastRun).toMatchObject({ status: 'launched', agentId: 'agent-2' });
      expect(launch.calls).toEqual([{ via: 'project', kind: 'codex' }]);
      expect(tmux.pasted.some(text => text.trim() === '/new')).toBe(false);
    } finally { await server.close(); }
  }, 15_000);

  it('404s a note without a Schedule and an unknown note', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-schedule-run-none-')); dirs.push(root);
    const notes = new WorktreeNoteService(join(root, 'notes.json'));
    const created = await notes.create('proj');
    await notes.update('proj', created!.id, 'Just a note');
    const discovery = appearingDiscovery({ worktree, agent: { ...codexPane, attention: 'finished' }, socket: testSocket });
    const server = await runApp({ notes, queued: new QueuedPromptService(join(root, 'queue.json')), tmux: recordingTmux(), launch: launchFake(), discovery });
    try {
      expect((await server.inject(runNow(created!.id))).statusCode).toBe(404);
      expect((await server.inject(runNow('note-identifier-000'))).statusCode).toBe(404);
    } finally { await server.close(); }
  });
});
