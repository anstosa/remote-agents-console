import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { DeviceService } from '../src/auth/devices.js';
import { LaunchOptionsService } from '../src/launch/options.js';
import type { LaunchService } from '../src/launch/service.js';
import { PromptHistoryService } from '../src/prompt-history/service.js';
import { QueuedPromptService } from '../src/prompts/queue.js';
import { NativeStructuredLaunchError } from '../src/transports/native-launch-error.js';
import { holderProcesses, StructuredAgents } from '../src/transports/structured-agents.js';
import type { NativeCodexComposition } from '../src/transports/native-codex-runtime.js';
import type { StockOmxRuntimeProvider } from '../src/transports/stock-omx-provider-contract.js';
import { WorktreeLaunchStore } from '../src/worktrees/store.js';
import { stated } from './helpers/agent.js';
import { authenticatedHeaders, testAuthService } from './helpers/auth.js';
import { testConfig, testWorktree } from './helpers/config.js';
import { nativeReadinessFixture } from './helpers/native-compatibility.js';

const conversationId = '0198c333-3333-7333-8333-333333333333';
const socket = { path: '/tmp/fixture-tmux', fingerprint: 'fixture-socket', device: 1, inode: 2 };
const adapter = { program: '/bin/false', args: [], env: {}, launchable: true };

// restore fake bridging after each independent request
afterEach(() => { vi.unstubAllEnvs(); });

// drive the real restart route against scoped stores and a controlled pane inventory
async function restartFixture(root: string, { kind, worktree, conversation, terminal, runtime, events }: {
  kind: 'claude' | 'omx'; worktree: ReturnType<typeof testWorktree>; conversation?: string; terminal?: true;
  runtime?: NativeCodexComposition; events: string[];
}) {
  const adapters = { [kind]: { ...adapter, env: { CODEX_HOME: root }, ...(terminal === true ? { transport: 'tmux' as const } : {}) } };
  const source = { ...stated({ id: 'source', home: worktree.identity, worktreeId: worktree.id, title: 'Ready', transport: 'tmux' as const, recoveryProcessKey: 'source-birth', ...(conversation === undefined ? {} : { conversationId: conversation }), pane: { paneId: '%1', sessionId: 'fixture-socket:$1', socketFingerprint: socket.fingerprint } }), kind };
  let replaced = false;
  const replacement = { ...source, id: 'replacement', pane: { ...source.pane, paneId: '%2' } };
  // publish the exact replacement only after it is bound
  const start = async (bind: Parameters<LaunchService['resume']>[4]) => {
    events.push('resume');
    replaced = await bind?.(replacement.id) === true;
    return replaced;
  };
  const launch = { canResumeConversation: () => true,
    resume: vi.fn(async (...[, , , , bind]: Parameters<LaunchService['resume']>) => await start(bind)),
    resumeConversation: vi.fn(async (...[, , , , , bind]: Parameters<LaunchService['resumeConversation']>) => await start(bind)),
    launch: vi.fn(async (...[, , , , , , bind]: Parameters<LaunchService['launch']>) => await start(bind))
  };
  // record every destructive callback instead of contacting the host
  const close = vi.fn(async () => { events.push('close'); return true; });
  // retain the provider callback used by the real structured preflight
  const structuredAgents = new StructuredAgents(holderProcesses(launch as never, adapters, undefined, root, undefined, runtime), { file: join(root, 'agents.json') });
  const app = await buildApp(testConfig({ adapters, launchHome: root }), {
    auth: await testAuthService(),
    devices: new DeviceService(join(root, 'devices.json')),
    discovery: {
      worktreesNow: () => [worktree],
      dashboard: async () => ({ agents: replaced ? [replacement] : [source], places: [], projects: [] }),
      target: async () => ({ agent: source, socket }),
      restartConversationId: async () => conversation,
      restartPane: () => ({ paneId: '%1', sessionId: '$1', socket, reportedSession: conversation })
    } as never,
    launch: launch as never,
    launchOptions: new LaunchOptionsService(adapters, {
      // do not probe a real executable or catalog while preparing the fixture choice
      capabilities: async () => ({}),
      omxProbe: async () => { throw new Error('fixture has no model catalog'); }
    }),
    tmux: { close, closePaneForRestart: close } as never,
    structuredAgents,
    nativeCodexRuntime: runtime ?? nativeReadinessFixture(),
    queuedPrompts: new QueuedPromptService(join(root, 'queue.json')),
    promptHistory: new PromptHistoryService(join(root, 'prompt-history.json')),
    worktreeStore: new WorktreeLaunchStore({ file: join(root, 'worktrees.json') }),
    launchPollDelay: async () => {}
  });
  try {
    const response = await app.inject({ method: 'POST', url: '/api/agents/source/restart', headers: await authenticatedHeaders(app) });
    return { response, close, launch };
  } finally { await app.close(); }
}

describe('agent interface restart preflight', () => {
  // readable conversation history is not permission to resume an unowned stock thread
  it.each([false, true])('checks exact stock ownership before closing Terminal OMX (owned=%s)', async owned => {
    const root = await mkdtemp(join(tmpdir(), 'rac-omx-restart-preflight-'));
    try {
      vi.stubEnv('RAC_HOST_TMUX_DIR', undefined);
      vi.stubEnv('RAC_HOST_TMUX_SOURCE', join(root, 'tmux'));
      const worktree = testWorktree({ path: join(root, 'worktree') });
      const sessions = join(root, 'sessions', '2026', '12', '25');
      await mkdir(sessions, { recursive: true });
      await writeFile(join(sessions, `rollout-${conversationId}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: conversationId, cwd: worktree.identity, originator: 'codex-tui' } }) + '\n');
      const events: string[] = [];
      const runtime = nativeReadinessFixture();
      const launchContext = vi.fn((cwd: string) => ({ cwd, interactionMode: 'default' as const }));
      // report an installed ready runtime separately from the thread owner
      const readiness = vi.fn(async () => { events.push('ready'); return { state: 'ready' as const, kind: 'omx' as const, generationId: 'gen_fixture', proofId: 'proof_fixture', contextId: 'ctx_fixture', provedAt: '2026-12-05T00:00:00.000Z' }; });
      const preflightResume = vi.fn(async () => {
        events.push('ownership');
        // refuse before a holder or terminal close is attempted
        if (!owned) throw new NativeStructuredLaunchError('omx_stock_resume_unowned');
      });
      runtime.stockOmx = { launchContext, readiness, preflightResume } as StockOmxRuntimeProvider;
      const { response, close, launch } = await restartFixture(root, { kind: 'omx', worktree, conversation: conversationId, runtime, events });

      expect(response.statusCode, response.body).toBe(owned ? 201 : 409);
      expect(launchContext).toHaveBeenCalledExactlyOnceWith(worktree.identity, expect.anything());
      expect(readiness).toHaveBeenCalledExactlyOnceWith({ cwd: worktree.identity, interactionMode: 'default' });
      expect(preflightResume).toHaveBeenCalledExactlyOnceWith(conversationId, undefined);
      expect(events).toEqual(owned ? ['ready', 'ownership', 'close', 'resume'] : ['ready', 'ownership']);
      expect(close).toHaveBeenCalledTimes(owned ? 1 : 0);
      expect(launch.resumeConversation).toHaveBeenCalledTimes(owned ? 1 : 0);
      // never substitute fresh or latest for a known conversation
      expect(launch.resume).not.toHaveBeenCalled();
      expect(launch.launch).not.toHaveBeenCalled();
      // confirm the exact thread on admission and the refusal on a missing owner
      if (owned) expect(launch.resumeConversation).toHaveBeenCalledExactlyOnceWith(worktree.id, conversationId, 'omx', expect.anything(), undefined, expect.any(Function));
      else expect(response.json()).toMatchObject({ error: 'omx_stock_resume_unowned' });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  // only structured destinations need one identical host and server worktree path
  it.each([undefined, true] as const)('guards an aliased bridged Claude restart before closure (terminal=%s)', async terminal => {
    const root = await mkdtemp(join(tmpdir(), 'rac-claude-restart-preflight-'));
    try {
      vi.stubEnv('RAC_HOST_TMUX_DIR', join(root, 'tmux'));
      vi.stubEnv('RAC_HOST_TMUX_SOURCE', join(root, 'tmux'));
      const worktree = testWorktree({ path: join(root, 'worktree'), hostPath: join(root, 'host-worktree') });
      const events: string[] = [];
      const { response, close, launch } = await restartFixture(root, { kind: 'claude', worktree, ...(terminal === undefined ? {} : { terminal }), events });

      expect(response.statusCode, response.body).toBe(terminal === true ? 201 : 409);
      expect(events).toEqual(terminal === true ? ['close', 'resume'] : []);
      expect(close).toHaveBeenCalledTimes(terminal === true ? 1 : 0);
      expect(launch.resume).toHaveBeenCalledTimes(terminal === true ? 1 : 0);
      // the default transcript refusal cannot fall back to terminal
      if (terminal === undefined) expect(response.json()).toMatchObject({ error: 'launch_target_unavailable' });
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
