import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { AnalyticsJournal } from '../src/analytics/journal.js';
import { buildApp } from '../src/app.js';
import { ControlService } from '../src/auth/control.js';
import type { DashboardPayload } from '../src/dashboard/updates.js';
import type { Dashboard } from '../src/domain/models.js';
import { PromptHistoryService } from '../src/prompt-history/service.js';
import { QueuedPromptService } from '../src/prompts/queue.js';
import { StructuredAgents, type StructuredProcesses } from '../src/transports/structured-agents.js';
import { WorktreeLaunchStore } from '../src/worktrees/store.js';
import { authenticatedHeaders, testAuthService, testHost } from './helpers/auth.js';
import { testConfig, testProject, testWorktree } from './helpers/config.js';

const syntheticLabel = 'synthetic label secret: TEST-LABEL-SENTINEL';
const syntheticPrompt = 'synthetic prompt secret: TEST-PROMPT-SENTINEL';

// exercise browser reads, real queue capture and the production reducer/journal together
async function fixture(enabled = true, holdStartup = false) {
  const root = await mkdtemp(join(tmpdir(), 'rac-analytics-api-'));
  const journal = new AnalyticsJournal(join(root, 'analytics'));
  let releaseStartup: () => void = () => undefined;
  // hold only the optional analytics startup rather than browser readiness
  if (holdStartup) {
    const started = journal.start.bind(journal);
    const gate = new Promise<void>(resolve => { releaseStartup = resolve; });
    vi.spyOn(journal, 'start').mockImplementation(async () => { await gate; await started(); });
  }
  const worktreeStore = new WorktreeLaunchStore({ file: join(root, 'worktree-state.json') });
  const control = new ControlService();
  const project = testProject({ path: root });
  const worktrees = [
    testWorktree({ path: join(root, 'first'), label: 'First tree' }),
    testWorktree({ path: join(root, 'second'), label: 'Second tree' }),
    testWorktree({ path: join(root, 'retired'), label: 'Retired tree', available: false })
  ];
  let outage = false;
  const processes: StructuredProcesses = {
    // isolate the native child only; keep managed prompts and dashboard seeds real
    start: async (request, events) => {
      queueMicrotask(() => {
        events({ type: 'conversation', id: `fixture-thread-${request.id}` });
        events({ type: 'report', report: { loaded: true, nonce: request.nonce, sandbox: { engaged: false }, version: 'fixture' } });
      });
      return {
        holder: { agentId: request.id, socket: join(root, 'fixture.sock'), pane: '%8' },
        connection: {
          deliver: async () => 'started', newConversation: async () => true, renameConversation: async () => true,
          compact: async () => undefined, models: async () => [], setModel: async () => true, steer: async () => false,
          cancel: async () => [], answer: async () => false, close: () => {}
        }
      };
    },
    attach: async () => undefined,
    stop: async () => {},
    stderr: async () => undefined
  };
  const structuredAgents = new StructuredAgents(processes, { file: join(root, 'agents.json') });
  // keep the visible names in their existing dashboard boundary
  const dashboard = async (): Promise<Dashboard> => {
    const labels = await worktreeStore.labels();
    const agents = await structuredAgents.agents();
    const views = worktrees.map((worktree, order) => ({ ...worktree, label: labels[worktree.id] ?? worktree.label, order, ...(labels[worktree.id] === undefined ? {} : { customLabel: true as const }) }));
    return {
      generation: 1, adapters: {}, agents: outage ? [] : agents, places: [],
      projects: [{ id: project.id, label: project.label, mode: project.mode, available: project.available, manageWorktrees: true, stalePaths: [], worktrees: views }],
      ...(outage ? { tmuxOutage: { unavailableSockets: 1, since: new Date().toISOString() }, tmuxLastKnownAgents: agents.map(agent => ({ ...agent, stale: true as const })) } : {})
    };
  };
  const app = await buildApp(testConfig(), {
    analytics: enabled ? journal : false,
    auth: await testAuthService(),
    control,
    structuredAgents,
    queuedPrompts: new QueuedPromptService(join(root, 'queue.json')),
    promptHistory: new PromptHistoryService(join(root, 'prompt-history.json')),
    worktreeStore,
    discovery: {
      dashboard, worktreesNow: () => worktrees, projectsNow: () => [project],
      // keep repo observation on an inert fixture inventory
      worktrees: async () => worktrees, invalidateWorktrees: () => {}
    } as never
  });
  // clean up the isolated store only after the server closes it
  const close = async () => {
    releaseStartup();
    await app.close();
    await structuredAgents.saved();
    await rm(root, { recursive: true, force: true });
  };
  try {
    // launch indistinguishable provider kinds in two known contexts
    const ids = await Promise.all(worktrees.slice(0, 2).map(worktree => structuredAgents.launch({
      id: worktree.id, kind: 'worktree', projectId: worktree.projectId, label: worktree.label, home: worktree.identity
    }, 'pi')));
    expect(ids.every(Boolean)).toBe(true);
    const headers = await authenticatedHeaders(app);
    // inject the real journal after its asynchronous private directory startup
    if (enabled && !holdStartup) await vi.waitFor(() => expect(journal.available).toBe(true));
    return {
      app, journal, control, root, ids: ids as string[], headers, worktrees,
      // simulate stale last-known rows after a pane inventory outage
      setOutage: () => { outage = true; }, releaseStartup, close
    };
  } catch (error) {
    await close();
    throw error;
  }
}

describe('private analytics API', () => {
  // signed browser reads are distinct from control lease operations
  it('rejects anonymous or foreign browser requests and never acquires control', async () => {
    const f = await fixture();
    try {
      const summary = '/api/analytics/summary';
      expect((await f.app.inject({ method: 'GET', url: summary, headers: { host: testHost } })).statusCode).toBe(401);
      expect((await f.app.inject({ method: 'GET', url: summary, headers: { ...f.headers, host: 'other.invalid' } })).statusCode).toBe(403);
      expect((await f.app.inject({ method: 'GET', url: summary, headers: { ...f.headers, origin: 'https://other.invalid' } })).statusCode).toBe(403);
      const owner = f.control.ownerSessionId();
      const reader = await authenticatedHeaders(f.app);
      expect(f.control.ownerSessionId()).toBe(owner);
      const authorized = await f.app.inject({ method: 'GET', url: summary, headers: { host: reader.host, cookie: reader.cookie } });
      expect(authorized.statusCode).toBe(200);
      expect(authorized.headers['cache-control']).toBe('no-store');
      expect(authorized.headers['access-control-allow-origin']).toBeUndefined();
      expect(authorized.json()).toMatchObject({ version: 1, retention: { detailDays: 90, summaryDays: 365 } });
      expect((await f.app.inject({ method: 'GET', url: '/api/dashboard', headers: reader })).statusCode).toBe(423);
      expect((await f.app.inject({ method: 'POST', url: '/api/dashboard/ticket', headers: reader })).statusCode).toBe(423);
      expect(f.control.ownerSessionId()).toBe(owner);
    } finally { await f.close(); }
  });

  // an opaque scope chooses only the known row without leaking the original labels
  it('joins exact projected dashboard scopes to recorded facts and retains no sensitive content', async () => {
    const f = await fixture();
    try {
      const labelUrl = `/api/worktrees/${encodeURIComponent(f.worktrees[0]!.id)}/label`;
      const label = await f.app.inject({ method: 'PATCH', url: labelUrl, headers: f.headers, payload: { label: syntheticLabel } });
      expect(label.statusCode).toBe(204);
      const populated = await f.app.inject({ method: 'GET', url: '/api/dashboard', headers: f.headers });
      expect(populated.statusCode).toBe(200);
      const dashboard = populated.json<DashboardPayload>();
      expect(dashboard.analytics).toBe(true);
      expect(dashboard.projects[0]?.worktrees[0]).toMatchObject({ label: syntheticLabel, customLabel: true });
      expect(dashboard.projects[0]?.worktrees[2]?.analyticsScopeId).toBeUndefined();
      const scopes = f.ids.map((id, index) => {
        const agent = dashboard.agents.find(row => row.id === id)?.analyticsScopeId;
        const tree = dashboard.projects[0]?.worktrees[index]?.analyticsScopeId;
        expect(agent).toMatch(/^[A-Za-z0-9_-]{43}$/u);
        expect(tree).toMatch(/^[A-Za-z0-9_-]{43}$/u);
        expect(agent).toBe(f.journal.project('agent', id));
        expect(tree).toBe(f.journal.project('worktree', f.worktrees[index]!.id));
        expect(agent).not.toBe(tree);
        return { agent, tree };
      });
      expect(scopes[0]?.agent).not.toBe(scopes[1]?.agent);
      expect(scopes[0]?.tree).not.toBe(scopes[1]?.tree);
      // submit through the actual browser route on both managed destinations
      for (const id of f.ids) {
        const response = await f.app.inject({ method: 'POST', url: `/api/agents/${encodeURIComponent(id)}/prompt`, headers: f.headers, payload: { prompt: syntheticPrompt } });
        expect(response.statusCode).toBe(204);
      }
      await f.journal.flush();
      // verify each exact worktree and agent cohort
      for (const [index, selected] of scopes.entries()) {
        const summary = await f.app.inject({ method: 'GET', url: `/api/analytics/summary?group=worktree&worktree=${selected.tree}`, headers: f.headers });
        expect(summary.statusCode).toBe(200);
        expect(summary.json()).not.toHaveProperty('generatedAt');
        expect(summary.json()).not.toHaveProperty('nextOffset');
        expect(summary.json().rows.every((row: object) => !('label' in row))).toBe(true);
        expect(summary.json().scopes.worktrees.every((row: object) => !('label' in row))).toBe(true);
        // generic delivery must not turn unqualified native metrics into zeroes
        expect(summary.json().rows).toMatchObject([{ id: selected.tree, metrics: {
          prompts: { value: 1 }, deliveredPrompts: { value: 1 },
          tools: { value: null, quality: 'unavailable' },
          workingMs: { value: null, quality: 'unavailable' },
          turnDurationMs: { value: null, quality: 'unavailable' }
        } }]);
        const details = await f.app.inject({ method: 'GET', url: `/api/analytics/details?group=agent&agent=${selected.agent}`, headers: f.headers });
        expect(details.statusCode).toBe(200);
        expect(details.headers['cache-control']).toBe('no-store');
        const prompts = details.json().events.filter((event: { metric: string }) => event.metric === 'humanPrompts');
        expect(prompts).toMatchObject([{ agent: selected.agent, worktree: selected.tree, kind: 'pi', value: 1 }]);
        // reject unprojected identifiers and content in either response
        for (const secret of [syntheticLabel, syntheticPrompt, f.worktrees[index]!.path, f.ids[index]!]) {
          expect(summary.body).not.toContain(secret);
          expect(details.body).not.toContain(secret);
        }
      }
      // inspect only the isolated analytics store, never the pre-existing label or prompt stores
      const filenames = await readdir(f.journal.directory);
      // verify every private analytics file without touching operator state
      for (const name of filenames) {
        const bytes = await readFile(join(f.journal.directory, name), 'utf8');
        expect(bytes).not.toContain(syntheticLabel);
        expect(bytes).not.toContain(syntheticPrompt);
        expect(bytes).not.toContain(f.root);
      }
      f.setOutage();
      const stale = (await f.app.inject({ method: 'GET', url: '/api/dashboard', headers: f.headers })).json<DashboardPayload>();
      expect(stale.agents.some(agent => agent.stale === true)).toBe(true);
      expect(stale.agents.every(agent => agent.analyticsScopeId === undefined)).toBe(true);
      expect(stale.projects.flatMap(row => row.worktrees).every(row => row.analyticsScopeId === undefined)).toBe(true);
    } finally { await f.close(); }
  });

  // reject malformed windows, opaque scope forgery and expired query pages
  it('bounds query inputs and binds pagination to endpoint, query and frontier', async () => {
    const f = await fixture();
    try {
      const details = '/api/analytics/details';
      const unknown = ['unexpected=1', 'from=2026-02-31', 'from=1000-01-01', 'agent=raw-agent', 'offset=201', 'cursor=malformed'];
      // invalid scope or date inputs must never broaden a request
      for (const query of unknown) {
        const result = await f.app.inject({ method: 'GET', url: `${details}?${query}`, headers: f.headers });
        expect(result.statusCode).toBe(400);
        expect(result.headers['cache-control']).toBe('no-store');
      }
      const at = Date.now();
      // seed genuine projected metadata for a second page without simulating real turns
      const agent = f.journal.project('agent', f.ids[0]!)!;
      expect(await f.journal.record({ facts: Array.from({ length: 205 }, (_, index) => ({
        id: f.journal.project('fixture-cursor-fact', String(index))!, metric: 'prompts', value: 1, at, kind: 'pi' as const, agent
      })) })).toBe(true);
      const first = await f.app.inject({ method: 'GET', url: `${details}?agent=${agent}`, headers: f.headers });
      expect(first.statusCode).toBe(200);
      expect(first.json().events).toHaveLength(200);
      expect(first.json()).not.toHaveProperty('nextOffset');
      expect(first.json().generation).toEqual(expect.any(Number));
      expect((await f.app.inject({ method: 'GET', url: `${details}?generation=${f.journal.generation}`, headers: f.headers })).statusCode).toBe(400);
      const query = `agent=${agent}&cursor=${encodeURIComponent(first.json().nextCursor)}`;
      const second = await f.app.inject({ method: 'GET', url: `${details}?${query}`, headers: f.headers });
      expect(second.statusCode).toBe(200);
      expect(second.json().events).toHaveLength(5);
      expect((await f.app.inject({ method: 'GET', url: `${details}?${query}&kind=pi`, headers: f.headers })).statusCode).toBe(400);
      expect((await f.app.inject({ method: 'GET', url: `/api/analytics/summary?${query}`, headers: f.headers })).statusCode).toBe(400);
      expect(await f.journal.record({ facts: [{ id: f.journal.project('fixture-cursor-new')!, metric: 'prompts', value: 1, at, agent }] })).toBe(true);
      expect((await f.app.inject({ method: 'GET', url: `${details}?${query}`, headers: f.headers })).statusCode).toBe(400);
    } finally { await f.close(); }
  });

  // initialization reads and source events must not silently create known zero coverage
  it('recovers from an early authenticated read and records bounded startup loss', async () => {
    const f = await fixture(true, true);
    try {
      const early = await f.app.inject({ method: 'GET', url: '/api/analytics/summary', headers: f.headers });
      expect(early.statusCode).toBe(200);
      expect(early.json().status).toBe('unavailable');
      const url = `/api/agents/${encodeURIComponent(f.ids[0]!)}/prompt`;
      const before = await f.app.inject({ method: 'POST', url, headers: f.headers, payload: { prompt: syntheticPrompt } });
      expect(before.statusCode).toBe(204);
      f.releaseStartup();
      await vi.waitFor(() => expect(f.journal.available).toBe(true));
      const after = await f.app.inject({ method: 'POST', url, headers: f.headers, payload: { prompt: 'later synthetic prompt' } });
      expect(after.statusCode).toBe(204);
      // wait for the asynchronous metadata sink instead of changing prompt latency
      await vi.waitFor(async () => {
        const response = await f.app.inject({ method: 'GET', url: '/api/analytics/summary', headers: f.headers });
        expect(response.json().reasons).not.toContain('lock');
        expect(response.json().totals.prompts).toMatchObject({ value: 1, quality: 'partial' });
      });
      await f.journal.checkpoint();
      const directory = join(f.root, 'analytics');
      const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
      const snapshot = JSON.parse(await readFile(join(directory, manifest.snapshot), 'utf8'));
      expect(snapshot.gaps.some((gap: { reason: string; until?: number }) => gap.reason === 'startup' && typeof gap.until === 'number')).toBe(true);
    } finally { await f.close(); }
  });

  // the feature switch does not hide live dashboard data or publish analytics ids
  it('leaves Analytics unavailable and all scopes absent when disabled', async () => {
    const f = await fixture(false);
    try {
      const unavailable = await f.app.inject({ method: 'GET', url: '/api/analytics/summary', headers: f.headers });
      expect(unavailable.statusCode).toBe(200);
      expect(unavailable.json().status).toBe('unavailable');
      const dashboard = (await f.app.inject({ method: 'GET', url: '/api/dashboard', headers: f.headers })).json<DashboardPayload>();
      expect(dashboard.analytics).toBeUndefined();
      expect(dashboard.agents).toHaveLength(2);
      expect(dashboard.agents.every(row => row.analyticsScopeId === undefined)).toBe(true);
      expect(dashboard.projects.flatMap(row => row.worktrees).every(row => row.analyticsScopeId === undefined)).toBe(true);
    } finally { await f.close(); }
  });
});
