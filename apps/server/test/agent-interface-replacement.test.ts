import { describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { adhocScratchPlace, worktreePlace } from '../src/places/places.js';
import type { LaunchService } from '../src/launch/service.js';
import { restartTerminalAgentId } from '../src/launch/terminal-policy.js';
import { PromptHistoryService } from '../src/prompt-history/service.js';
import { promptScope, QueuedPromptService, type RestartTmuxReceipt } from '../src/prompts/queue.js';
import * as privateFiles from '../src/settings/files.js';
import { StructuredAgents } from '../src/transports/structured-agents.js';
import type { StructuredEvent } from '../src/transports/structured.js';
import { stated } from './helpers/agent.js';
import { authenticatedHeaders, testAuthService } from './helpers/auth.js';
import { testConfig, testWorktree } from './helpers/config.js';
import { nativeReadinessFixture } from './helpers/native-compatibility.js';

const conversationId = '0198c333-3333-7333-8333-333333333333';
type ResumeConfigured = Parameters<LaunchService['resumeConversation']>;
type ResumeScratch = Parameters<LaunchService['resumeScratch']>;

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
    // model the actual new destination reservation before native startup
    const resume = vi.fn(async (...[, , , , , bind]: ResumeConfigured) => { replaced = bind === undefined || await bind('replacement'); return replaced; });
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

// distinguish a proved pre-stop refusal from an uncertain process stop
it.each(['pre-stop', 'changed-source', 'unknown-stop'] as const)('handles $mode while the configured restart is closing its exact source', async mode => {
  const root = await mkdtemp(join(tmpdir(), 'rac-restart-pre-stop-'));
  const file = join(root, 'agents.json');
  const queue = new QueuedPromptService(join(root, 'queue.json'));
  const history = new PromptHistoryService(join(root, 'history.json'));
  const worktree = testWorktree({ path: root });
  const place = worktreePlace(worktree);
  // reject an ambiguous native stop after the pre-stop save was confirmed
  const stop = vi.fn(async () => { if (mode === 'unknown-stop') throw new Error('fixture cannot prove native stop'); });
  const agents = new StructuredAgents({
    // report only this synthetic source holder
    start: async (launch, report) => {
      queueMicrotask(() => report({ type: 'report', report: { loaded: true, nonce: launch.nonce, sandbox: { engaged: false, reason: 'not sandboxed' } } }));
      return { holder: { agentId: launch.id, pane: '%1', socket: join(root, 'holder.sock') }, connection: { close: () => {} } as never };
    }, attach: async () => undefined, stop, stderr: async () => ''
  }, { file });
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  const sibling = stated({ id: 'sibling', home: root, title: 'Ready', worktreeId: worktree.id });
  const start = vi.fn(async () => false);
  const adapter = { program: '/bin/false', args: [], env: {}, launchable: true };
  try {
    const id = (await agents.launch(place, 'codex'))!;
    const source = (await agents.agent(id))!;
    expect(source.structured?.lifecycle).toBe('live');
    const scope = promptScope(id);
    const original = await history.record(scope, 'Keep the exact source history');
    let changed = false;
    // expose the same or changed source independently of the captured preflight snapshot
    const sourceView = () => ({ ...source, worktreeId: worktree.id, ...(changed ? { recoveryProcessKey: 'changed-source' } : {}) });
    app = await buildApp(testConfig({ launchHome: root, adapters: { codex: adapter, claude: { ...adapter, transport: 'tmux' } } }), {
      auth: await testAuthService(), analytics: false, structuredAgents: agents, queuedPrompts: queue, promptHistory: history,
      discovery: {
        worktreesNow: () => [worktree],
        dashboard: async () => ({ places: [place], projects: [], agents: [sourceView(), sibling] })
      } as never,
      launch: { launch: start, launchResolutions: async () => new Map() } as never,
      nativeCodexRuntime: nativeReadinessFixture(), launchPollDelay: async () => {},
      worktreeCommands: { actions: () => [], state: async () => ({}) } as never
    });
    const headers = await authenticatedHeaders(app);
    const persist = privateFiles.writePrivate;
    let refused = false;
    const write = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, value) => {
      // fail the holder save before the native stop is invoked
      if (path === file && mode !== 'unknown-stop') {
        refused = true;
        changed = mode === 'changed-source';
        throw new Error('fixture pre-stop holder save failed');
      }
      return await persist(path, value);
    });
    try {
      const response = await app.inject({ method: 'POST', url: `/api/agents/${id}/restart`, headers, payload: { kind: 'claude' } });
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json()).toEqual({ error: expect.stringContaining(mode === 'pre-stop' ? 'original agent is still open' : 'held for recovery') });
      expect(refused).toBe(mode !== 'unknown-stop');
      expect(stop).toHaveBeenCalledTimes(mode === 'unknown-stop' ? 1 : 0);
      expect(start).not.toHaveBeenCalled();
      expect(await queue.pendingHandover(scope)).toEqual(mode === 'pre-stop' ? undefined : expect.objectContaining({ from: scope }));
      expect(await queue.pendingHandover(promptScope(sibling.id))).toBeUndefined();
      expect(await history.list(scope)).toEqual([original]);
      expect(await history.list(promptScope(sibling.id))).toEqual([]);
    } finally { write.mockRestore(); }
  } finally {
    await app?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

// retain accepted work when a replacement starts before its dispatch transfer commits
it.each([
  { location: 'worktree', failure: 'reserve', renamed: false, status: 409 },
  { location: 'scratch', failure: 'reserve', renamed: false, status: 409 },
  { location: 'worktree', failure: 'bind', renamed: false, status: 409 },
  { location: 'worktree', failure: 'dispatch', renamed: false, status: 409 },
  { location: 'scratch', failure: 'dispatch', renamed: true, status: 503 },
  { location: 'scratch', failure: 'finish', renamed: true, status: 503 },
  { location: 'worktree', failure: 'complete', renamed: true, status: 409 },
  { location: 'scratch', failure: 'complete', renamed: true, status: 503 }
] as const)('preserves accepted work across $location restart $failure failure', async ({ location, failure, renamed, status }) => {
  const root = await mkdtemp(join(tmpdir(), 'rac-restart-handover-'));
  const worktree = testWorktree({ path: root });
  const configured = location === 'worktree';
  const place = configured ? worktreePlace(worktree) : adhocScratchPlace(root);
  const source = stated({ id: 'socket:%1', transport: 'tmux' as const, panel: 'terminal' as const, home: root,
    title: 'Ready', placeId: place.id, ...(configured ? { worktreeId: worktree.id } : {}), conversationId,
    pane: { paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket' }, recoveryProcessKey: 'original' });
  const receipt: RestartTmuxReceipt = { socket: 'socket', paneId: '%2', generation: 'r'.repeat(24), server: { pid: 23, startTime: '119' }, pane: { pid: 24, startTime: '120' } };
  const replacementId = restartTerminalAgentId(receipt.socket, receipt.paneId, receipt.generation, receipt.pane);
  const replacement = stated({ ...source, id: replacementId, pane: { ...source.pane, paneId: receipt.paneId }, recoveryProcessKey: 'replacement' });
  const sibling = stated({ ...source, id: 'socket:%3', pane: { ...source.pane, paneId: '%3' }, recoveryProcessKey: 'another-launch' });
  const from = promptScope(source.id);
  const to = promptScope(replacement.id);
  const queueFile = join(root, 'queue.json');
  const historyFile = join(root, 'history.json');
  const dispatchFile = join(root, 'dispatches.json');
  const queue = new QueuedPromptService(queueFile);
  const history = new PromptHistoryService(historyFile);
  const socket = { fingerprint: 'socket', path: join(root, 'tmux'), device: 1, inode: 2 };
  const pane = { socket, sessionId: '$1', paneId: source.pane.paneId, reportedSession: conversationId };
  const checking = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  let sourceClosed = false;
  let replacementStarted = false;
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  let restartRequest: Promise<unknown> | undefined;
  // hold the first exact lookup after the route has checked the source queue
  const lookup = vi.fn(async () => { checking.resolve(); await proceed.promise; return conversationId; });
  const discovery = {
    worktreesNow: () => configured ? [worktree] : [],
    place: async () => place,
    dashboard: async () => ({ generation: replacementStarted ? 2 : 1, places: [place], projects: [],
      agents: replacementStarted ? [sibling, replacement] : sourceClosed ? [sibling] : [source] }),
    // expose only the original or its exact replacement pane
    target: async (id: string) => id === source.id && !sourceClosed ? { agent: source, socket }
      : id === replacement.id && replacementStarted ? { agent: replacement, socket } : undefined,
    restartConversationId: lookup,
    restartPane: () => pane
  };
  // simulate only the effectful close and launch boundaries
  const closePaneForRestart = vi.fn(async () => { sourceClosed = true; return true; });
  const launchReplacement = vi.fn(async () => { expect(sourceClosed).toBe(true); replacementStarted = true; });
  const launch = {
    isLaunchableKind: () => true,
    canResumeConversation: () => true,
    launchResolutions: async () => new Map(),
    // expose only the exact birth that the synthetic launch admitted
    restartPaneCurrent: async (expected: RestartTmuxReceipt) => replacementStarted && expected.socket === receipt.socket && expected.generation === receipt.generation && expected.pane.startTime === receipt.pane.startTime,
    // reserve the replacement before reporting native launch success
    resumeConversation: async (...[, , , , , bind]: ResumeConfigured) => {
      // a refused binding never authorizes startup
      if (await bind?.(replacement.id, receipt) !== true) return false;
      await launchReplacement();
      return true;
    },
    resumeScratch: async (...[, , , close, , bind]: ResumeScratch) => {
      // refuse to simulate startup if the actual route cannot close its source
      if (!await close()) return { sourceClosed: false };
      // partial closure does not prove a replacement exists
      if (await bind?.(replacement.id, receipt) !== true) return { sourceClosed: true };
      await launchReplacement();
      return { agentId: replacement.id };
    }
  };
  const config = testConfig({ launchHome: root, adapters: { codex: { program: '/bin/false', args: [], env: { CODEX_HOME: root }, transport: 'tmux', launchable: true } } });
  // reopen the real app and stores on the same private fixture files
  const openApp = async (queuedPrompts = new QueuedPromptService(queueFile)) => await buildApp(config, {
    auth: await testAuthService(), analytics: false, discovery: discovery as never, launch: launch as never,
    tmux: { closePaneForRestart } as never, nativeCodexRuntime: nativeReadinessFixture(), launchPollDelay: async () => {},
    worktreeCommands: { actions: () => [], state: async () => ({}) } as never,
    structuredAgents: new StructuredAgents({ start: async () => undefined, attach: async () => undefined, stop: async () => {}, stderr: async () => '' }, { file: join(root, 'agents.json') }),
    queuedPrompts, promptHistory: new PromptHistoryService(historyFile)
  });
  const persist = privateFiles.writePrivate;
  vi.stubEnv('RAC_DISPATCHES_FILE', dispatchFile);
  vi.stubEnv('RAC_PROMPT_OPERATIONS_FILE', join(root, 'operations.json'));
  try {
    const sessions = join(root, 'sessions', '2026', '12', '25');
    await mkdir(sessions, { recursive: true });
    await writeFile(join(sessions, `rollout-${conversationId}.jsonl`), JSON.stringify({ type: 'session_meta',
      payload: { id: conversationId, cwd: root, originator: 'codex-tui' } }) + '\n');
    const dispatch = { promptId: 'retained-dispatch', from: 'sender', to: source.id, delivered: true, deliveredTo: source.id };
    const entry = await history.record(from, 'Earlier delegated prompt', { from: dispatch.from }, undefined, dispatch.promptId);
    expect(entry).toBeDefined();
    await persist(dispatchFile, JSON.stringify([{ ...dispatch, entryId: entry!.id }]));
    app = await openApp();
    const headers = await authenticatedHeaders(app);
    const url = `/api/agents/${encodeURIComponent(source.id)}`;
    const restarting = app.inject({ method: 'POST', url: `${url}/restart`, headers });
    restartRequest = restarting;
    await Promise.race([checking.promise, restarting.then(response => { throw new Error(`restart ended before history lookup: ${response.body}`); })]);
    const accepted = await app.inject({ method: 'POST', url: `${url}/prompt`, headers, payload: { prompt: 'Keep this work through restart' } });
    expect(accepted.statusCode, accepted.body).toBe(204);
    const prompt = await queue.next(from);
    expect(prompt).toMatchObject({ id: accepted.headers['x-rac-prompt-id'], text: 'Keep this work through restart' });

    const write = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, value) => {
      // fail the selected durable commit before unrelated stores change
      if (path === `${queueFile}.handover.json` && (failure === 'reserve' && value.includes('restartToken') && !value.includes('"to"')
        || failure === 'bind' && value.includes(`"to":"${to}"`))) throw new Error(`fixture restart ${failure} publication failed`);
      const completing = (failure === 'finish' || failure === 'complete') && path === `${queueFile}.handover.json`
        && JSON.parse(value).some((row: { finishing?: boolean; completed?: boolean }) => failure === 'finish' ? row.finishing === true && row.completed !== true : row.completed === true);
      const transferringDispatch = failure === 'dispatch' && path === dispatchFile && value.includes(`"to":"${replacement.id}"`);
      // fault only the selected completion boundary
      if (!completing && !transferringDispatch) return await persist(path, value);
      // model bytes visible after rename whose directory sync never completed
      if (renamed) {
        const pending = `${path}.fixture-next`;
        await writeFile(pending, value, { mode: 0o600 });
        await rename(pending, path);
      }
      throw new Error(`fixture ${failure} handover publication failed`);
    });
    try {
      proceed.resolve();
      const response = await restarting;
      expect(response.statusCode, response.body).toBe(status);
      // an incomplete reservation or binding cannot identify a running replacement
      if (failure === 'reserve' || failure === 'bind') {
        expect(response.json()).toEqual({ error: expect.stringContaining(failure === 'reserve' ? 'original agent is still open' : 'held for recovery') });
        expect(closePaneForRestart).toHaveBeenCalledTimes(failure === 'reserve' ? 0 : 1);
        expect(launchReplacement).not.toHaveBeenCalled();
        await expect(new QueuedPromptService(queueFile).next(from)).resolves.toEqual(prompt);
        await expect(history.list(from)).resolves.toEqual([entry]);
        const pending = await new QueuedPromptService(queueFile).pendingHandover(from);
        expect(pending?.to).toBeUndefined();
        expect(pending?.promptIds).toEqual(failure === 'reserve' ? undefined : [prompt!.id]);
        const observed = await app.inject({ method: 'GET', url: '/api/dashboard', headers });
        expect(observed.statusCode).toBe(200);
        expect(observed.json().agents.map((agent: { id: string }) => agent.id)).toEqual([failure === 'reserve' ? source.id : sibling.id]);
        await expect(new QueuedPromptService(queueFile).next(promptScope(sibling.id))).resolves.toBeUndefined();
        return;
      }
      expect(response.json()).toMatchObject({ agentId: replacement.id, error: expect.stringContaining('queued work'), handoverPending: true });
      // settle the route's dashboard publication while the transfer still fails
      const incomplete = await app.inject({ method: 'GET', url: '/api/dashboard', headers });
      expect(incomplete.statusCode).toBe(200);
      expect(incomplete.json().agents).toContainEqual(expect.objectContaining({ id: replacement.id, handoverPending: true }));
      const retainedQueue = new QueuedPromptService(queueFile);
      await expect(retainedQueue.pendingHandover(to)).resolves.toMatchObject({ from, to, promptIds: [prompt!.id], dispatchIds: [dispatch.promptId] });
      await expect(retainedQueue.next(to)).resolves.toEqual(prompt);
      await expect(history.list(failure === 'dispatch' ? from : to)).resolves.toEqual([entry]);
      expect(JSON.parse(await readFile(dispatchFile, 'utf8'))[0]?.to).toBe(renamed ? replacement.id : source.id);
    } finally { write.mockRestore(); }

    // let a fresh controller reconcile the journal during its normal dashboard observation
    await app.close();
    const recoveredQueue = new QueuedPromptService(queueFile);
    app = await openApp(recoveredQueue);
    const dashboard = await app.inject({ method: 'GET', url: '/api/dashboard', headers: await authenticatedHeaders(app) });
    expect(dashboard.statusCode, dashboard.body).toBe(200);
    expect(dashboard.json().agents).toEqual([expect.objectContaining({ id: sibling.id, handoverPending: false }),
      expect.objectContaining({ id: replacement.id, handoverPending: false })]);
    await expect(recoveredQueue.pendingHandover(to)).resolves.toBeUndefined();
    // completed ownership stays released in another controller
    await expect(new QueuedPromptService(queueFile).pendingHandover(to)).resolves.toBeUndefined();
    await expect(recoveredQueue.list(from)).resolves.toEqual([]);
    await expect(recoveredQueue.list(to)).resolves.toEqual([expect.objectContaining({ id: prompt!.id, text: prompt!.text })]);
    await expect(recoveredQueue.next(to)).resolves.toEqual(prompt);
    await expect(history.list(to)).resolves.toEqual([entry]);
    expect(JSON.parse(await readFile(dispatchFile, 'utf8'))).toEqual([{ ...dispatch, to: replacement.id,
      entryId: entry!.id, moved: true, requireOutcome: true }]);
    expect(closePaneForRestart).toHaveBeenCalledExactlyOnceWith(pane);
    expect(launchReplacement).toHaveBeenCalledOnce();
  } finally {
    // release and join the paused request before closing the app or its files
    proceed.resolve();
    await restartRequest?.catch(() => undefined);
    await app?.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
