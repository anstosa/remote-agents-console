import argon2 from 'argon2';
import { describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthService } from '../src/auth/service.js';
import { buildApp } from '../src/app.js';
import { stated } from './helpers/agent.js';
import { testConfig, testWorktree } from './helpers/config.js';
import type { AgentKind } from '../src/adapters/types.js';
import { structuredAdapterFor } from '../src/adapters/registry.js';
import { DashboardUpdates } from '../src/dashboard/updates.js';
import { DiscoveryService } from '../src/discovery/service.js';
import type { LaunchService } from '../src/launch/service.js';
import { PromptHistoryService } from '../src/prompt-history/service.js';
import { QueuedPromptService } from '../src/prompts/queue.js';
import { StructuredAgents, type StructuredRecord } from '../src/transports/structured-agents.js';
import { nativeReadinessFixture } from './helpers/native-compatibility.js';

const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };
const conversationId = '0198c333-3333-7333-8333-333333333333';

// keep terminal switch fixtures explicit without sharing mutable adapter state
const terminalSwitchAdapters = () => ({ codex: { program: '/bin/false', args: [], env: {}, launchable: true }, claude: { program: '/bin/false', args: [], env: {}, launchable: true, transport: 'tmux' as const } });

type Row = { kind: AgentKind; id: string; name: string; lastActiveAt: number; directory: string; automatic?: boolean };

// authenticate one test browser
async function authenticatedHeaders(app: Awaited<ReturnType<typeof buildApp>>) {
  const boot = await app.inject({ method: 'GET', url: '/api/auth/bootstrap', headers: { host: 'agents.example.com' } });
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'agents.example.com', origin: 'https://agents.example.com', 'x-csrf-token': boot.json().csrfToken }, payload: { password: 'synthetic-password' } });
  return { host: 'agents.example.com', origin: 'https://agents.example.com', cookie: String(login.headers['set-cookie']).split(';')[0], 'x-csrf-token': login.json().csrfToken };
}

// list each row only under its home directory, exactly as an Adapter's exact-directory match does
const conversationsIn = (rows: Row[]) => async (directories: readonly string[]) => rows.filter(row => directories.includes(row.directory));

describe('conversations switch API', () => {
  // credential slots may share history, but an unavailable file cannot authorize closing an agent
  it.each(['foreign', 'shared'])('checks %s-store history before resuming with current credentials', async mode => {
    const root = await mkdtemp(join(tmpdir(), 'rac-switch-accounts-'));
    const previous = process.env.CODEX_HOME;
    const otherStore = join(root, 'other-account');
    const currentStore = mode === 'shared' ? otherStore : join(root, 'current-account');
    const directory = join(otherStore, 'sessions', '2026', '11', '17');
    const cora = testWorktree({ hostPath: '/host/cora' });
    const replacement = stated({ id: 'agent-2', home: cora.path, projectId: cora.projectId, worktreeId: cora.id, title: 'Ready' });
    const currentAuth = `${JSON.stringify({ OPENAI_API_KEY: 'current-account-key' })}\n`;
    const sourceAuth = `${JSON.stringify({ OPENAI_API_KEY: 'source-account-key' })}\n`;
    const events: string[] = [];
    let resumed = false;
    let app: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, `rollout-2026-11-17T00-00-00-${conversationId}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: conversationId, cwd: '/host/cora', originator: 'codex-tui' } }));
      await writeFile(join(otherStore, 'session_index.jsonl'), JSON.stringify({ id: conversationId, thread_name: 'Another account history' }));
      await mkdir(join(otherStore, 'accounts'));
      await writeFile(join(otherStore, 'accounts', 'account-1.auth.json'), sourceAuth);
      await mkdir(currentStore, { recursive: true });
      await writeFile(join(currentStore, 'auth.json'), currentAuth);
      process.env.CODEX_HOME = otherStore;
      const adapters = { codex: { program: '/bin/false', args: [], env: { CODEX_HOME: currentStore }, launchable: true } };
      const catalog = new DiscoveryService(undefined, undefined, undefined, undefined, adapters);
      // the conversation remains available to browsing across all accounts
      expect((await catalog.conversations(['/host/cora'])).some(row => row.id === conversationId)).toBe(true);
      const discovery = {
        worktreesNow: () => [cora],
        conversations: catalog.conversations.bind(catalog),
        // publish the replacement only after the current-account launch begins
        dashboard: async () => ({ agents: resumed ? [replacement] : [], projects: [], places: [] }),
      };
      const launch = {
        canResumeConversation: () => true,
        // the selected id is launched without changing the configured current account
        resumeConversation: async (worktreeId: string, id: string, kind?: AgentKind) => {
          events.push(`resume:${worktreeId}:${id}:${kind}`);
          resumed = worktreeId === cora.id && id === conversationId && kind === 'codex';
          return resumed;
        },
      };
      const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
      app = await buildApp(testConfig({ adapters, launchHome: join(root, 'current-home') }), {
        auth: new AuthService(hash, Buffer.alloc(32, 64).toString('base64url')),
        discovery: discovery as never,
        launch: launch as never,
        launchPollDelay: async () => undefined,
        nativeCodexRuntime: nativeReadinessFixture(),
      });
      const headers = await authenticatedHeaders(app);
      const switched = await app.inject({ method: 'POST', url: `/api/worktrees/${encodeURIComponent(cora.id)}/conversations/switch`, headers, payload: { kind: 'codex', id: conversationId } });
      // only history readable by the current runtime may trigger a handoff
      if (mode === 'shared') {
        expect(switched.statusCode).toBe(201);
        expect(switched.json()).toEqual({ agentId: replacement.id });
        expect(events).toEqual([`resume:${cora.id}:${conversationId}:codex`]);
      } else {
        expect(switched.statusCode).toBe(409);
        expect(events).toEqual([]);
      }
      expect(await readFile(join(currentStore, 'auth.json'), 'utf8')).toBe(currentAuth);
      expect(await readFile(join(otherStore, 'accounts', 'account-1.auth.json'), 'utf8')).toBe(sourceAuth);
    } finally {
      await app?.close();
      // restore the default store without changing credentials
      if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
      await rm(root, { recursive: true, force: true });
    }
  }, 15_000);

  // structured transports must resolve their own transcript before closing a live agent
  it('refuses a listed conversation that the structured transport cannot locate', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-switch-structured-account-'));
    const previous = process.env.RAC_CLAUDE_CONFIG_DIR;
    const cora = testWorktree({ hostPath: '/host/cora' });
    const events: string[] = [];
    let app: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      process.env.RAC_CLAUDE_CONFIG_DIR = root;
      const discovery = {
        worktreesNow: () => [cora],
        conversations: conversationsIn([{ kind: 'claude', id: conversationId, name: 'Other account', lastActiveAt: 100, directory: '/host/cora' }]),
        // record any lifecycle checks reached after the unavailable transcript
        dashboard: async () => { events.push('dashboard'); return { agents: [], projects: [], places: [] }; },
      };
      const launch = {
        canResumeConversation: () => true,
        // record an accidental launch without a transport-owned transcript
        resumeConversation: async () => { events.push('resume'); return true; },
      };
      const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
      app = await buildApp(testConfig({ adapters: { claude: { program: '/bin/false', args: [], env: {}, launchable: true, transport: 'structured' } } }), {
        auth: new AuthService(hash, Buffer.alloc(32, 65).toString('base64url')),
        discovery: discovery as never,
        launch: launch as never,
        // record any attempted destructive handoff
        tmux: { close: async () => { events.push('close'); return true; } } as never,
      });
      const headers = await authenticatedHeaders(app);
      const switched = await app.inject({ method: 'POST', url: `/api/worktrees/${encodeURIComponent(cora.id)}/conversations/switch`, headers, payload: { kind: 'claude', id: conversationId } });
      expect(switched.statusCode).toBe(409);
      expect(events).toEqual(['dashboard']);
    } finally {
      await app?.close();
      // restore the transport's default account selector
      if (previous === undefined) delete process.env.RAC_CLAUDE_CONFIG_DIR; else process.env.RAC_CLAUDE_CONFIG_DIR = previous;
      await rm(root, { recursive: true, force: true });
    }
  }, 15_000);

  it('launches an inactive Worktree into a listed Conversation in its home Worktree', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const cora = testWorktree({ id: 'potato:/wt/cora', projectId: 'potato', label: 'Cora', path: '/wt/cora', identity: '/wt/cora', hostPath: '/host/cora' });
    const replacement = stated({ id: 'agent-2', pane: { paneId: '%2', sessionId: 'socket:$2', socketFingerprint: 'socket' }, home: '/host/cora', projectId: 'potato', worktreeId: cora.id, title: 'Ready' });
    let launched = false;
    const discovery = {
      target: async () => undefined,
      worktreesNow: () => [cora],
      conversations: conversationsIn([{ kind: 'claude', id: conversationId, name: 'alpha', lastActiveAt: 100, directory: '/host/cora' }]),
      dashboard: async () => ({ generation: launched ? 2 : 1, places: [], adapters: {}, agents: launched ? [replacement] : [], projects: [] }),
    };
    const launch = { canResumeConversation: () => true, resumeConversation: async (worktreeId: string, id: string, kind?: AgentKind) => { launched = worktreeId === cora.id && id === conversationId && kind === 'claude'; return launched; } };
    const app = await buildApp(testConfig({ adapters: terminalSwitchAdapters() }), { auth: new AuthService(hash, Buffer.alloc(32, 51).toString('base64url')), discovery: discovery as never, launch: launch as never, launchPollDelay: async () => undefined });
    try {
      const headers = await authenticatedHeaders(app);
      const switched = await app.inject({ method: 'POST', url: `/api/worktrees/${encodeURIComponent(cora.id)}/conversations/switch`, headers, payload: { kind: 'claude', id: conversationId } });
      expect(switched.statusCode).toBe(201);
      expect(switched.json()).toEqual({ agentId: replacement.id });
      expect(launched).toBe(true);
    } finally {
      await app.close();
    }
  }, 15_000);

  // direct requests must not bypass ambiguous listing ownership
  it.each(['duplicate', 'symlink'])('refuses %s host roots before scanning or launching either configured Worktree', async mode => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const root = await mkdtemp(join(tmpdir(), 'rac-switch-root-'));
    const shared = mode === 'symlink' ? root : '/host/shared';
    const alias = mode === 'symlink' ? join(root, 'alias') : shared;
    // exercise real filesystem aliases before any lifecycle side effects
    if (mode === 'symlink') await symlink(shared, alias, 'dir');
    const cora = testWorktree({ id: 'potato:/wt/cora', projectId: 'potato', path: '/wt/cora', identity: '/wt/cora', hostPath: shared });
    const owen = testWorktree({ id: 'tomato:/wt/owen', projectId: 'tomato', path: '/wt/owen', identity: '/wt/owen', hostPath: alias });
    const events: string[] = [];
    const discovery = {
      // expose overlapping configured host roots
      worktreesNow: () => [cora, owen],
      // detect any attempt to trust the shared store as ownership proof
      conversations: async () => { events.push('scan'); return [{ kind: 'claude', id: conversationId, name: 'shared chat', lastActiveAt: 100, directory: shared }]; },
      // detect progress toward a destructive handoff
      dashboard: async () => { events.push('dashboard'); return { generation: 1, places: [], adapters: {}, agents: [], projects: [] }; },
    };
    const launch = { canResumeConversation: () => true, resumeConversation: async () => { events.push('resume'); return false; } };
    const app = await buildApp(testConfig({ adapters: terminalSwitchAdapters() }), { auth: new AuthService(hash, Buffer.alloc(32, 60).toString('base64url')), discovery: discovery as never, launch: launch as never });
    try {
      const headers = await authenticatedHeaders(app);
      // neither owner may claim the ambiguous conversation
      for (const worktree of [cora, owen]) {
        const switched = await app.inject({ method: 'POST', url: `/api/worktrees/${encodeURIComponent(worktree.id)}/conversations/switch`, headers, payload: { kind: 'claude', id: conversationId } });
        expect(switched.statusCode).toBe(409);
      }
      expect(events).toEqual([]);
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 15_000);

  // block publication while verifying the exact idle-agent handoff
  it('closes one idle agent and reports the resumed Conversation while dashboards are pending', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const cora = testWorktree({ id: 'potato:/wt/cora', projectId: 'potato', label: 'Cora', path: '/wt/cora', identity: '/wt/cora', hostPath: '/host/cora' });
    const firstAgent = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/host/cora', projectId: 'potato', worktreeId: cora.id, title: 'Ready' });
    const replacement = { ...firstAgent, id: 'agent-2', pane: { ...firstAgent.pane, paneId: '%2', sessionId: 'socket:$2' } };
    const events: string[] = [];
    let resumed = false;
    const enrichment = Promise.withResolvers<void>();
    const census = () => ({ generation: resumed ? 2 : 1, places: [], adapters: {}, agents: [resumed ? replacement : firstAgent], projects: [] });
    const discovery = {
      target: async (id: string) => id === firstAgent.id ? { agent: firstAgent, socket } : undefined,
      worktreesNow: () => [cora],
      conversations: conversationsIn([{ kind: 'claude', id: conversationId, name: 'alpha', lastActiveAt: 100, directory: '/host/cora' }]),
      // full dashboard enrichment has no bearing on the locked source or replacement
      dashboard: async () => { await enrichment.promise; return census(); },
      launchAgents: async () => census()
    };
    // bind the exact replacement before publishing discovery
    const launch = { canResumeConversation: () => true, resumeConversation: async (...[worktreeId, id, kind, , , bind]: Parameters<LaunchService['resumeConversation']>) => { events.push(`resume:${worktreeId}:${id}:${kind}`); resumed = await bind?.(replacement.id) === true; return resumed; } };
    const root = await mkdtemp(join(tmpdir(), 'rac-switch-restart-'));
    const dashboardUpdates = new DashboardUpdates();
    // leave the dashboard loader pending until the response is checked
    const { promise: pendingRefresh, resolve: releaseRefresh } = Promise.withResolvers<void>();
    const app = await buildApp(testConfig({ adapters: terminalSwitchAdapters() }), { auth: new AuthService(hash, Buffer.alloc(32, 52).toString('base64url')), discovery: discovery as never, launch: launch as never, queuedPrompts: new QueuedPromptService(join(root, 'queue.json')), promptHistory: new PromptHistoryService(join(root, 'history.json')), tmux: { close: async () => { events.push(`close:${firstAgent.id}`); return true; } } as never, launchPollDelay: async () => undefined, dashboardUpdates });
    try {
      const headers = await authenticatedHeaders(app);
      // hold the real dashboard refresh promise open until cleanup
      const loadDashboard = vi.fn(async () => {
        await pendingRefresh;
        throw new Error('dashboard unavailable');
      });
      dashboardUpdates.setLoader(loadDashboard);
      const received = vi.fn();
      const response = app.inject({ method: 'POST', url: `/api/worktrees/${encodeURIComponent(cora.id)}/conversations/switch`, headers, payload: { kind: 'claude', id: conversationId } }).then(value => {
        // observe the receipt without releasing dashboard publication
        received(value.statusCode);
        return value;
      });
      // require both the background refresh and the completed response
      await vi.waitFor(() => {
        expect(loadDashboard).toHaveBeenCalled();
        expect(received).toHaveBeenCalledWith(201);
      });
      const switched = await response;
      expect(switched.json()).toEqual({ agentId: replacement.id });
      expect(events).toEqual([`close:${firstAgent.id}`, `resume:${cora.id}:${conversationId}:claude`]);
    } finally {
      enrichment.resolve();
      releaseRefresh();
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 15_000);

  // a restored clear may only retire through its own close confirmation
  it('directs a worktree switch to close its interrupted stock OMX clear', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-switch-pending-clear-'));
    const cora = testWorktree({ path: root, identity: root });
    const file = join(root, 'agents.json');
    const rootId = 'root-019b0053-f4c5-4e19-8000-000000000001';
    const rootPath = join(root, 'stock-omx-roots', rootId);
    const sourceThread = '0198c333-2222-7222-8222-222222222222';
    const wrapper = { pid: 4242, startTime: '111', bootId: '00000000-0000-0000-0000-000000000000', uid: 1000 };
    const record: StructuredRecord = {
      id: 'pending-clear', kind: 'omx', placeId: cora.id, home: root, sandboxed: false,
      conversationId: sourceThread, lifecycle: 'failed', origin: 'operator', launchedAt: 1, processGeneration: 2,
      stockOmxClear: { conversationId: sourceThread, processGeneration: 2 },
      holder: {
        agentId: 'pending-clear', socket: join(root, 'holder.sock'), pane: '%9', host: true, tmuxSocket: join(root, 'tmux'),
        pid: wrapper.pid, startTime: wrapper.startTime,
        nativeProof: { kind: 'omx', processLaunchGeneration: 'a'.repeat(64), processProofId: 'proof_123456789012345678901234', contextClass: 'b'.repeat(64), admittedAt: new Date(0).toISOString() },
        stockOmx: {
          schema: 'rac-stock-omx-holder/v1', rootId, rootPath, reservationId: 'reservation-019b0053-f4c5-4e19-8000-000000000001', generation: 2,
          owner: { schema: 'rac-stock-omx-owner-evidence/v1', ownerId: 'clear-owner', threadId: sourceThread, turnId: 'activation',
            wrapper, child: { ...wrapper, pid: 4243, startTime: '112' }, lineageToken: 'fixture-lineage', history: { startIndex: 0, reconciledIndex: 1 } }
        },
        stockOmxHolder: { schema: 'rac-stock-omx-holder-control/v1', socket: join(root, 'control.sock'), stateRoot: join(rootPath, '.omx', 'state'), generation: 'fixture' }
      }
    };
    const stop = vi.fn(async () => {});
    const start = vi.fn(async () => undefined);
    const resumeConversation = vi.fn(async () => false);
    const queuedPrompts = new QueuedPromptService(join(root, 'queue.json'));
    let app: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      await writeFile(file, JSON.stringify([record]), { mode: 0o600 });
      // a failed proof at boot retains the exact clear in a finished-looking record
      stop.mockRejectedValueOnce(new Error('retirement unproved'));
      const structuredAgents = new StructuredAgents({ start, stop, attach: async () => undefined, stderr: async () => undefined }, { file });
      await structuredAgents.reattach();
      const displayed = (await structuredAgents.agent(record.id))!;
      expect(displayed).toMatchObject({ attention: 'finished', structured: { lifecycle: 'failed', pendingClearClose: true } });
      const before = await readFile(file, 'utf8');
      // include the retained agent in its home worktree's observed launch census
      const census = async () => ({ generation: 1, agents: (await structuredAgents.agents()).map(agent => ({ ...agent, worktreeId: cora.id })), projects: [], places: [] });
      const auth = new AuthService(await argon2.hash('synthetic-password', { type: argon2.argon2id }), Buffer.alloc(32, 47).toString('base64url'));
      app = await buildApp(testConfig({ adapters: terminalSwitchAdapters() }), {
        auth, structuredAgents, queuedPrompts,
        launch: { canResumeConversation: () => true, resumeConversation } as never,
        discovery: { worktreesNow: () => [cora], dashboard: census, launchAgents: census,
          conversations: conversationsIn([{ kind: 'claude', id: conversationId, name: 'alpha', lastActiveAt: 100, directory: root }]) } as never
      });
      const headers = await authenticatedHeaders(app);
      const switched = await app.inject({ method: 'POST', url: `/api/worktrees/${encodeURIComponent(cora.id)}/conversations/switch`, headers, payload: { kind: 'claude', id: conversationId } });
      expect(switched.statusCode).toBe(409);
      expect(switched.json()).toEqual({ error: 'Close the agent to finish its interrupted Clear before switching conversations.' });
      expect(await readFile(file, 'utf8')).toBe(before);
      expect(stop).toHaveBeenCalledOnce();
      expect(resumeConversation).not.toHaveBeenCalled();

      const closed = await app.inject({ method: 'POST', url: `/api/agents/${record.id}/deactivate`, headers, payload: { recoveryProcessKey: displayed.recoveryProcessKey } });
      expect(closed.statusCode).toBe(204);
      expect(stop).toHaveBeenCalledTimes(2);
      expect(stop).toHaveBeenLastCalledWith(record.holder, expect.objectContaining({ id: record.id }));
      expect(await structuredAgents.has(record.id)).toBe(false);
      expect(start).not.toHaveBeenCalled();
      expect(resumeConversation).not.toHaveBeenCalled();
    } finally {
      await app?.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 15_000);

  // a busy dashboard must not block an in-place native selection
  it('switches the exact structured agent while unrelated dashboard enrichment is pending', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-switch-native-census-'));
    const cora = testWorktree();
    const selected = { id: 'native', kind: 'claude', home: cora.identity, worktreeId: cora.id, transport: 'structured', structured: { lifecycle: 'live' } };
    const census = () => ({ generation: 1, agents: [selected], projects: [], places: [] });
    const enrichment = Promise.withResolvers<void>();
    const structuredAgents = new StructuredAgents({} as never, { file: join(root, 'agents.json') });
    const switchConversation = vi.spyOn(structuredAgents, 'switchConversation').mockResolvedValue('ok');
    const locate = vi.spyOn(structuredAdapterFor('claude')!.conversations, 'locate').mockResolvedValue(conversationId);
    const auth = new AuthService(await argon2.hash('synthetic-password', { type: argon2.argon2id }), Buffer.alloc(32, 68).toString('base64url'));
    const app = await buildApp(testConfig({ adapters: { claude: { ...terminalSwitchAdapters().claude, transport: 'structured' } } }), {
      auth, structuredAgents,
      launch: { canResumeConversation: () => true } as never,
      discovery: {
        worktreesNow: () => [cora],
        conversations: conversationsIn([{ kind: 'claude', id: conversationId, name: 'alpha', lastActiveAt: 100, directory: cora.identity }]),
        // block any attempt to read the enriched dashboard before switching
        dashboard: async () => { await enrichment.promise; return census(); },
        launchAgents: async () => census()
      } as never
    });
    try {
      const headers = await authenticatedHeaders(app);
      const received = vi.fn();
      const response = app.inject({ method: 'POST', url: `/api/worktrees/${encodeURIComponent(cora.id)}/conversations/switch`, headers, payload: { kind: 'claude', id: conversationId } }).then(received);
      // require the response while the full dashboard stays blocked
      await vi.waitFor(() => expect(received).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 201 })));
      await response;
      expect(switchConversation).toHaveBeenCalledExactlyOnceWith(selected.id, conversationId);
    } finally {
      enrichment.resolve();
      locate.mockRestore();
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 15_000);

  it('does not count a Review run\'s Agent as a duplicate worktree agent', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const cora = testWorktree({ id: 'potato:/wt/cora', projectId: 'potato', label: 'Cora', path: '/wt/cora', identity: '/wt/cora', hostPath: '/host/cora' });
    const firstAgent = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/host/cora', projectId: 'potato', worktreeId: cora.id, title: 'Ready' });
    const reviewer = { ...firstAgent, id: 'agent-r', pane: { ...firstAgent.pane, paneId: '%9' }, reviewRun: 'run_abcdefgh1234' };
    const replacement = { ...firstAgent, id: 'agent-2', pane: { ...firstAgent.pane, paneId: '%2', sessionId: 'socket:$2' } };
    const events: string[] = [];
    let resumed = false;
    const discovery = {
      target: async (id: string) => id === firstAgent.id ? { agent: firstAgent, socket } : undefined,
      worktreesNow: () => [cora],
      conversations: conversationsIn([{ kind: 'claude', id: conversationId, name: 'alpha', lastActiveAt: 100, directory: '/host/cora' }]),
      dashboard: async () => ({ generation: resumed ? 2 : 1, places: [], adapters: {}, agents: [reviewer, resumed ? replacement : firstAgent], projects: [] }),
    };
    // bind only the replacement created for the requested conversation
    const launch = { canResumeConversation: () => true, resumeConversation: async (...[worktreeId, id, kind, , , bind]: Parameters<LaunchService['resumeConversation']>) => { events.push(`resume:${worktreeId}:${id}:${kind}`); resumed = await bind?.(replacement.id) === true; return resumed; } };
    const root = await mkdtemp(join(tmpdir(), 'rac-switch-review-restart-'));
    const app = await buildApp(testConfig({ adapters: terminalSwitchAdapters() }), { auth: new AuthService(hash, Buffer.alloc(32, 54).toString('base64url')), discovery: discovery as never, launch: launch as never, queuedPrompts: new QueuedPromptService(join(root, 'queue.json')), promptHistory: new PromptHistoryService(join(root, 'history.json')), tmux: { close: async () => { events.push(`close:${firstAgent.id}`); return true; } } as never, launchPollDelay: async () => undefined });
    try {
      const headers = await authenticatedHeaders(app);
      const switched = await app.inject({ method: 'POST', url: `/api/worktrees/${encodeURIComponent(cora.id)}/conversations/switch`, headers, payload: { kind: 'claude', id: conversationId } });
      expect(switched.statusCode).toBe(201);
      expect(switched.json()).toEqual({ agentId: replacement.id });
      expect(events).toEqual([`close:${firstAgent.id}`, `resume:${cora.id}:${conversationId}:claude`]);
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 15_000);

  it('refuses when more than one agent is open on the Worktree', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const cora = testWorktree({ id: 'potato:/wt/cora', projectId: 'potato', label: 'Cora', path: '/wt/cora', identity: '/wt/cora', hostPath: '/host/cora' });
    const first = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/host/cora', projectId: 'potato', worktreeId: cora.id, title: 'Ready' });
    const second = { ...first, id: 'agent-2', pane: { ...first.pane, paneId: '%2', sessionId: 'socket:$2' } };
    let resumed = false;
    const discovery = {
      target: async () => undefined,
      worktreesNow: () => [cora],
      conversations: conversationsIn([{ kind: 'claude', id: conversationId, name: 'alpha', lastActiveAt: 100, directory: '/host/cora' }]),
      dashboard: async () => ({ generation: 1, places: [], adapters: {}, agents: [first, second], projects: [] }),
    };
    const launch = { canResumeConversation: () => true, resumeConversation: async () => { resumed = true; return true; } };
    const app = await buildApp(testConfig({ adapters: terminalSwitchAdapters() }), { auth: new AuthService(hash, Buffer.alloc(32, 53).toString('base64url')), discovery: discovery as never, launch: launch as never });
    try {
      const headers = await authenticatedHeaders(app);
      const switched = await app.inject({ method: 'POST', url: `/api/worktrees/${encodeURIComponent(cora.id)}/conversations/switch`, headers, payload: { kind: 'claude', id: conversationId } });
      expect(switched.statusCode).toBe(409);
      expect(switched.json()).toEqual({ error: 'Close duplicate worktree agents before switching chats.' });
      expect(resumed).toBe(false);
    } finally {
      await app.close();
    }
  }, 15_000);

  it('refuses when the Worktree agent is working', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const cora = testWorktree({ id: 'potato:/wt/cora', projectId: 'potato', label: 'Cora', path: '/wt/cora', identity: '/wt/cora', hostPath: '/host/cora' });
    // a spinner title resolves to a working attention state
    const working = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/host/cora', projectId: 'potato', worktreeId: cora.id, title: '⠋ Working' });
    let resumed = false;
    const discovery = {
      target: async (id: string) => id === working.id ? { agent: working, socket } : undefined,
      worktreesNow: () => [cora],
      conversations: conversationsIn([{ kind: 'claude', id: conversationId, name: 'alpha', lastActiveAt: 100, directory: '/host/cora' }]),
      dashboard: async () => ({ generation: 1, places: [], adapters: {}, agents: [working], projects: [] }),
    };
    const launch = { canResumeConversation: () => true, resumeConversation: async () => { resumed = true; return true; } };
    const root = await mkdtemp(join(tmpdir(), 'rac-switch-working-'));
    const queuedPrompts = new QueuedPromptService(join(root, 'queue.json'));
    // the immediate poll delay makes a regressed working-gate fail fast (close+resume+poll)
    // rather than hang, and lets this assert the specific not-idle reason
    const app = await buildApp(testConfig({ adapters: terminalSwitchAdapters() }), { auth: new AuthService(hash, Buffer.alloc(32, 54).toString('base64url')), discovery: discovery as never, launch: launch as never, queuedPrompts, promptHistory: new PromptHistoryService(join(root, 'history.json')), tmux: { close: async () => true } as never, launchPollDelay: async () => undefined });
    try {
      const headers = await authenticatedHeaders(app);
      const switched = await app.inject({ method: 'POST', url: `/api/worktrees/${encodeURIComponent(cora.id)}/conversations/switch`, headers, payload: { kind: 'claude', id: conversationId } });
      expect(switched.statusCode).toBe(409);
      expect(switched.json()).toEqual({ error: 'Only idle configured agents can restart.' });
      expect(resumed).toBe(false);
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 15_000);

  it('refuses a Conversation whose home is not this Worktree', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const cora = testWorktree({ id: 'potato:/wt/cora', projectId: 'potato', label: 'Cora', path: '/wt/cora', identity: '/wt/cora', hostPath: '/host/cora' });
    const owen = testWorktree({ id: 'potato:/wt/owen', projectId: 'potato', label: 'Owen', path: '/wt/owen', identity: '/wt/owen', hostPath: '/host/owen', main: false });
    let resumed = false;
    const discovery = {
      target: async () => undefined,
      worktreesNow: () => [cora, owen],
      // the Conversation lives under owen; a scan of cora's directory returns nothing
      conversations: conversationsIn([{ kind: 'claude', id: conversationId, name: 'alpha', lastActiveAt: 100, directory: '/host/owen' }]),
      dashboard: async () => ({ generation: 1, places: [], adapters: {}, agents: [], projects: [] }),
    };
    const launch = { canResumeConversation: () => true, resumeConversation: async () => { resumed = true; return true; } };
    const app = await buildApp(testConfig({ adapters: terminalSwitchAdapters() }), { auth: new AuthService(hash, Buffer.alloc(32, 55).toString('base64url')), discovery: discovery as never, launch: launch as never });
    try {
      const headers = await authenticatedHeaders(app);
      // asking cora to resume owen's Conversation is refused before any handoff
      const switched = await app.inject({ method: 'POST', url: `/api/worktrees/${encodeURIComponent(cora.id)}/conversations/switch`, headers, payload: { kind: 'claude', id: conversationId } });
      expect(switched.statusCode).toBe(409);
      expect(switched.json()).toEqual({ error: 'This conversation is not available to the current agent in this worktree.' });
      expect(resumed).toBe(false);
    } finally {
      await app.close();
    }
  }, 15_000);

  it('refuses when the home Worktree lists a different Conversation than the requested id', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const cora = testWorktree({ id: 'potato:/wt/cora', projectId: 'potato', label: 'Cora', path: '/wt/cora', identity: '/wt/cora', hostPath: '/host/cora' });
    let resumed = false;
    const otherId = '0198c333-4444-7444-8444-444444444444';
    const discovery = {
      target: async () => undefined,
      worktreesNow: () => [cora],
      // the directory holds a Conversation, but not the requested id — the row must match by id
      conversations: conversationsIn([{ kind: 'claude', id: otherId, name: 'someone else', lastActiveAt: 100, directory: '/host/cora' }]),
      dashboard: async () => ({ generation: 1, places: [], adapters: {}, agents: [], projects: [] }),
    };
    const launch = { canResumeConversation: () => true, resumeConversation: async () => { resumed = true; return true; } };
    const app = await buildApp(testConfig({ adapters: terminalSwitchAdapters() }), { auth: new AuthService(hash, Buffer.alloc(32, 59).toString('base64url')), discovery: discovery as never, launch: launch as never });
    try {
      const headers = await authenticatedHeaders(app);
      const switched = await app.inject({ method: 'POST', url: `/api/worktrees/${encodeURIComponent(cora.id)}/conversations/switch`, headers, payload: { kind: 'claude', id: conversationId } });
      expect(switched.statusCode).toBe(409);
      expect(switched.json()).toEqual({ error: 'This conversation is not available to the current agent in this worktree.' });
      expect(resumed).toBe(false);
    } finally {
      await app.close();
    }
  }, 15_000);

  it('rejects an id its Adapter will not resume, before any handoff', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const cora = testWorktree({ id: 'potato:/wt/cora', projectId: 'potato', label: 'Cora', path: '/wt/cora', identity: '/wt/cora', hostPath: '/host/cora' });
    let scanned = false;
    let resumed = false;
    const discovery = {
      target: async () => undefined,
      worktreesNow: () => [cora],
      conversations: async () => { scanned = true; return []; },
      dashboard: async () => ({ generation: 1, places: [], adapters: {}, agents: [], projects: [] }),
    };
    const launch = { canResumeConversation: () => true, resumeConversation: async () => { resumed = true; return true; } };
    const app = await buildApp(testConfig({ adapters: terminalSwitchAdapters() }), { auth: new AuthService(hash, Buffer.alloc(32, 56).toString('base64url')), discovery: discovery as never, launch: launch as never });
    try {
      const headers = await authenticatedHeaders(app);
      const switched = await app.inject({ method: 'POST', url: `/api/worktrees/${encodeURIComponent(cora.id)}/conversations/switch`, headers, payload: { kind: 'claude', id: 'not-a-session' } });
      expect(switched.statusCode).toBe(409);
      expect(switched.json()).toEqual({ error: 'This conversation cannot be resumed.' });
      // the validId gate fails closed before the home-Worktree scan or any resume
      expect(scanned).toBe(false);
      expect(resumed).toBe(false);
    } finally {
      await app.close();
    }
  }, 15_000);

  it('refuses when the resolved kind is not launchable, before closing the live agent', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const cora = testWorktree({ id: 'potato:/wt/cora', projectId: 'potato', label: 'Cora', path: '/wt/cora', identity: '/wt/cora', hostPath: '/host/cora' });
    const idle = stated({ id: 'agent-1', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, home: '/host/cora', projectId: 'potato', worktreeId: cora.id, title: 'Ready' });
    let closed = false;
    let resumed = false;
    const discovery = {
      target: async (id: string) => id === idle.id ? { agent: idle, socket } : undefined,
      worktreesNow: () => [cora],
      conversations: conversationsIn([{ kind: 'claude', id: conversationId, name: 'alpha', lastActiveAt: 100, directory: '/host/cora' }]),
      dashboard: async () => ({ generation: 1, places: [], adapters: {}, agents: [idle], projects: [] }),
    };
    // some kind is launchable (canResumeConversation true), but the row's own kind is not
    const launch = { canResumeConversation: () => true, isLaunchableKind: (kind: AgentKind) => kind !== 'claude', resumeConversation: async () => { resumed = true; return true; } };
    // expose no pending queue or reset during the handoff
    const app = await buildApp(testConfig({ adapters: terminalSwitchAdapters() }), { auth: new AuthService(hash, Buffer.alloc(32, 60).toString('base64url')), discovery: discovery as never, launch: launch as never, queuedPrompts: { list: async () => [], resets: { get: async () => undefined } } as never, tmux: { close: async () => { closed = true; return true; } } as never });
    try {
      const headers = await authenticatedHeaders(app);
      const switched = await app.inject({ method: 'POST', url: `/api/worktrees/${encodeURIComponent(cora.id)}/conversations/switch`, headers, payload: { kind: 'claude', id: conversationId } });
      expect(switched.statusCode).toBe(409);
      expect(switched.json()).toEqual({ error: 'This conversation cannot be resumed.' });
      // the idle agent is never closed for an unlaunchable kind
      expect(closed).toBe(false);
      expect(resumed).toBe(false);
    } finally {
      await app.close();
    }
  }, 15_000);

  it('resolves a codex-family row to the Worktree\'s remembered kind, overriding a stale client kind', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const root = await mkdtemp(join(tmpdir(), 'rac-switch-family-'));
    const codexStore = join(root, 'codex');
    const sessionDirectory = join(codexStore, 'sessions', '2026', '12', '05');
    const owen = testWorktree({ id: 'potato:/wt/owen', projectId: 'potato', label: 'Owen', path: '/wt/owen', identity: '/wt/owen', hostPath: '/host/owen' });
    const cora = testWorktree({ id: 'potato:/wt/cora', projectId: 'potato', label: 'Cora', path: '/wt/cora', identity: '/wt/cora', hostPath: '/host/cora', main: false });
    const coraConversationId = '0198c333-4444-7444-8444-444444444444';
    const resumes: Array<{ worktreeId: string; kind?: AgentKind }> = [];
    let launchedOn: string | undefined;
    let nativeReady = false;
    const replacement = (worktreeId: string) => stated({ id: `agent-${worktreeId}`, pane: { paneId: '%2', sessionId: 'socket:$2', socketFingerprint: 'socket' }, home: worktreeId === owen.id ? '/host/owen' : '/host/cora', projectId: 'potato', worktreeId, title: 'Ready' });
    const discovery = {
      target: async () => undefined,
      worktreesNow: () => [owen, cora],
      // the shared Codex reader emits one codex-tagged row per rollout, each under its home directory
      conversations: conversationsIn([
        { kind: 'codex', id: conversationId, name: 'owen chat', lastActiveAt: 300, directory: '/host/owen' },
        { kind: 'codex', id: coraConversationId, name: 'cora chat', lastActiveAt: 200, directory: '/host/cora' },
      ]),
      dashboard: async () => ({ generation: launchedOn === undefined ? 1 : 2, places: [], adapters: {}, agents: launchedOn === undefined ? [] : [replacement(launchedOn)], projects: [] }),
    };
    const launch = { canResumeConversation: () => true, resumeConversation: async (worktreeId: string, _id: string, kind?: AgentKind) => { resumes.push({ worktreeId, kind }); launchedOn = worktreeId; return true; } };
    // Owen last launched OMX; Cora last launched Claude (not codex-family → stays Codex)
    const worktreeStore = { launchProfiles: async () => ({ [owen.id]: 'omx', [cora.id]: 'claude' }) };
    await mkdir(sessionDirectory, { recursive: true });
    await writeFile(join(sessionDirectory, `rollout-owen-${conversationId}.jsonl`), `${JSON.stringify({ type: 'session_meta', payload: { id: conversationId, cwd: '/host/owen', originator: 'codex-tui' } })}\n`);
    await writeFile(join(sessionDirectory, `rollout-cora-${coraConversationId}.jsonl`), `${JSON.stringify({ type: 'session_meta', payload: { id: coraConversationId, cwd: '/host/cora', originator: 'codex-tui' } })}\n`);
    const native = { program: '/bin/false', args: [], env: { CODEX_HOME: codexStore }, launchable: true };
    // refuse the first child replacement, then admit the same exact prepared handoff
    const nativeCodexRuntime = nativeReadinessFixture(async kind => nativeReady
      ? { state: 'ready', kind, generationId: 'gen_fixture', proofId: 'proof_fixture', contextId: 'ctx_fixture', provedAt: '2026-12-05T00:00:00.000Z' }
      : { state: 'unavailable', reason: 'compatibility_probe_unavailable' });
    const app = await buildApp(testConfig({ adapters: { codex: native, omx: native, claude: { program: '/bin/false', args: [], env: {}, launchable: true, transport: 'tmux' as const } } }), { auth: new AuthService(hash, Buffer.alloc(32, 57).toString('base64url')), discovery: discovery as never, launch: launch as never, worktreeStore: worktreeStore as never, launchPollDelay: async () => undefined, nativeCodexRuntime });
    try {
      const headers = await authenticatedHeaders(app);
      // the client sends a stale `codex` kind, but Owen last launched OMX, so the server
      // re-resolves the shared rollout to OMX rather than trusting the payload
      const refused = await app.inject({ method: 'POST', url: `/api/worktrees/${encodeURIComponent(owen.id)}/conversations/switch`, headers, payload: { kind: 'codex', id: conversationId } });
      expect(refused.statusCode).toBe(409);
      expect(resumes).toEqual([]);
      nativeReady = true;
      const toOwen = await app.inject({ method: 'POST', url: `/api/worktrees/${encodeURIComponent(owen.id)}/conversations/switch`, headers, payload: { kind: 'codex', id: conversationId } });
      expect(toOwen.statusCode).toBe(201);
      launchedOn = undefined;
      // the client sends `omx`, but Cora last launched a non-codex kind, so it resumes under Codex
      const toCora = await app.inject({ method: 'POST', url: `/api/worktrees/${encodeURIComponent(cora.id)}/conversations/switch`, headers, payload: { kind: 'omx', id: coraConversationId } });
      expect(toCora.statusCode).toBe(201);
      expect(resumes).toEqual([{ worktreeId: owen.id, kind: 'omx' }, { worktreeId: cora.id, kind: 'codex' }]);
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 15_000);

  it('404s an unknown Worktree and 400s a malformed switch target', async () => {
    const hash = await argon2.hash('synthetic-password', { type: argon2.argon2id });
    const cora = testWorktree({ id: 'potato:/wt/cora', projectId: 'potato', label: 'Cora', path: '/wt/cora', identity: '/wt/cora', hostPath: '/host/cora' });
    const discovery = { target: async () => undefined, worktreesNow: () => [cora], place: async () => undefined, conversations: async () => [], dashboard: async () => ({ generation: 1, places: [], adapters: {}, agents: [], projects: [] }) };
    const app = await buildApp(testConfig({ adapters: terminalSwitchAdapters() }), { auth: new AuthService(hash, Buffer.alloc(32, 58).toString('base64url')), discovery: discovery as never });
    try {
      const headers = await authenticatedHeaders(app);
      const unknown = await app.inject({ method: 'POST', url: '/api/worktrees/nope/conversations/switch', headers, payload: { kind: 'claude', id: conversationId } });
      const noKind = await app.inject({ method: 'POST', url: `/api/worktrees/${encodeURIComponent(cora.id)}/conversations/switch`, headers, payload: { id: conversationId } });
      const badKind = await app.inject({ method: 'POST', url: `/api/worktrees/${encodeURIComponent(cora.id)}/conversations/switch`, headers, payload: { kind: 'nope', id: conversationId } });
      const noId = await app.inject({ method: 'POST', url: `/api/worktrees/${encodeURIComponent(cora.id)}/conversations/switch`, headers, payload: { kind: 'claude' } });
      expect(unknown.statusCode).toBe(404);
      expect(noKind.statusCode).toBe(400);
      expect(badKind.statusCode).toBe(400);
      expect(noId.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  }, 15_000);
});
