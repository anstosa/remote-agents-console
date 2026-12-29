import { describe, expect, it, vi } from 'vitest';
import { structuredAdapterFor } from '../src/adapters/registry.js';
import { buildApp } from '../src/app.js';
import { NativeStructuredLaunchError } from '../src/transports/native-launch-error.js';
import { stated } from './helpers/agent.js';
import { authenticatedHeaders, testAuthService } from './helpers/auth.js';
import { testConfig, testWorktree } from './helpers/config.js';
import { testSocket } from './helpers/discovery-stubs.js';
import { nativeReadinessFixture } from './helpers/native-compatibility.js';

const worktree = testWorktree({ id: 'cora', path: '/worktrees/cora' });
const conversation = '0198c333-3333-7333-8333-333333333333';
const adapter = { program: '/bin/false', args: [], env: {}, launchable: true };

// issue a manual launch without starting a real agent or a tmux pane
async function launchWorktree({
  enabled = true,
  agent = 'none',
  kind = 'codex',
  stockOmx = false,
  concurrent = false,
  history,
  refused
}: {
  enabled?: boolean;
  agent?: 'none' | 'sibling' | 'review' | 'last-known' | 'outage' | 'alias' | 'other-worktree' | 'unmarked';
  kind?: 'codex' | 'claude' | 'omx';
  stockOmx?: boolean;
  concurrent?: boolean;
  history?: string;
  refused?: 'omx_stock_resume_unowned' | 'omx_workflow_launch_unproved';
}) {
  const newAgent = stated({ id: 'new-agent', home: worktree.identity, title: 'Ready', worktreeId: worktree.id,
    pane: { paneId: '%9', socketFingerprint: testSocket.fingerprint, sessionId: 'socket:$1' }, recoveryProcessKey: 'new-pane' });
  const prior = agent === 'none' || agent === 'outage' || agent === 'alias' ? [] : [{ ...newAgent, id: 'existing', worktreeId: agent === 'other-worktree' ? 'other' : agent === 'unmarked' ? undefined : worktree.id, ...(agent === 'review' ? { reviewRun: 'run_abcdefgh1234' } : {}) }];
  const listed = agent === 'last-known' ? [] : prior;
  let launched = false;
  let visible = !concurrent;
  let markHandoff!: () => void;
  let releaseHandoff!: () => void;
  // keep the first launch awaiting discovery while the competing request arrives
  const handoff = new Promise<void>(resolve => { markHandoff = resolve; });
  const gate = new Promise<void>(resolve => { releaseHandoff = resolve; });
  // only the launch primitive can make the new agent visible
  const start = async () => { launched = true; return true; };
  const launch = {
    launch: vi.fn(start), resume: vi.fn(start), resumeConversation: vi.fn(start),
    // only an owned receipt can allow a fresh launch from a partial census
    ...(agent === 'outage' ? { observeLaunch: async (dispatch: () => Promise<boolean>) => ({ launched: await dispatch(), receipt: {
      pane: { socket: testSocket, paneId: '%9', server: { pid: 1, startTime: '1' }, pane: { pid: 2, startTime: '2' } },
      matches: (candidate: typeof newAgent) => candidate.id === newAgent.id, current: async () => true
    } }) } : {})
  };
  const discovery = {
    worktreesNow: () => agent === 'alias' ? [worktree, { ...worktree, id: 'alias' }] : [worktree],
    dashboard: vi.fn(async (_force?: boolean, _freshAgents?: boolean) => ({
      generation: launched ? 2 : 1, places: [], projects: [], agents: launched && visible ? [...listed, newAgent] : listed,
      tmuxLastKnownAgents: agent === 'last-known' ? prior : [],
      ...(agent === 'outage' && !launched ? { tmuxOutage: { unavailableSockets: 1 } } : {})
    }))
  };
  const nativeCodexRuntime = nativeReadinessFixture();
  const preflightResume = vi.fn(async () => {
    // emulate a read-only provider ownership refusal
    if (refused !== undefined) throw new NativeStructuredLaunchError(refused);
  });
  // only the stock OMX case requires provider ownership preflight
  if (stockOmx) nativeCodexRuntime.stockOmx = { preflightResume } as never;
  const store = structuredAdapterFor(kind)!.conversations;
  const latest = vi.spyOn(store, 'latest').mockResolvedValue(history);
  const app = await buildApp(testConfig({ adapters: { [kind]: { ...adapter, ...(kind === 'claude' ? { transport: 'tmux' as const } : {}) } }, agentsResumeFirstConversation: enabled }), {
    auth: await testAuthService(), discovery: discovery as never, launch: launch as never, nativeCodexRuntime,
    launchPollDelay: async () => { markHandoff(); await gate; }
  });
  try {
    const request = {
      method: 'POST' as const,
      url: '/api/worktrees/cora/launch',
      headers: await authenticatedHeaders(app),
      payload: { kind }
    };
    const pending = app.inject(request);
    let duplicate;
    // prove the lock remains held during discovery, after the underlying launch already returned
    if (concurrent) {
      expect(await Promise.race([pending, handoff])).toBeUndefined();
      duplicate = await app.inject(request);
      visible = true;
    }
    releaseHandoff();
    const response = await pending;
    expect(discovery.dashboard).toHaveBeenCalledWith(true, true);
    return { response, launch, preflightResume, duplicate };
  } finally {
    releaseHandoff();
    latest.mockRestore();
    await app.close();
  }
}

describe('manual worktree launch conversation setting', () => {
  // the first agent uses continuation unless the installation opted out
  it.each([
    { enabled: true, agent: 'none', operation: 'resume' },
    { enabled: false, agent: 'none', operation: 'launch' },
    { enabled: true, agent: 'sibling', operation: 'launch' },
    { enabled: true, agent: 'review', operation: 'launch' },
    { enabled: true, agent: 'last-known', operation: 'launch' },
    { enabled: true, agent: 'outage', operation: 'launch' },
    { enabled: true, agent: 'unmarked', operation: 'launch' },
    { enabled: true, agent: 'alias', operation: 'launch' },
    { enabled: true, agent: 'other-worktree', operation: 'resume' }
  ] as const)('selects $operation with setting $enabled and $agent', async ({ enabled, agent, operation }) => {
    const { response, launch } = await launchWorktree({ enabled, agent });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({ agentId: 'new-agent' });
    expect(launch[operation]).toHaveBeenCalledTimes(1);
    expect(launch[operation === 'resume' ? 'launch' : 'resume']).not.toHaveBeenCalled();
    expect(launch.resumeConversation).not.toHaveBeenCalled();
  });

  // overlapping launch requests cannot both resume the same conversation
  it('rejects a duplicate during the first agent handoff', async () => {
    const { response, launch, duplicate } = await launchWorktree({ concurrent: true });
    expect(response.statusCode).toBe(201);
    expect(duplicate?.statusCode).toBe(409);
    expect(duplicate?.json()).toEqual({ error: 'A worktree agent launch is already in progress.' });
    expect(launch.resume).toHaveBeenCalledTimes(1);
    expect(launch.launch).not.toHaveBeenCalled();
  });

  // Claude's terminal continue needs a known history entry
  it.each([undefined, conversation])('selects the exact terminal history if available (%s)', async history => {
    const { response, launch } = await launchWorktree({ kind: 'claude', history });
    expect(response.statusCode).toBe(201);
    expect(launch.resume).not.toHaveBeenCalled();
    // an empty history never invokes Claude's terminal continue flag
    if (history === undefined) {
      expect(launch.launch).toHaveBeenCalledTimes(1);
      expect(launch.resumeConversation).not.toHaveBeenCalled();
    } else {
      expect(launch.resumeConversation).toHaveBeenCalledWith(worktree.id, history, 'claude', expect.objectContaining({ kind: 'claude' }));
      expect(launch.launch).not.toHaveBeenCalled();
    }
  });

  // plain Codex history must never reach the stock OMX resume launch
  it.each([
    { history: undefined, refused: undefined, operation: 'launch' },
    { history: conversation, refused: undefined, operation: 'resumeConversation' },
    { history: conversation, refused: 'omx_stock_resume_unowned', operation: 'launch' },
    { history: conversation, refused: 'omx_workflow_launch_unproved', operation: undefined }
  ] as const)('uses $operation with stock OMX history $history and refusal $refused', async ({ history, refused, operation }) => {
    const { response, launch, preflightResume } = await launchWorktree({ kind: 'omx', stockOmx: true, history, refused });
    expect(response.statusCode).toBe(operation === undefined ? 409 : 201);
    // skip preflight entirely when there is no conversation to resume
    if (history === undefined) expect(preflightResume).not.toHaveBeenCalled();
    else expect(preflightResume).toHaveBeenCalledExactlyOnceWith(history);
    expect(launch.resume).not.toHaveBeenCalled();
    expect(launch.launch).toHaveBeenCalledTimes(operation === 'launch' ? 1 : 0);
    expect(launch.resumeConversation).toHaveBeenCalledTimes(operation === 'resumeConversation' ? 1 : 0);
  });
});
