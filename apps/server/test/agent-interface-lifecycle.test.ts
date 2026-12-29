import { describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import type { LaunchService } from '../src/launch/service.js';
import { PromptHistoryService } from '../src/prompt-history/service.js';
import { QueuedPromptService } from '../src/prompts/queue.js';
import { nativeReadinessFixture } from './helpers/native-compatibility.js';
import { stated } from './helpers/agent.js';
import { authenticatedHeaders, testAuthService } from './helpers/auth.js';
import { testConfig, testWorktree } from './helpers/config.js';

const conversationId = '0198c333-3333-7333-8333-333333333333';
const socket = { fingerprint: 'socket', path: '/tmp/tmux', device: 1, inode: 2 };

describe('ordinary agent interface lifecycle', () => {
  // terminal creation does not depend on structured readiness or stock ownership
  it.each(['codex', 'omx'] as const)('launches Terminal %s without native preflight', async kind => {
    const root = await mkdtemp(join(tmpdir(), 'rac-terminal-launch-'));
    const worktree = testWorktree();
    const replacement = { ...stated({ id: 'new', home: worktree.path, title: 'Ready', worktreeId: worktree.id }), kind };
    let launched = false;
    // expose the newly launched pane only after its terminal callback executes
    const start = vi.fn(async () => { launched = true; return true; });
    const readiness = vi.fn(async () => ({ state: 'unavailable' as const, reason: 'compatibility_probe_unavailable' as const }));
    const runtime = nativeReadinessFixture(readiness);
    const app = await buildApp(testConfig({ agentsResumeFirstConversation: false, adapters: { [kind]: { program: '/bin/false', args: [], env: {}, transport: 'tmux', launchable: true } } }), {
      auth: await testAuthService(),
      discovery: { worktreesNow: () => [worktree], dashboard: async () => ({ agents: launched ? [replacement] : [], places: [], projects: [] }) } as never,
      launch: { launch: start } as never,
      queuedPrompts: new QueuedPromptService(join(root, 'queue.json')),
      nativeCodexRuntime: runtime,
      launchPollDelay: async () => {}
    });
    try {
      const response = await app.inject({ method: 'POST', url: `/api/worktrees/${encodeURIComponent(worktree.id)}/launch`, headers: await authenticatedHeaders(app), payload: { kind } });
      expect(response.statusCode, response.body).toBe(201);
      expect(start).toHaveBeenCalledOnce();
      expect(readiness).not.toHaveBeenCalled();
    } finally { await app.close(); await rm(root, { recursive: true, force: true }); }
  });

  // exact source history must remain in the destination account before any destructive restart
  it.each([true, false])('restarts legacy Terminal with destination history present=%s and no native runtime', async available => {
    const root = await mkdtemp(join(tmpdir(), 'rac-terminal-restart-'));
    const worktree = testWorktree();
    const source = stated({ id: 'source', home: worktree.path, title: 'Ready', transport: 'tmux' as const, worktreeId: worktree.id, conversationId, manualInputOnly: true as const, recoveryProcessKey: 'source-birth', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' } });
    const replacement = { ...source, id: 'replacement', manualInputOnly: undefined, pane: { ...source.pane, paneId: '%2' } };
    let replaced = false;
    // create only the destination account's exact source conversation
    if (available) {
      const sessions = join(root, 'sessions', '2026', '12', '25');
      await mkdir(sessions, { recursive: true });
      await writeFile(join(sessions, `rollout-${conversationId}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: conversationId, cwd: worktree.path, originator: 'codex-tui' } }) + '\n');
    }
    const close = vi.fn(async () => true);
    // observe exact resume without providing any structured readiness service
    const resume = vi.fn(async (...[, , , , , bind]: Parameters<LaunchService['resumeConversation']>) => { replaced = await bind?.(replacement.id) === true; return replaced; });
    const app = await buildApp(testConfig({ adapters: { codex: { program: '/bin/false', args: [], env: { CODEX_HOME: root }, transport: 'tmux', launchable: true } } }), {
      auth: await testAuthService(),
      discovery: {
        worktreesNow: () => [worktree],
        dashboard: async () => ({ agents: replaced ? [replacement] : [source], places: [], projects: [] }),
        target: async () => ({ agent: source, socket }),
        restartConversationId: async () => conversationId,
        restartPane: () => ({ paneId: '%1', sessionId: '$1', socket, reportedSession: conversationId })
      } as never,
      launch: { canResumeConversation: () => true, resumeConversation: resume } as never,
      tmux: { closePaneForRestart: close } as never,
      promptHistory: new PromptHistoryService(join(root, 'history.json')),
      queuedPrompts: new QueuedPromptService(join(root, 'queue.json')),
      launchPollDelay: async () => {}
    });
    try {
      const response = await app.inject({ method: 'POST', url: '/api/agents/source/restart', headers: await authenticatedHeaders(app) });
      expect(response.statusCode, response.body).toBe(available ? 201 : 409);
      expect(close).toHaveBeenCalledTimes(available ? 1 : 0);
      expect(resume).toHaveBeenCalledTimes(available ? 1 : 0);
      // exact history can never become a latest or fresh launch
      if (available) expect(resume).toHaveBeenCalledWith(worktree.id, conversationId, 'codex', expect.anything(), undefined, expect.any(Function));
    } finally { await app.close(); await rm(root, { recursive: true, force: true }); }
  });
});

// exact picker targets are distinct from fresh kind-change requests
describe('interface-aware conversation selection', () => {
  // a compatible cross-kind terminal replacement keeps the requested destination thread
  it.each([true, false])('preserves an explicit cross-kind target when destination history exists=%s', async available => {
    const root = await mkdtemp(join(tmpdir(), 'rac-interface-picker-'));
    const worktree = testWorktree();
    const source = { ...stated({ id: 'source', home: worktree.path, title: 'Ready', transport: 'tmux' as const, worktreeId: worktree.id, conversationId: '0198c444-4444-7444-8444-444444444444', pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' } }), kind: 'claude' as const };
    const replacement = { ...stated({ id: 'replacement', home: worktree.path, title: 'Ready', transport: 'tmux' as const, worktreeId: worktree.id }), conversationId };
    let replaced = false;
    const close = vi.fn(async () => true);
    // retain the selected id rather than the source's different provider history
    const resume = vi.fn(async (...[, , , , , bind]: Parameters<LaunchService['resumeConversation']>) => { replaced = await bind?.(replacement.id) === true; return replaced; });
    const app = await buildApp(testConfig({ adapters: { codex: { program: '/bin/false', args: [], env: { CODEX_HOME: root }, transport: 'tmux', launchable: true }, claude: { program: '/bin/false', args: [], env: {}, transport: 'tmux', launchable: true } } }), {
      auth: await testAuthService(),
      discovery: {
        worktreesNow: () => [worktree],
        dashboard: async () => ({ agents: replaced ? [replacement] : [source], places: [], projects: [] }),
        target: async () => ({ agent: source, socket }),
        conversations: async (_directories: string[], options: { env?: NodeJS.ProcessEnv }) => available && options.env?.CODEX_HOME === root ? [{ kind: 'codex', id: conversationId, name: 'selected', lastActiveAt: 1, directory: worktree.path }] : []
      } as never,
      launch: { canResumeConversation: () => true, isLaunchableKind: () => true, resumeConversation: resume } as never,
      tmux: { close } as never,
      promptHistory: new PromptHistoryService(join(root, 'history.json')),
      queuedPrompts: new QueuedPromptService(join(root, 'queue.json')),
      launchPollDelay: async () => {}
    });
    try {
      const response = await app.inject({ method: 'POST', url: `/api/worktrees/${encodeURIComponent(worktree.id)}/conversations/switch`, headers: await authenticatedHeaders(app), payload: { kind: 'codex', id: conversationId } });
      expect(response.statusCode, response.body).toBe(available ? 201 : 409);
      expect(close).toHaveBeenCalledTimes(available ? 1 : 0);
      expect(resume).toHaveBeenCalledTimes(available ? 1 : 0);
      // exact selection cannot silently become a fresh or latest launch
      if (available) expect(resume).toHaveBeenCalledWith(worktree.id, conversationId, 'codex', expect.anything(), undefined, expect.any(Function));
    } finally { await app.close(); await rm(root, { recursive: true, force: true }); }
  });

  // changing future launch preference must not change a retained structured record's account
  it('switches a retained native conversation through its actual provider under Terminal defaults', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-interface-retained-'));
    const worktree = testWorktree();
    const sessions = join(root, 'sessions', '2026', '12', '25');
    await mkdir(sessions, { recursive: true });
    await writeFile(join(sessions, `rollout-${conversationId}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: conversationId, cwd: worktree.path, originator: 'codex-tui' } }) + '\n');
    const source = stated({ id: 'native', home: worktree.path, title: 'Ready', transport: 'structured' as const, worktreeId: worktree.id, structured: { lifecycle: 'live' as const, revision: 1 } });
    const conversations = vi.fn(async (_directories: string[], options: { env?: NodeJS.ProcessEnv }) => options.env?.CODEX_HOME === root ? [{ kind: 'codex', id: conversationId, name: 'selected', lastActiveAt: 1, directory: worktree.path }] : []);
    const app = await buildApp(testConfig({ adapters: { codex: { program: '/bin/false', args: [], env: { CODEX_HOME: join(root, 'different-terminal-account') }, transport: 'tmux', launchable: true } } }), {
      auth: await testAuthService(),
      discovery: { worktreesNow: () => [worktree], dashboard: async () => ({ agents: [source], places: [], projects: [] }), conversations } as never,
      launch: { canResumeConversation: () => true, isLaunchableKind: () => true } as never,
      queuedPrompts: new QueuedPromptService(join(root, 'queue.json'))
    });
    const environment = vi.spyOn(app.structuredAgents, 'conversationEnvironment').mockReturnValue({ CODEX_HOME: root });
    const switchConversation = vi.spyOn(app.structuredAgents, 'switchConversation').mockResolvedValue('ok');
    try {
      const response = await app.inject({ method: 'POST', url: `/api/worktrees/${encodeURIComponent(worktree.id)}/conversations/switch`, headers: await authenticatedHeaders(app), payload: { kind: 'codex', id: conversationId } });
      expect(response.statusCode, response.body).toBe(201);
      expect(switchConversation).toHaveBeenCalledWith(source.id, conversationId);
      expect(environment).toHaveBeenCalledWith('codex');
    } finally { await app.close(); await rm(root, { recursive: true, force: true }); }
  });
});
