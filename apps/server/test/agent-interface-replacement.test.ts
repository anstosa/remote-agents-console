import { describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { QueuedPromptService } from '../src/prompts/queue.js';
import { StructuredAgents } from '../src/transports/structured-agents.js';
import type { StructuredEvent } from '../src/transports/structured.js';
import { stated } from './helpers/agent.js';
import { authenticatedHeaders, testAuthService } from './helpers/auth.js';
import { testConfig, testWorktree } from './helpers/config.js';

const conversationId = '0198c333-3333-7333-8333-333333333333';

// create exact inactive records without inventing a disconnected native holder
describe('exact inactive replacement', () => {
  // ordinary inactive records require their own key, not reconnect shutdown authority
  it.each(['failed', 'exited', 'live'] as const)('closes only the exact eligible %s record', async lifecycle => {
    const root = await mkdtemp(join(tmpdir(), 'rac-inactive-close-'));
    const file = join(root, 'agents.json');
    await writeFile(file, JSON.stringify([{ id: 'native', kind: 'codex', placeId: 'proj:/repo', home: '/repo', sandboxed: false, lifecycle, origin: 'operator', launchedAt: 1, processGeneration: 3 }]));
    const agents = new StructuredAgents({ start: async () => undefined, attach: async () => undefined, stop: async () => {}, stderr: async () => '' }, { file });
    try {
      const key = (await agents.agent('native'))!.recoveryProcessKey!;
      expect(await agents.turns.closeReplacement?.('native', { recoveryProcessKey: 'stale-key', lifecycle })).toBe(false);
      expect(await agents.has('native')).toBe(true);
      expect(await agents.turns.closeReplacement?.('native', { recoveryProcessKey: key, lifecycle })).toBe(lifecycle !== 'live');
      expect(await agents.has('native')).toBe(lifecycle === 'live');
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  // switching conversation during destination preparation invalidates an idle restart fence
  it('refuses to close a live source whose conversation changed under the same process key', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-live-restart-fence-'));
    let emit: (event: StructuredEvent) => void = () => {};
    const stop = vi.fn(async () => {});
    const agents = new StructuredAgents({
      start: async (launch, events) => {
        emit = events;
        // report only this synthetic fixture process, never infer readiness from its label
        queueMicrotask(() => events({ type: 'report', report: { loaded: true, nonce: launch.nonce, sandbox: { engaged: false, reason: 'not sandboxed' } } }));
        return { holder: { agentId: launch.id, pane: '%1', socket: '/tmp/rac-live-fence.sock' }, connection: { close: () => {} } as never };
      }, attach: async () => undefined, stop, stderr: async () => ''
    }, { file: join(root, 'agents.json') });
    try {
      const id = (await agents.launch({ id: 'proj:/repo', kind: 'worktree', projectId: 'proj', home: '/repo', label: 'Repo' }, 'claude', { sandboxed: false }))!;
      emit({ type: 'conversation', id: conversationId });
      const original = (await agents.agent(id))!;
      const expected = { recoveryProcessKey: original.recoveryProcessKey!, conversationId, lifecycle: 'live' as const };
      emit({ type: 'conversation', id: '0198c444-4444-7444-8444-444444444444' });
      expect(await agents.turns.closeReplacement?.(id, expected)).toBe(false);
      expect(stop).not.toHaveBeenCalled();
      const current = (await agents.agent(id))!;
      expect(await agents.turns.closeReplacement?.(id, { recoveryProcessKey: current.recoveryProcessKey!, conversationId: current.conversationId, lifecycle: 'live' })).toBe(true);
      expect(stop).toHaveBeenCalledOnce();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  // failed sources use the selected terminal account and preserve pending queues
  it.each(['ready', 'missing-history', 'queued'] as const)('replaces a failed native source only when %s permits', async condition => {
    const root = await mkdtemp(join(tmpdir(), 'rac-inactive-replacement-'));
    const worktree = testWorktree();
    const file = join(root, 'agents.json');
    const sessions = join(root, 'sessions', '2026', '12', '25');
    await mkdir(sessions, { recursive: true });
    await writeFile(join(sessions, `rollout-${conversationId}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: conversationId, cwd: worktree.path, originator: 'codex-tui' } }) + '\n');
    await writeFile(file, JSON.stringify([{ id: 'native', kind: 'codex', placeId: worktree.id, home: worktree.path, sandboxed: false, lifecycle: 'failed', origin: 'operator', launchedAt: 1, processGeneration: 3 }]));
    const agents = new StructuredAgents({ start: async () => undefined, attach: async () => undefined, stop: async () => {}, stderr: async () => '' }, { file });
    const source = { ...(await agents.agent('native'))!, worktreeId: worktree.id };
    let replaced = false;
    const queue = new QueuedPromptService(join(root, 'queue.json'));
    // a failed source with queued work cannot be removed by a Conversation switch
    if (condition === 'queued') await queue.enqueue('agent:native', 'Keep this pending');
    const terminalStore = condition === 'missing-history' ? join(root, 'other-terminal-account') : root;
    const resume = vi.fn(async () => { replaced = true; return true; });
    const close = vi.spyOn(agents.turns, 'closeReplacement');
    vi.spyOn(agents, 'conversationEnvironment').mockReturnValue({ CODEX_HOME: root });
    const app = await buildApp(testConfig({ adapters: { codex: { program: '/bin/false', args: [], env: { CODEX_HOME: terminalStore }, transport: 'tmux', launchable: true } } }), {
      auth: await testAuthService(), structuredAgents: agents,
      discovery: {
        worktreesNow: () => [worktree],
        dashboard: async () => ({ agents: replaced ? [stated({ id: 'replacement', home: worktree.path, title: 'Ready', worktreeId: worktree.id })] : [source], places: [], projects: [] }),
        conversations: async (_directories: string[], options: { env?: NodeJS.ProcessEnv }) => options.env?.CODEX_HOME === root ? [{ kind: 'codex', id: conversationId, name: 'selected', lastActiveAt: 1, directory: worktree.path }] : []
      } as never,
      launch: { canResumeConversation: () => true, isLaunchableKind: () => true, resumeConversation: resume } as never,
      queuedPrompts: queue, launchPollDelay: async () => {}
    });
    try {
      const response = await app.inject({ method: 'POST', url: `/api/worktrees/${encodeURIComponent(worktree.id)}/conversations/switch`, headers: await authenticatedHeaders(app), payload: { kind: 'codex', id: conversationId } });
      expect(response.statusCode, response.body).toBe(condition === 'ready' ? 201 : 409);
      expect(close).toHaveBeenCalledTimes(condition === 'ready' ? 1 : 0);
      expect(resume).toHaveBeenCalledTimes(condition === 'ready' ? 1 : 0);
      expect(await agents.has(source.id)).toBe(condition !== 'ready');
    } finally { await app.close(); await rm(root, { recursive: true, force: true }); }
  });
});
