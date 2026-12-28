import { describe, expect, it, vi } from 'vitest';
import { bindStockOmxOwnerActivation, createStockOmxFork, stockOmxTrustedInventory, verifyStockOmxActivation, type StockOmxActivationHook, type StockOmxActivationReceipt, type StockOmxForkCreatorRetirement } from '../src/transports/stock-omx-activation.js';
import type { CodexRpcNotification } from '../src/transports/codex.js';
import type { StockOmxFileEvidence, StockOmxOwnerHostBaseline, StockOmxOwnerHostObservation, StockOmxSessionState } from '../src/transports/stock-omx-owner.js';

const path = '/private/hooks.json';
const hooks: StockOmxActivationHook[] = [
  { eventName: 'sessionStart', role: 'initializer', source: 'user', sourcePath: path, displayOrder: 4 },
  { eventName: 'sessionStart', role: 'stopper', source: 'user', sourcePath: path, displayOrder: 5 },
  { eventName: 'preCompact', role: 'preCompact', source: 'user', sourcePath: path, displayOrder: 2 },
  { eventName: 'postCompact', role: 'postCompact', source: 'user', sourcePath: path, displayOrder: 3 },
];

// use the observed stock notification envelope shape
function event(method: string, params: object): CodexRpcNotification {
  return { kind: 'notification', method, params: { threadId: 'thread-a', turnId: 'turn-a', ...params } };
}

// bind runs to the corresponding reviewed hook declaration
function run(index: number, status: 'running' | 'completed' | 'stopped'): CodexRpcNotification {
  const hook = hooks[index]!;
  return event(status === 'running' ? 'hook/started' : 'hook/completed', { run: {
    ...hook, id: `run-${index}`, status, handlerType: 'command', executionMode: 'sync', scope: 'thread',
    entries: status === 'stopped' ? [{ kind: 'stop', text: 'RAC visible no-model initialization complete' }] : [],
  } });
}

// generate the exact stopped SessionStart sequence observed in the disposable probe
function stopped(): CodexRpcNotification[] {
  return [event('turn/started', { turn: { id: 'turn-a', status: 'inProgress', items: [] } }),
    run(0, 'running'), run(1, 'running'), run(0, 'completed'), run(1, 'stopped'),
    event('turn/completed', { turn: { id: 'turn-a', status: 'completed', items: [], error: null } })];
}

// insert ordinary native restored-history compaction before SessionStart
function compacted(): CodexRpcNotification[] {
  const events = stopped();
  const item = { id: 'compact-a', type: 'contextCompaction' };
  events.splice(1, 0, run(2, 'running'), run(2, 'completed'), event('item/started', { item }), event('item/completed', { item }), run(3, 'running'), run(3, 'completed'));
  return events;
}

describe('stock OMX activation receipts', () => {
  it('requires the genuine completed initializer and stopped hook on the same empty turn', () => {
    expect(verifyStockOmxActivation('thread-a', 'turn-a', false, hooks, stopped())).toMatchObject({ terminalTurn: 'completed-empty', compactionItemIds: [], ordinaryPromptAdmissions: 0, operatorCallbacks: 0 });
    expect(verifyStockOmxActivation('thread-a', 'turn-a', false, hooks, stopped().filter((_, index) => index !== 3))).toBeUndefined();
    expect(verifyStockOmxActivation('thread-a', 'turn-b', false, hooks, stopped())).toBeUndefined();
  });

  it('allows only native compaction before SessionStart on restored history', () => {
    expect(verifyStockOmxActivation('thread-a', 'turn-a', true, hooks, compacted())).toMatchObject({ terminalTurn: 'completed-native-compaction-only', compactionItemIds: ['compact-a'] });
    expect(verifyStockOmxActivation('thread-a', 'turn-a', false, hooks, compacted())).toBeUndefined();
    const changed = compacted();
    changed.splice(5, 1);
    expect(verifyStockOmxActivation('thread-a', 'turn-a', true, hooks, changed)).toBeUndefined();
  });

  it('binds pre and post hooks to each individual completed compaction', () => {
    const reordered = compacted();
    // a post hook cannot attest to a compaction that has not finished
    const postStart = reordered.splice(5, 1)[0]!;
    reordered.splice(4, 0, postStart);
    expect(verifyStockOmxActivation('thread-a', 'turn-a', true, hooks, reordered)).toBeUndefined();
    const twice = compacted();
    const second = { id: 'compact-b', type: 'contextCompaction' };
    twice.splice(7, 0, run(2, 'running'), run(2, 'completed'), event('item/started', { item: second }), event('item/completed', { item: second }), run(3, 'running'), run(3, 'completed'));
    expect(verifyStockOmxActivation('thread-a', 'turn-a', true, hooks, twice)?.compactionItemIds).toEqual(['compact-a', 'compact-b']);
    // duplicate hooks for the first compaction cannot satisfy a second one
    twice.splice(7, 2);
    expect(verifyStockOmxActivation('thread-a', 'turn-a', true, hooks, twice)).toBeUndefined();
  });

  it('refuses ordinary input/output, unknown and late compaction events', () => {
    for (const item of [{ id: 'ordinary', type: 'userMessage' }, { id: 'assistant', type: 'agentMessage' }, { id: 'tool', type: 'commandExecution' }, { id: 'late', type: 'contextCompaction' }]) {
      const events = stopped();
      events.splice(4, 0, event('item/started', { item }));
      expect(verifyStockOmxActivation('thread-a', 'turn-a', true, hooks, events)).toBeUndefined();
    }
    expect(verifyStockOmxActivation('thread-a', 'turn-a', true, hooks, [...stopped(), event('warning', { message: 'unexpected' })])).toBeUndefined();
    expect(verifyStockOmxActivation('thread-a', 'turn-a', false, hooks, [event('thread/status/changed', { status: { type: 'active', activeFlags: ['waitingOnUserInput'] } }), ...stopped()])).toBeUndefined();
    // diagnostics retain only the first fixed verifier dimension
    let stage: string | undefined;
    expect(verifyStockOmxActivation('thread-a', 'turn-a', true, hooks, [...stopped(), event('warning', { message: 'unexpected' })], current => { stage = current; })).toBeUndefined();
    expect(stage).toBe('after_complete');
    expect(verifyStockOmxActivation('thread-a', 'turn-a', false, hooks, [{ kind: 'notification', method: 'account/updated', params: { account: null } }, ...stopped()], current => { stage = current; })).toBeUndefined();
    expect(stage).toBe('notice_scope_global_account_updated');
  });

  it('rejects unreviewed sources or malformed, duplicate and mismatched stops', () => {
    const events = stopped();
    const mismatched = run(1, 'stopped');
    mismatched.params = { threadId: 'thread-a', turnId: 'turn-a', run: { id: 'foreign' } };
    events[4] = mismatched;
    expect(verifyStockOmxActivation('thread-a', 'turn-a', false, hooks, events)).toBeUndefined();
    expect(verifyStockOmxActivation('thread-a', 'turn-a', false, [...hooks, hooks[0]!], stopped())).toBeUndefined();
    expect(verifyStockOmxActivation('thread-a', 'turn-a', false, hooks, [stopped()[0]!, run(0, 'running'), ...stopped().slice(1)])).toBeUndefined();
  });
});

describe('stock OMX fork creator retirement', () => {
  const sourceThreadId = '019b0053-f4c5-7e19-8000-000000000001';
  const childThreadId = '019b0053-f4c5-7e19-8000-000000000002';
  const boundary = { sourceThreadId, lastTurnId: 'turn-a' };
  // the child is an independently persisted root, not a native subagent
  const child = { id: childThreadId, sessionId: childThreadId, forkedFromId: sourceThreadId, parentThreadId: null, ephemeral: false, cwd: '/repo', turns: [{ id: 'turn-a', status: 'completed' }] };
  const birth = { startTime: '10', bootId: '00000000-0000-0000-0000-000000000000', uid: 1000 };
  const identity = { stateRoot: '/private/.omx/state', ownerId: 'creator', wrapper: { ...birth, pid: 12 }, child: { ...birth, pid: 13 } };
  const retired: StockOmxForkCreatorRetirement = { ...identity, schema: 'rac-stock-omx-fork-creator-retirement/v1', shutdown: 'stdin-eof', returnCode: 0, sessionEndObserved: true, wrapperExited: true, childExited: true, remainingDescendants: 0 };

  it('returns the exact child only after the creating wrapper closes', async () => {
    const request = vi.fn(async (method: string) => method === 'thread/list' ? { data: [], nextCursor: null } : { thread: child });
    const arm = vi.fn(async () => true);
    const persist = vi.fn(async () => true);
    let resolveClose!: (closed: StockOmxForkCreatorRetirement) => void;
    const close = vi.fn(async () => await new Promise<StockOmxForkCreatorRetirement>(resolve => { resolveClose = resolve; }));
    const result = createStockOmxFork(boundary, '/repo', { identity, request, stage: async () => true, arm, persist, close });
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(request).toHaveBeenCalledWith('thread/fork', { threadId: sourceThreadId, lastTurnId: 'turn-a' });
    expect(arm).toHaveBeenCalledWith([]);
    expect(persist).toHaveBeenCalledWith({ ...boundary, childThreadId });
    resolveClose(retired);
    await expect(result).resolves.toEqual({ ...boundary, childThreadId });
  });

  it('refuses foreign lineage and unknown creator retirement', async () => {
    const close = vi.fn(async () => retired);
    const callbacks = { stage: async () => true, arm: async () => true, persist: async () => true };
    const request = async (method: string): Promise<unknown> => method === 'thread/list' ? { data: [], nextCursor: null } : { thread: { ...child, forkedFromId: childThreadId } };
    await expect(createStockOmxFork(boundary, '/repo', { identity, request, ...callbacks, close })).resolves.toBeUndefined();
    expect(close).toHaveBeenCalledOnce();
    const validRequest = async (method: string): Promise<unknown> => method === 'thread/list' ? { data: [], nextCursor: null } : { thread: child };
    await expect(createStockOmxFork(boundary, '/repo', { identity, request: validRequest, ...callbacks, close: async () => undefined })).rejects.toThrow('retirement is unproved');
    await expect(createStockOmxFork(boundary, '/repo', { identity, request: validRequest, ...callbacks, close: async () => ({ ...retired, child: { ...retired.child, pid: 99 } }) })).rejects.toThrow('retirement is unproved');
  });

  it('never adopts a catalog-only child after an interrupted effect boundary', async () => {
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === 'thread/list') return { data: (params as { archived?: boolean }).archived === false ? [{ id: childThreadId, forkedFromId: sourceThreadId }] : [], nextCursor: null };
      if (method === 'thread/read' && (params as { threadId?: string }).threadId === childThreadId) return { thread: child };
      throw new Error('fork replayed');
    });
    const persist = vi.fn(async () => true);
    await expect(createStockOmxFork(boundary, '/repo', {
      identity, request, stage: async () => true, arm: async () => false, persist, close: async () => retired,
    })).resolves.toBeUndefined();
    expect(request).not.toHaveBeenCalledWith('thread/fork', expect.anything());
    expect(persist).not.toHaveBeenCalled();
  });
});

describe('stock OMX exact startup inventory', () => {
  const commands = { initializer: 'reviewed stock initializer', stopper: 'reviewed RAC stopper' };
  // include the full native hash and execution declaration in every reviewed row
  const inventory = () => ({ data: [{ cwd: '/repo', errors: [], warnings: [], hooks: [
    { key: 'stock', currentHash: `sha256:${'a'.repeat(64)}`, eventName: 'sessionStart', enabled: true, trustStatus: 'trusted', handlerType: 'command', async: false, source: 'plugin', sourcePath: path, displayOrder: 4, command: commands.initializer },
    { key: 'stopper', currentHash: `sha256:${'b'.repeat(64)}`, eventName: 'sessionStart', enabled: true, trustStatus: 'trusted', handlerType: 'command', async: false, source: 'user', sourcePath: path, displayOrder: 5, command: commands.stopper, matcher: 'startup|resume|clear', timeoutSec: 10 },
    { key: 'prompt', currentHash: `sha256:${'c'.repeat(64)}`, eventName: 'userPromptSubmit', enabled: true, trustStatus: 'trusted' },
  ] }] });

  // prepare a valid frozen owner and capture its persistence
  async function ownerActivation() {
    const cwd = '/repo';
    const stateRoot = '/private/state';
    const ownerId = 'owner-a';
    const threadId = '019b0053-f4c5-7e19-8000-000000000001';
    const startedAt = '2026-12-08T20:00:00.000Z';
    const reconciledAt = '2026-12-08T20:00:01.000Z';
    const uid = 1000;
    const directory = { device: '1', inode: '20', uid, mode: 0o40700, kind: 'directory' as const };
    const executable = { ...directory, inode: '21', mode: 0o100700, kind: 'file' as const };
    const wrapper = { pid: 12, startTime: '10', bootId: '00000000-0000-0000-0000-000000000000', uid,
      parentPid: 1, processGroup: 12, session: 12, executable, cwd: directory };
    const child = { ...wrapper, pid: 13, startTime: '11', parentPid: wrapper.pid };
    const provisional: StockOmxSessionState = { session_id: ownerId, launch_lineage_token: 'lineage', cwd, state_root: stateRoot,
      started_at: startedAt, pid: wrapper.pid, platform: 'linux', identity_schema_version: 2,
      process_identity: { platform: 'linux', birth: wrapper.startTime } };
    const reconciled = { ...provisional, native_session_id: threadId, pid: child.pid,
      process_identity: { platform: 'linux' as const, birth: child.startTime } };
    const sidecarRoot = `${stateRoot}/sessions/${threadId}`;
    // bind immutable bytes to one owned file
    const file = (path: string, inode: string, value: StockOmxSessionState): StockOmxFileEvidence<StockOmxSessionState> => {
      const identity = { ...executable, inode, mode: 0o100600 };
      return { path, canonicalPath: path, frozen: identity, opened: identity, final: identity, parent: directory, value };
    };
    const before = file(`${stateRoot}/session.json`, '22', provisional);
    const start = { event: 'session_start', session_id: ownerId, pid: wrapper.pid, timestamp: startedAt };
    const baseline: StockOmxOwnerHostBaseline = { workspace: cwd, stateRoot, uid, root: directory,
      workspaceIdentity: directory, before, wrapper, child, history: [start] };
    const observed: StockOmxOwnerHostObservation = { before, wrapper, child,
      after: file(`${stateRoot}/session.json`, '23', reconciled),
      sidecar: file(`${sidecarRoot}/session-owner.json`, '24', { ...reconciled, session_id: threadId,
        launch_lineage_token: null, state_root: sidecarRoot, started_at: reconciledAt }),
      history: [start, { event: 'session_start_reconciled', session_id: ownerId, native_session_id: threadId,
        pid: child.pid, timestamp: reconciledAt }] };
    const activation: StockOmxActivationReceipt = { ...verifyStockOmxActivation('thread-a', 'turn-a', true, hooks, stopped())!, threadId };
    const observation = vi.fn(async () => observed);
    const persist = vi.fn(async () => true);
    const request = async () => inventory();
    const binding = bindStockOmxOwnerActivation({ cwd, stateRoot, commands, reviewed: stockOmxTrustedInventory(await request(), cwd, commands)!,
      baseline: async () => baseline, observation, persist, reattach: async () => false });
    await binding.prepare(threadId, true, request);
    // prove the same attempt once with the selected unload
    const prove = (unload: () => Promise<void>) => binding.prove(activation, request, unload);
    return { threadId, reconciledAt, observation, observed, persist, prove };
  }

  it('persists the exact owner only after unload and another valid observation', async () => {
    const f = await ownerActivation();
    const entered = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    // hold the native unload in flight
    const pending = f.prove(async () => {
      entered.resolve();
      await finished.promise;
    });
    await Promise.race([entered.promise, pending]);
    expect(f.observation).toHaveBeenCalledOnce();
    expect(f.persist).not.toHaveBeenCalled();
    finished.resolve();
    await expect(pending).resolves.toBe(true);
    expect(f.observation).toHaveBeenCalledTimes(2);
    expect(f.persist).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadId: f.threadId, nativeStartedAt: f.reconciledAt }));
    expect(f.observation.mock.invocationCallOrder[1]).toBeLessThan(f.persist.mock.invocationCallOrder[0]!);
  });

  it('requires a valid owner before requesting native unload', async () => {
    const f = await ownerActivation();
    f.observation.mockResolvedValueOnce({ ...f.observed, history: [] });
    const unload = vi.fn(async () => {});
    await expect(f.prove(unload)).resolves.toBe(false);
    expect(unload).not.toHaveBeenCalled();
    expect(f.persist).not.toHaveBeenCalled();
  });

  it.each(['unproved', 'changed'] as const)('refuses to persist when the owner after unload is %s', async result => {
    const f = await ownerActivation();
    const after = result === 'unproved' ? { ...f.observed, history: [] }
      : { ...f.observed, sidecar: { ...f.observed.sidecar, value: { ...f.observed.sidecar.value, started_at: '2026-12-08T20:00:02.000Z' } } };
    const unload = vi.fn(async () => { f.observation.mockResolvedValueOnce(after); });
    await expect(f.prove(unload)).resolves.toBe(false);
    expect(unload).toHaveBeenCalledOnce();
    expect(f.observation).toHaveBeenCalledTimes(2);
    expect(f.persist).not.toHaveBeenCalled();
  });

  it('does not persist when the native unload fails', async () => {
    const f = await ownerActivation();
    const error = new Error('unload failed');
    // fail before recapturing the owner
    await expect(f.prove(async () => { throw error; })).rejects.toBe(error);
    expect(f.observation).toHaveBeenCalledOnce();
    expect(f.persist).not.toHaveBeenCalled();
  });

  it('binds exact hashes and refuses untrusted or changed startup execution', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const reviewed = stockOmxTrustedInventory(inventory(), '/repo', commands)!;
    expect(reviewed.hooks.map(hook => hook.role)).toEqual(['initializer', 'stopper']);
    const modified = inventory();
    modified.data[0]!.hooks[1]!.currentHash = `sha256:${'d'.repeat(64)}`;
    expect(stockOmxTrustedInventory(modified, '/repo', commands)?.fingerprint).not.toBe(reviewed.fingerprint);
    const baseline = vi.fn(async () => { throw new Error('must not capture an unreviewed owner'); });
    const binding = bindStockOmxOwnerActivation({ cwd: '/repo', stateRoot: '/private/state', commands, reviewed, baseline, observation: async () => { throw new Error('not started'); }, persist: async () => false, reattach: async () => false });
    await expect(binding.prepare('thread-a', false, async () => modified)).rejects.toThrow('inventory changed');
    expect(warning).toHaveBeenCalledWith('[native stock OMX owner field] current_hash');
    expect(warning).toHaveBeenCalledWith('[native stock OMX owner hash] session_start_all');
    expect(warning).toHaveBeenCalledWith('[native stock OMX owner] prepare_inventory_hash_codes_ssaa');
    expect(baseline).not.toHaveBeenCalled();
    modified.data[0]!.hooks[2]!.trustStatus = 'untrusted';
    expect(stockOmxTrustedInventory(modified, '/repo', commands)).toBeUndefined();
    warning.mockRestore();
  });

  it('retains reviewed plugin content authority when runtime listing omits only that component', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const declaration = `sha256:${'a'.repeat(64)}`;
    const content = `sha256:${'e'.repeat(64)}`;
    const listed = inventory();
    Object.assign(listed.data[0]!.hooks[0]!, {
      currentHash: `${declaration}/${content}`, pluginId: 'oh-my-codex@local', isManaged: false,
    });
    const reviewed = stockOmxTrustedInventory(listed, '/repo', commands)!;
    const runtime = structuredClone(listed);
    runtime.data[0]!.hooks[0]!.currentHash = declaration;
    // create one single-use activation for each positive or negative authority case
    const prepare = async (value: typeof runtime, authority = reviewed) => {
      const baseline = vi.fn(async () => ({ workspace: '/repo', stateRoot: '/private/state' }) as never);
      const binding = bindStockOmxOwnerActivation({ cwd: '/repo', stateRoot: '/private/state', commands, reviewed: authority,
        baseline, observation: async () => { throw new Error('not started'); }, persist: async () => false, reattach: async () => false });
      return { result: binding.prepare('thread-a', false, async () => value), baseline };
    };
    const accepted = await prepare(runtime);
    await expect(accepted.result).resolves.toHaveLength(2);
    expect(accepted.baseline).toHaveBeenCalledOnce();

    const changedDeclaration = structuredClone(runtime);
    changedDeclaration.data[0]!.hooks[0]!.currentHash = `sha256:${'f'.repeat(64)}`;
    await expect((await prepare(changedDeclaration)).result).rejects.toThrow('inventory changed');
    const changedComposite = structuredClone(runtime);
    changedComposite.data[0]!.hooks[0]!.currentHash = `${declaration}/sha256:${'f'.repeat(64)}`;
    await expect((await prepare(changedComposite)).result).rejects.toThrow('inventory changed');
    const nonPluginListed = structuredClone(listed);
    nonPluginListed.data[0]!.hooks[0]!.source = 'user';
    delete nonPluginListed.data[0]!.hooks[0]!.pluginId;
    const nonPluginRuntime = structuredClone(nonPluginListed);
    nonPluginRuntime.data[0]!.hooks[0]!.currentHash = declaration;
    await expect((await prepare(nonPluginRuntime, stockOmxTrustedInventory(nonPluginListed, '/repo', commands)!)).result).rejects.toThrow('inventory changed');
    warning.mockRestore();
  });
});
