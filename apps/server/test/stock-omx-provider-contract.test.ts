import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { adhocScratchPlace } from '../src/places/places.js';
import { StructuredAgents, type HolderRef, type StructuredProcesses, type StructuredRecord } from '../src/transports/structured-agents.js';
import { validStockOmxHolderControl, type StockOmxHolderControl } from '../src/transports/stock-omx-provider-contract.js';
import { StockOmxConversationSnapshotChanged, StockOmxConversationStore, StockOmxConversationWriteConflict, type StockOmxConversationRecord } from '../src/transports/stock-omx-conversation-store.js';
import { inspectStockOmxLaunchAttempt, reserveStockOmxLaunchAttempt, revokeStockOmxLaunchAttempt, type StockOmxLaunchAttempt, type StockOmxLaunchAttemptSnapshot } from '../src/transports/stock-omx-launch-attempt.js';
import type { StockOmxOwnerReceipt } from '../src/transports/stock-omx-owner.js';
import { StockOmxProvider, stockOmxOwnerReceiptDigest, type StockOmxOwnerLifecycle, type StockOmxProviderDependencies } from '../src/transports/stock-omx-provider.js';
import { NativeStructuredLaunchError } from '../src/transports/native-launch-error.js';
import { NativeQuestionAdmissionError } from '../src/agent-compatibility/service.js';
import { launchTmuxAgent } from '../src/transports/tmux.js';
import type { LineChannel, StructuredConnection, StructuredEvent } from '../src/transports/structured.js';

const rootId = 'root-019b0053-f4c5-4e19-8000-000000000001';
const reservationId = 'reservation-019b0053-f4c5-4e19-8000-000000000002';
const threadId = '019b0053-f4c5-7e19-8000-000000000003';
const wrapper = { pid: 101, startTime: '10', bootId: '00000000-0000-0000-0000-000000000000', uid: 1000 };
const owner: StockOmxOwnerReceipt = { schema: 'rac-stock-omx-owner-evidence/v1', ownerId: 'omx-owner', threadId, turnId: 'activation', wrapper, child: { ...wrapper, pid: 102 }, lineageToken: 'lineage-token', history: { startIndex: 0, reconciledIndex: 1 } };

test('stock owner digest matches the supervisor sorted compact JSON contract', () => {
  expect(stockOmxOwnerReceiptDigest(owner)).toBe('sha256:779b191221c900c553843e24104c74aa483c66897d580564827fd951073b0dc3');
});

// test only the routing receipt format, never a live OMX authority or host path
function provisional(base: string): StockOmxHolderControl {
  return { schema: 'rac-stock-omx-holder/v1', rootId, rootPath: join(base, 'stock-omx-roots', rootId), reservationId, generation: 1 };
}

// suggestion source observation cannot attach, use a stale receipt, or choose a different child
test('stock provider resolves only the independently verified live reply source child', async () => {
  const stockOmx = { ...provisional('/private'), owner, generation: 2 };
  const holder: HolderRef = { agentId: 'agent-1', socket: '/private/data.sock', pane: '%10', host: true, pid: wrapper.pid, startTime: wrapper.startTime, stockOmx, nativeProof: { kind: 'omx', processLaunchGeneration: 'a'.repeat(64), contextClass: 'b'.repeat(64), processProofId: 'proof_123456789012345678901234', admittedAt: new Date().toISOString() } };
  const record = { ...stockOmx, threadId, phase: 'committed' };
  const snapshot = vi.fn(async () => ({ records: [record] }));
  const verifyLiveProof = vi.fn(async () => true);
  const reattach = vi.fn(async () => true);
  const attach = vi.fn();
  const provider = new StockOmxProvider({ store: { snapshot }, compatibility: { verifyLiveProof }, capture: { reattach }, lifecycle: { attach } } as unknown as StockOmxProviderDependencies);
  await expect(provider.replySourceProcess(holder, threadId, '/workspace')).resolves.toEqual(owner.child);
  expect(verifyLiveProof).toHaveBeenCalledWith(holder.nativeProof);
  expect(reattach).toHaveBeenCalledWith({ receipt: owner, stateRoot: join(stockOmx.rootPath, '.omx', 'state'), workspace: '/workspace', uid: wrapper.uid });
  await expect(provider.replySourceProcess(holder, 'other-thread', '/workspace')).resolves.toBeUndefined();
  await expect(provider.replySourceProcess({ ...holder, stockOmx: { ...stockOmx, owner: { ...owner, child: { ...owner.child, pid: 999 } } } }, threadId, '/workspace')).resolves.toBeUndefined();
  const retired = { ...record, retirement: {} };
  snapshot.mockResolvedValueOnce({ records: [retired] });
  await expect(provider.replySourceProcess(holder, threadId, '/workspace')).resolves.toBeUndefined();
  snapshot.mockResolvedValueOnce({ records: [record] }).mockResolvedValueOnce({ records: [retired] });
  await expect(provider.replySourceProcess(holder, threadId, '/workspace')).resolves.toBeUndefined();
  verifyLiveProof.mockResolvedValueOnce(false);
  await expect(provider.replySourceProcess(holder, threadId, '/workspace')).resolves.toBeUndefined();
  reattach.mockResolvedValueOnce(false);
  await expect(provider.replySourceProcess(holder, threadId, '/workspace')).resolves.toBeUndefined();
  expect(attach).not.toHaveBeenCalled();
});

// late proof completion cannot acquire or initialize a superseded native controller
test.each(['proof', 'capture', 'hello'] as const)('stock provider cancels reattachment during %s', async phase => {
  const stockOmx = { ...provisional('/private'), owner, generation: 2 };
  const holder: HolderRef = { agentId: 'agent-1', socket: '/private/data.sock', pane: '%10', host: true, tmuxSocket: '/private/tmux', pid: wrapper.pid, startTime: wrapper.startTime, stockOmx, nativeProof: { kind: 'omx', processLaunchGeneration: 'a'.repeat(64), contextClass: 'b'.repeat(64), processProofId: 'proof_123456789012345678901234', admittedAt: new Date().toISOString() } };
  const controller = new AbortController();
  let release!: () => void;
  // retain one asynchronous verification beyond the caller lifetime
  const gate = new Promise<void>(resolve => { release = resolve; });
  const close = vi.fn();
  const onLine = vi.fn();
  const connected = { channel: { close, onLine, onClose: vi.fn(), send: vi.fn() }, hello: { holder: 1, pid: wrapper.pid, startTime: wrapper.startTime, from: 0, dropped: 0 } };
  // emulate slow immutable admission verification
  const verifyLiveProof = vi.fn(async () => {
    // cancellation can arrive during durable proof discovery
    if (phase === 'proof') await gate;
    return true;
  });
  // emulate slow host owner verification without affecting the child
  const reattach = vi.fn(async () => {
    // cancellation can arrive while the host bridge reads ownership
    if (phase === 'capture') await gate;
    return true;
  });
  // emulate a socket returned after its opening attempt expired
  const attach = vi.fn(async () => {
    // no late channel may reach native protocol construction
    if (phase === 'hello') await gate;
    return connected;
  });
  const provider = new StockOmxProvider({
    store: { snapshot: async () => ({ records: [{ ...stockOmx, threadId, owner }] }) },
    compatibility: { verifyLiveProof }, capture: { reattach }, lifecycle: { attach }
  } as unknown as StockOmxProviderDependencies);
  const pending = provider.attach(holder, () => {}, { cwd: '/workspace', conversation: threadId, signal: controller.signal });
  try {
    await vi.waitFor(() => expect(phase === 'proof' ? verifyLiveProof : phase === 'capture' ? reattach : attach).toHaveBeenCalledOnce());
    controller.abort();
  } finally {
    release();
  }
  await expect(pending).resolves.toBeUndefined();
  // protocol initialization must not write or consume any replay after cancellation
  expect(onLine).not.toHaveBeenCalled();
  // only the late provisional channel is closed
  if (phase === 'hello') {
    expect(attach).toHaveBeenCalledWith(holder, controller.signal);
    expect(close).toHaveBeenCalledOnce();
  } else expect(attach).not.toHaveBeenCalled();
});

// exercise provider intent through the real native client's wire requests
test.each([false, true])('stock provider carries quiet reattach authority to native selection (guarded=%s)', async guarded => {
  const stockOmx = { ...provisional('/private'), owner, generation: 2 };
  const holder: HolderRef = { agentId: 'agent-1', socket: '/private/data.sock', pane: '%10', host: true, pid: wrapper.pid, startTime: wrapper.startTime, stockOmx,
    nativeProof: { kind: 'omx', processLaunchGeneration: 'a'.repeat(64), contextClass: 'b'.repeat(64), processProofId: 'proof_123456789012345678901234', admittedAt: new Date().toISOString() } };
  const sent: { id?: string; method: string; params?: unknown }[] = [];
  const events: StructuredEvent[] = [];
  const goal = { threadId, status: 'active', objective: 'Saved goal', tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 2 };
  let receive = (_line: string): void => {};
  const channel: LineChannel = {
    close: () => {}, onClose: () => {}, onLine: listener => { receive = listener; },
    // reply in protocol order without opening an external process
    send(line) {
      const request = JSON.parse(line) as typeof sent[number];
      sent.push(request);
      queueMicrotask(() => {
        // provide only the scoped read and the selected idle snapshot
        if (request.method === 'experimentalFeature/list') receive(JSON.stringify({ id: request.id, result: { data: [{ name: 'goals', enabled: false }] } }));
        else if (request.method === 'thread/resume') {
          receive(JSON.stringify({ id: request.id, result: { thread: { id: threadId, cwd: '/workspace', status: { type: 'idle' }, turns: [] } } }));
          receive(JSON.stringify({ method: 'thread/goal/updated', params: { threadId, turnId: null, goal } }));
        }
      });
    }
  };
  const provider = new StockOmxProvider({
    store: { snapshot: async () => ({ records: [{ ...stockOmx, threadId, phase: 'committed' }] }) },
    compatibility: { verifyLiveProof: async () => true }, capture: { reattach: async () => true },
    lifecycle: { attach: async () => ({ channel, hello: { holder: 1, pid: wrapper.pid, startTime: wrapper.startTime, from: 0, dropped: 0 } }) },
    journal: { reconcileResume: async () => ({ pending: 'none' }) }, evidence: { featureCapabilities: async () => ({}) }
  } as unknown as StockOmxProviderDependencies);
  const process = await provider.attach(holder, event => events.push(event), { cwd: '/workspace', conversation: threadId, ...(guarded ? { guardedColdResume: true } : {}) });
  try {
    await expect(process?.connection.reconcileNative?.(threadId)).resolves.toBe(true);
    const feature = { method: 'experimentalFeature/list', params: { threadId, names: ['goals'], limit: 100 } };
    const resume = { method: 'thread/resume', params: guarded ? { threadId, config: { 'features.goals': false, thread_unload_delay_secs: 0 } } : { threadId } };
    expect(sent.filter(row => row.method === feature.method || row.method === resume.method).map(({ method, params }) => ({ method, params })))
      .toEqual(guarded ? [feature, resume, feature] : [resume]);
    expect(sent.some(row => row.method.startsWith('turn/'))).toBe(false);
    expect(events).toContainEqual({ type: 'goal', goal });
  } finally {
    process?.connection.close();
  }
});

// construct one structurally exact persisted attempt without creating a process or network route
function retainedAttempt(base: string, agentId: string, stateRoot: string): StockOmxLaunchAttempt {
  const attemptId = 'attempt-019b0053-f4c5-4e19-8000-000000000010';
  const endpoint = { schema: 'rac-stock-omx-holder-control/v1' as const, socket: join(base, 'holders', 'control.sock'), stateRoot, generation: 'holder-generation' };
  const identity = { device: '1', inode: '2', uid: 1000 };
  return {
    schema: 'rac-stock-omx-launch-attempt/v1', attemptId,
    claimId: 'claim-019b0053-f4c5-4e19-8000-000000000011', agentId,
    gateGeneration: 'gate-019b0053-f4c5-4e19-8000-000000000012', holderGeneration: endpoint.generation,
    endpoint, baseDirectory: join(base, 'attempts'), attemptDirectory: join(base, 'attempts', attemptId),
    baseIdentity: identity, holderDirectoryIdentity: identity, attemptIdentity: identity,
    armedIdentity: identity, controllerLockIdentity: identity,
  };
}

test('stock holder records refuse a foreign root, process or selected conversation', () => {
  const pending = provisional('/private');
  const holder = { pid: wrapper.pid, startTime: wrapper.startTime };
  expect(validStockOmxHolderControl(pending, holder)).toBe(true);
  expect(validStockOmxHolderControl(pending, holder, threadId)).toBe(false);
  const ready = { ...pending, generation: 2, owner };
  expect(validStockOmxHolderControl(ready, holder, threadId)).toBe(true);
  expect(validStockOmxHolderControl(ready, { ...holder, pid: 999 }, threadId)).toBe(false);
  expect(validStockOmxHolderControl(ready, holder, 'foreign')).toBe(false);
  expect(validStockOmxHolderControl({ ...ready, rootPath: '/private/notstock-omx-roots/' + rootId }, holder)).toBe(false);
});

test.each([false, true])('stock OMX report requires independently committed root and owner (proved=%s)', async proved => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-omx-admission-')));
  const pending = provisional(root);
  const file = join(root, 'agents.json');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let observed!: () => void;
  const requested = new Promise<void>(resolve => { observed = resolve; });
  const connection: StructuredConnection = { deliver: async () => 'refused', newConversation: async () => false,
    renameConversation: async () => false, compact: async () => 'unavailable', models: async () => [], setModel: async () => false,
    steer: async () => false, cancel: async () => undefined, answer: async () => false, close: () => {} };
  const stop = vi.fn(async () => {});
  const processes: StructuredProcesses = {
    start: async (launch, emit) => {
      queueMicrotask(() => {
        emit({ type: 'conversation', id: threadId });
        emit({ type: 'report', report: { loaded: true, sandbox: { engaged: false }, version: '0.174.0', nonce: launch.nonce } });
      });
      return { connection, holder: { agentId: launch.id, socket: join(root, 'holder.sock'), pane: '%fixture', tmuxSocket: '/fixture-tmux', host: true, pid: wrapper.pid, startTime: wrapper.startTime, stockOmx: pending, stockOmxHolder: { schema: 'rac-stock-omx-holder-control/v1', socket: join(root, 'control.sock'), generation: 'fixture-generation', stateRoot: join(pending.rootPath, '.omx', 'state') } } };
    },
    stockOmxReady: async () => { observed(); await gate; return proved ? { ...pending, generation: 2, owner } : undefined; },
    attach: async () => undefined, stderr: async () => undefined, stop,
  };
  const agents = new StructuredAgents(processes, { file, reportTimeoutMs: 5_000 });
  const started = agents.launch(adhocScratchPlace(root), 'omx');
  try {
    await requested;
    expect((await agents.agents())[0]?.structured?.lifecycle).toBe('starting');
    release();
    const startedId = await started;
    await agents.saved();
    expect(startedId).toBeDefined();
    expect((await agents.agents())[0]?.structured?.lifecycle).toBe(proved ? 'live' : 'failed');
    const records = JSON.parse(await readFile(file, 'utf8'));
    expect(records[0]?.lifecycle).toBe(proved ? 'live' : 'failed');
    if (proved) expect(records[0].holder.stockOmx).toEqual({ ...pending, generation: 2, owner });
    else expect(stop).toHaveBeenCalledOnce();
  } finally {
    release();
    await started.catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

// legacy exited records still require exact staged recovery rather than an in-memory owner cache
test.each([
  ['failed', 'committed'], ['failed', 'settled-preparation'], ['failed', 'ambiguous'],
  ['exited', 'settled-preparation'],
] as const)('stock OMX restart recovers only its exact staged startup from %s (%s)', async (lifecycle, outcome) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-omx-startup-recovery-')));
  const file = join(root, 'agents.json');
  const connection: StructuredConnection = { deliver: async () => 'refused', newConversation: async () => false,
    renameConversation: async () => false, compact: async () => 'unavailable', models: async () => [], setModel: async () => false,
    steer: async () => false, cancel: async () => undefined, answer: async () => false, close: () => {} };
  let staged: HolderRef | undefined;
  const first = new StructuredAgents({
    stockOmxStartup: true,
    start: async launch => {
      const durable = JSON.parse(await readFile(file, 'utf8'));
      expect(durable[0]).toMatchObject({ id: launch.id, lifecycle: 'starting', stockOmxIntent: {
        schema: 'rac-stock-omx-startup-intent/v1', operation: 'new',
      } });
      expect(durable[0].holder).toBeUndefined();
      expect(await launch.bindStockOmxIntent?.({ schema: 'rac-stock-omx-startup-intent/v1', operation: 'new' })).toBe(true);
      const pending = provisional(root);
      const attempt = retainedAttempt(root, launch.id, join(pending.rootPath, '.omx', 'state'));
      staged = {
        agentId: launch.id, socket: join(root, 'holders', 'agent.sock'), pane: '%fixture', tmuxSocket: '/fixture-tmux',
        host: true, pid: wrapper.pid, startTime: wrapper.startTime,
        nativeProof: { kind: 'omx', processLaunchGeneration: 'a'.repeat(64), contextClass: 'b'.repeat(64),
          processProofId: 'proof_123456789012345678901234', admittedAt: new Date(0).toISOString() },
        stockOmx: pending, stockOmxHolder: attempt.endpoint, stockOmxAttempt: attempt,
      };
      expect(await launch.stageStockOmxHolder?.(staged)).toBe(true);
      return undefined;
    },
    attach: async () => undefined, stderr: async () => undefined, stop: async () => {},
  }, { file });
  try {
    expect(await first.launch(adhocScratchPlace(root), 'omx')).toBeUndefined();
    await first.saved();
    const failed = JSON.parse(await readFile(file, 'utf8'));
    expect(failed[0]).toMatchObject({ lifecycle: 'failed', holder: { stockOmxAttempt: staged!.stockOmxAttempt } });
    await writeFile(file, JSON.stringify([{ ...failed[0], lifecycle }]), { mode: 0o600 });
    const committed = { ...staged!.stockOmx!, generation: staged!.stockOmx!.generation + 1, owner };
    const attach = vi.fn(async (holder: HolderRef) => ({ connection, holder }));
    const stop = vi.fn(async () => {});
    const closeStockOmxIntent = vi.fn(async () => ({ state: 'settled-preparation' as const }));
    const second = new StructuredAgents({
      stockOmxStartup: true,
      start: async () => undefined,
      recoverStockOmx: async holder => outcome === 'committed'
        ? { state: 'committed', holder: { ...holder, stockOmx: committed }, conversation: threadId }
        : outcome === 'settled-preparation' ? { state: 'settled-preparation' } : undefined,
      attach, stderr: async () => undefined, stop, closeStockOmxIntent,
    }, { file });
    await second.reattach();
    await second.saved();
    const recovered = JSON.parse(await readFile(file, 'utf8'))[0];
    if (outcome === 'committed') {
      expect(attach).toHaveBeenCalledOnce();
      expect(recovered).toMatchObject({ lifecycle: 'live', conversationId: threadId, holder: { stockOmx: committed, stockOmxAttempt: staged!.stockOmxAttempt } });
    } else if (outcome === 'settled-preparation') {
      expect(attach).not.toHaveBeenCalled();
      expect(recovered).toMatchObject({ lifecycle: 'exited' });
      expect(recovered.holder).toBeUndefined();
      expect(recovered.conversationId).toBeUndefined();
      // close archives the settled preparation without retrying a holder that no longer exists
      expect(await second.close(recovered.id)).toBe(true);
      expect(closeStockOmxIntent).toHaveBeenCalledExactlyOnceWith(recovered.id, root, recovered.stockOmxIntent);
      expect(stop).not.toHaveBeenCalled();
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual([]);
    } else {
      expect(attach).not.toHaveBeenCalled();
      expect(recovered).toMatchObject({ lifecycle: 'failed', holder: { stockOmxAttempt: staged!.stockOmxAttempt } });
      expect(recovered.conversationId).toBeUndefined();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// overlap both kinds of boot recovery at one real store's write fence
test.each([[8, 0], [0, 2], [8, 2]])('stock provider archives %i staged and %i holderless preparations together', async (stagedCount, intentCount) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-omx-concurrent-preparation-')));
  const base = join(root, 'stock-omx-conversations');
  const attempts = join(root, 'stock-omx-launch-attempts');
  const holders = join(root, 'holders');
  try {
    await Promise.all([base, attempts, holders].map(path => mkdir(path, { mode: 0o700 })));
    const count = stagedCount + intentCount;
    const store = await StockOmxConversationStore.create(base, count);
    // prepare one independently owned, unstarted attempt per record
    const staged = async (agentId: string): Promise<HolderRef> => {
      const prepared = await store.prepareNew({ expectedRevision: (await store.snapshot()).revision, agentId });
      const attempt = await reserveStockOmxLaunchAttempt(attempts, {
        agentId, holderDirectory: holders, stateRoot: join(prepared.record.rootPath, '.omx', 'state'),
      });
      const { record } = await store.claimPrepared({ reservationId: prepared.record.reservationId, claimId: attempt.claimId,
        expectedGeneration: prepared.record.generation, expectedRevision: prepared.revision, attempt });
      await revokeStockOmxLaunchAttempt(attempt);
      return {
        agentId, socket: join(holders, `${agentId}.sock`), pane: '%fixture', tmuxSocket: '/fixture-tmux', host: true,
        pid: wrapper.pid, startTime: wrapper.startTime, stockOmxHolder: attempt.endpoint, stockOmxAttempt: attempt,
        nativeProof: { kind: 'omx', processLaunchGeneration: 'a'.repeat(64), contextClass: 'b'.repeat(64),
          processProofId: 'proof_123456789012345678901234', admittedAt: new Date(0).toISOString() },
        stockOmx: { schema: 'rac-stock-omx-holder/v1', rootId: record.rootId, rootPath: record.rootPath,
          reservationId: record.reservationId, generation: record.generation },
      };
    };
    const pending: HolderRef[] = [];
    // keep setup writes sequential so only the recovery phase contends
    for (let index = 0; index < count; index += 1) pending.push(await staged(`agent-${index}`));
    let release!: () => void;
    const allObserved = new Promise<void>(resolve => { release = resolve; });
    let observations = 0;
    // make every initial host observation overlap before any settlement may begin
    const recoverPrepared = vi.fn(async ({ launchAttempt }: Pick<StockOmxConversationRecord, 'launchAttempt'>) => {
      const observed = await inspectStockOmxLaunchAttempt(launchAttempt!);
      // release the cohort only when every exact attempt has host evidence
      if (++observations === count) release();
      await allObserved;
      return observed;
    });
    const settle = vi.spyOn(store, 'settlePreparedAttempt');
    const provider = new StockOmxProvider({
      store, containedLaunches: true, compatibility: { verifyLiveProof: async () => true }, lifecycle: { recoverPrepared },
    } as unknown as StockOmxProviderDependencies);
    const intent = { schema: 'rac-stock-omx-startup-intent/v1', operation: 'new' } as const;
    // launch staged and holderless recoveries without awaiting an individual operation
    const recovered = await Promise.allSettled(pending.map((holder, index) => index < stagedCount
      ? provider.recover(holder, root) : provider.recoverIntent(holder.agentId, root, intent)));
    expect(recovered).toEqual([
      ...Array.from({ length: stagedCount }, () => ({ status: 'fulfilled', value: { state: 'settled-preparation' } })),
      ...Array.from({ length: intentCount }, () => ({ status: 'fulfilled', value: { state: 'retryable-preparation' } })),
    ]);
    expect(recoverPrepared).toHaveBeenCalledTimes(count);
    expect(settle.mock.calls.map(([input]) => input.expectedRevision)).toEqual(
      Array.from({ length: count }, (_, index) => count * 2 + index),
    );
    const snapshot = await store.snapshot();
    expect(snapshot.revision).toBe(3 * count);
    const { records } = snapshot;
    // assert one archived receipt and one generation advance per exact attempt
    expect(records).toEqual(pending.map(holder => expect.objectContaining({
      reservationId: holder.stockOmx?.reservationId, generation: holder.stockOmx!.generation + 1,
      retiredPreparations: [{ attempt: holder.stockOmxAttempt, basis: 'revoked-before-start',
        launchClaim: { reservationId: holder.stockOmx!.reservationId, generation: holder.stockOmx!.generation } }],
    })));
    expect(records.every(record => record.claimedBy === undefined && record.launchAttempt === undefined)).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// renewed recovery authority stays with the original exact preparation
test.each([
  'evidence-changed', 'local-write', 'writer-lock', 'revision-changed', 'claim-changed', 'permanent-refusal',
  'same-error-text', 'retry-exhausted', 'initial-inode-change', 'post-host-inode-change', 'invalid-snapshot',
  'intent-revision-changed', 'intent-claim-changed',
] as const)('stock provider fences an exact settlement retry (%s)', async outcome => {
  const stockOmx = provisional('/private');
  const attempt = retainedAttempt('/private', 'agent-1', join(stockOmx.rootPath, '.omx', 'state'));
  const holder: HolderRef = {
    agentId: attempt.agentId, socket: '/private/data.sock', pane: '%fixture', host: true, stockOmx,
    stockOmxAttempt: attempt, stockOmxHolder: attempt.endpoint, pid: wrapper.pid, startTime: wrapper.startTime,
    nativeProof: { kind: 'omx', processLaunchGeneration: 'a'.repeat(64), contextClass: 'b'.repeat(64),
      processProofId: 'proof_123456789012345678901234', admittedAt: new Date(0).toISOString() },
  };
  const original: StockOmxConversationRecord = {
    ...stockOmx, schema: 'rac-stock-omx-conversation/v1', rootIdentity: { device: '1', inode: '2', uid: 1000 },
    phase: 'prepared', operation: 'new', threadId: null, owner: null, forkSource: null, archivedOwners: [],
    preparedAgentId: attempt.agentId, claimedBy: attempt.claimId, launchAttempt: attempt,
  };
  let record = original;
  const startup: StockOmxLaunchAttemptSnapshot = { gate: 'started', attempt, monitorState: 'absent', namespaceInitState: 'absent' };
  const refreshed: StockOmxLaunchAttemptSnapshot = { ...startup, monitorState: 'reused' };
  // return new host observations on subsequent recovery attempts
  const recoverPrepared = vi.fn(async () => refreshed).mockResolvedValueOnce(startup);
  const claimChanged = outcome === 'claim-changed' || outcome === 'intent-claim-changed';
  const conflictReason = outcome === 'evidence-changed' ? 'attempt-evidence' : outcome === 'local-write' ? 'local-write'
    : outcome === 'writer-lock' ? 'writer-lock' : 'revision';
  const conflict = new StockOmxConversationWriteConflict(conflictReason);
  const error = outcome === 'permanent-refusal' ? new Error('stock OMX prepared attempt retirement is unresolved')
    : outcome === 'same-error-text' ? new Error(conflict.message) : conflict;
  let writes = 0;
  let revision = 1;
  let snapshotReplaced = false;
  // surface an atomic snapshot inode replacement at each recovery read boundary
  const snapshot = vi.fn(async () => {
    // an invalid file with the same diagnostic is not an inode replacement
    if (outcome === 'invalid-snapshot') throw new Error('stock OMX conversation store file changed');
    // the second case races the read after host evidence, not a later unrelated write
    if (!snapshotReplaced && (outcome === 'initial-inode-change' || outcome === 'post-host-inode-change' && recoverPrepared.mock.calls.length > 0)) {
      snapshotReplaced = true;
      revision += 1;
      throw new StockOmxConversationSnapshotChanged();
    }
    return { revision, records: [record] };
  });
  // persist one successful cas after any configured contention
  const settlePreparedAttempt = vi.fn(async ({ expectedRevision, expectedGeneration, claimId, observed }: Parameters<StockOmxConversationStore['settlePreparedAttempt']>[0]) => {
    expect(expectedRevision).toBe(revision);
    expect(expectedGeneration).toBe(record.generation);
    expect(claimId).toBe(record.claimedBy);
    // simulate a concurrent claimant without transferring this holder's authority
    if (claimChanged) {
      const replacement = { ...attempt, claimId: 'claim-019b0053-f4c5-4e19-8000-000000000012' };
      record = { ...original, generation: original.generation + 1, claimedBy: replacement.claimId, launchAttempt: replacement };
    }
    revision += 1;
    // publication wins once after a transient refusal, not after an exhausted budget
    if (!snapshotReplaced && (++writes === 1 || outcome === 'retry-exhausted')) throw error;
    const { claimedBy: _claim, launchAttempt: _attempt, ...remaining } = record;
    record = { ...remaining, generation: remaining.generation + 1, retiredPreparations: [{ attempt: observed.attempt, basis: 'contained-exit' }] };
    return { revision, record };
  });
  const provider = new StockOmxProvider({
    store: { snapshot, settlePreparedAttempt },
    containedLaunches: true, compatibility: { verifyLiveProof: async () => true }, lifecycle: { recoverPrepared },
  } as unknown as StockOmxProviderDependencies);
  const holderless = outcome.startsWith('intent-');
  const recovered = holderless
    ? provider.recoverIntent(attempt.agentId, '/workspace', { schema: 'rac-stock-omx-startup-intent/v1', operation: 'new' })
    : provider.recover(holder, '/workspace');

  // a shifted claim cannot receive another retirement call
  if (claimChanged) {
    await expect(recovered).resolves.toBeUndefined();
    expect(recoverPrepared).toHaveBeenCalledOnce();
    expect(settlePreparedAttempt).toHaveBeenCalledOnce();
  // the same diagnostic without inode-replacement evidence remains terminal
  } else if (outcome === 'invalid-snapshot') {
    await expect(recovered).rejects.toThrow('stock OMX conversation store file changed');
    expect(snapshot).toHaveBeenCalledOnce();
    expect(recoverPrepared).not.toHaveBeenCalled();
    expect(settlePreparedAttempt).not.toHaveBeenCalled();
  // generic errors cannot buy retries and the typed conflict budget is finite
  } else if (outcome === 'permanent-refusal' || outcome === 'same-error-text' || outcome === 'retry-exhausted') {
    await expect(recovered).rejects.toBe(error);
    expect(recoverPrepared).toHaveBeenCalledTimes(outcome === 'retry-exhausted' ? 4 : 1);
  } else {
    await expect(recovered).resolves.toEqual({ state: holderless ? 'retryable-preparation' : 'settled-preparation' });
    expect(recoverPrepared).toHaveBeenCalledTimes(outcome === 'initial-inode-change' ? 1 : 2);
    expect(settlePreparedAttempt).toHaveBeenCalledTimes(snapshotReplaced ? 1 : 2);
    expect(settlePreparedAttempt).toHaveBeenLastCalledWith(expect.objectContaining({
      expectedRevision: 2, observed: outcome === 'initial-inode-change' ? startup : refreshed,
    }));
    expect({ revision, record }).toMatchObject({ revision: 3, record: {
      generation: original.generation + 1, retiredPreparations: [{ attempt, basis: 'contained-exit' }],
    } });
    expect(record).not.toHaveProperty('claimedBy');
    expect(record).not.toHaveProperty('launchAttempt');
  }
});

// unsafe metadata must not produce the retryable snapshot replacement error
test.each(['public permissions', 'symlink'] as const)('stock store refuses %s without enabling a snapshot retry', async change => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-omx-unsafe-snapshot-')));
  try {
    const store = await StockOmxConversationStore.create(base, 2);
    const file = join(base, 'stock-omx-conversations.json');
    // only modify a disposable fixture path
    if (change === 'public permissions') await chmod(file, 0o644);
    else {
      const target = join(base, 'prior.json');
      await rename(file, target);
      await symlink(target, file);
    }
    const read = store.snapshot();
    await expect(read).rejects.toThrow('stock OMX conversation store file changed');
    await expect(read).rejects.not.toBeInstanceOf(StockOmxConversationSnapshotChanged);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('stock OMX Resume intent is durable before provider preparation', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-omx-resume-intent-')));
  const file = join(root, 'agents.json');
  const intent = { schema: 'rac-stock-omx-startup-intent/v1' as const, operation: 'resume' as const, conversation: threadId };
  const agents = new StructuredAgents({
    stockOmxStartup: true,
    start: async launch => {
      expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({ id: launch.id, lifecycle: 'starting', stockOmxIntent: intent });
      expect(await launch.bindStockOmxIntent?.(intent)).toBe(true);
      return undefined;
    },
    attach: async () => undefined, stderr: async () => undefined, stop: async () => {},
  }, { file });
  try {
    expect(await agents.launch(adhocScratchPlace(root), 'omx', { resume: threadId })).toBeUndefined();
    await agents.saved();
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({ lifecycle: 'failed', stockOmxIntent: intent });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// a known pre-holder refusal must not fabricate an effect or erase an uncertain allocation
test.each([true, false])('unowned OMX Resume reports the exact refusal and only discards independently proved no-effect (proved=%s)', async proved => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-omx-unowned-resume-')));
  const file = join(root, 'agents.json');
  const intent = { schema: 'rac-stock-omx-startup-intent/v1' as const, operation: 'resume' as const, conversation: threadId };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let observed!: () => void;
  const requested = new Promise<void>(resolve => { observed = resolve; });
  const recoverStockOmxIntent = vi.fn(async () => { observed(); await gate; return proved ? { state: 'no-effect' as const } : undefined; });
  const agents = new StructuredAgents({
    stockOmxStartup: true,
    start: async launch => {
      expect(await launch.bindStockOmxIntent?.(intent)).toBe(true);
      throw new NativeStructuredLaunchError('omx_stock_resume_unowned');
    },
    recoverStockOmxIntent,
    attach: async () => undefined, stderr: async () => undefined, stop: async () => {},
  }, { file });
  try {
    const launch = expect(agents.launch(adhocScratchPlace(root), 'omx', { resume: threadId })).rejects.toMatchObject({ reason: 'omx_stock_resume_unowned' });
    await requested;
    const pending = JSON.parse(await readFile(file, 'utf8'))[0];
    // close cannot race the exact held startup fence
    expect(await agents.close(pending.id)).toBe(false);
    release();
    await launch;
    await agents.saved();
    expect(recoverStockOmxIntent).toHaveBeenCalledOnce();
    expect(JSON.parse(await readFile(file, 'utf8'))).toHaveLength(proved ? 0 : 1);
  } finally {
    release();
    await rm(root, { recursive: true, force: true });
  }
});

// expose a replayable trust challenge only after the staged identity is proved absent
test.each([true, false])('stock launch requires exact no-effect proof before hook trust replay (proved=%s)', async proved => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-omx-trust-resume-')));
  const file = join(root, 'agents.json');
  // observe the identity without making a provider allocation
  const recoverStockOmxIntent = vi.fn(async (_id: string, _workspace: string) => proved ? { state: 'no-effect' as const } : undefined);
  const agents = new StructuredAgents({
    stockOmxStartup: true,
    // refuse before a holder returns
    start: async () => { throw new NativeQuestionAdmissionError('omx_hook_trust_required'); },
    recoverStockOmxIntent,
    attach: async () => undefined, stderr: async () => undefined, stop: async () => {},
  }, { file });
  try {
    const wait = vi.fn(async () => undefined);
    const launched = await launchTmuxAgent(wait, new Set(), () => true, async () => await agents.launch(adhocScratchPlace(root), 'omx') !== undefined);
    const entries = JSON.parse(await readFile(file, 'utf8'));
    expect(recoverStockOmxIntent).toHaveBeenCalledExactlyOnceWith(expect.any(String), root, { schema: 'rac-stock-omx-startup-intent/v1', operation: 'new' });
    expect(wait).not.toHaveBeenCalled();
    // a retained startup is only visible through its original record
    if (proved) {
      expect(launched).toEqual({ failure: 'refused', error: 'omx_hook_trust_required' });
      expect(entries).toEqual([]);
    } else {
      const id = recoverStockOmxIntent.mock.calls[0]![0];
      expect(launched).toEqual({ failure: 'refused', error: 'omx_stock_launch_recovery_required', agentId: id });
      expect(entries).toMatchObject([{ id, lifecycle: 'failed', stockOmxIntent: { operation: 'new' } }]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// incompatible production launch configuration fails before metadata or root effects
test.each([{ env: {} }, { env: { CODEX_HOME: 'relative' } }, { env: { CODEX_HOME: '/account/.codex' }, setup: 'legacy root setup' }])('stock provider refuses incompatible contained config before admission', async configured => {
  const prepareLaunch = vi.fn();
  const provider = new StockOmxProvider({
    containedLaunches: true, configs: { omx: { launchable: true, program: '/usr/bin/omx', args: [], ...configured } },
    compatibility: { prepareLaunch },
  } as unknown as StockOmxProviderDependencies);
  await expect(provider.admit(adhocScratchPlace('/workspace'))).rejects.toMatchObject({ reason: 'omx_stock_launch_config_required' });
  expect(prepareLaunch).not.toHaveBeenCalled();
});

// only fresh compatibility evidence may follow a metadata-only trust write
test('stock tooling trust completes before compatibility admission', async () => {
  const stages: string[] = [];
  const context = '/workspace';
  const autoTrust = vi.fn(async (_kind, selected) => {
    expect(selected.cwd).toBe(context);
    stages.push('tooling-trust');
  });
  const prepareLaunch = vi.fn(async (_kind, selected) => {
    expect(selected.cwd).toBe(context);
    stages.push('compatibility');
    return { state: 'admitted', admission: {} };
  });
  const consumeLaunchAdmission = vi.fn(async () => {
    stages.push('consume');
    return { kind: 'omx' };
  });
  const provider = new StockOmxProvider({
    hostCheckout: '/host/rac',
    containedLaunches: true,
    configs: {
      codex: { launchable: true, program: '/usr/bin/codex', args: [], env: {} },
      omx: { launchable: true, program: '/usr/bin/omx', args: [], env: { CODEX_HOME: '/home/rac/.codex' } }
    },
    hookTrust: { autoTrust },
    compatibility: { prepareLaunch, consumeLaunchAdmission }
  } as unknown as StockOmxProviderDependencies);
  await expect(provider.admit(adhocScratchPlace(context))).resolves.toEqual({ kind: 'omx' });
  expect(stages).toEqual(['tooling-trust', 'compatibility', 'consume']);
});

// an external historical thread cannot select an owned stock conversation root
test('stock provider refuses an unowned Resume before creating or claiming a root', async () => {
  const reserve = vi.fn();
  const prepareNew = vi.fn();
  const claimPrepared = vi.fn();
  const proof = { kind: 'omx', processLaunchGeneration: 'fixture-generation', contextClass: 'fixture-context', processProofId: 'fixture-proof', admittedAt: '2026-12-10T00:00:00Z' };
  const releaseLaunchProof = vi.fn();
  const provider = new StockOmxProvider({
    containedLaunches: true, hostCheckout: '/fixture/checkout',
    configs: { codex: { launchable: true, program: '/usr/bin/codex', args: [], env: {} }, omx: { launchable: true, program: '/usr/bin/omx', args: [], env: { CODEX_HOME: '/account/.codex' } } },
    store: { snapshot: async () => ({ revision: 0, records: [] }), prepareNew, claimPrepared },
    compatibility: { prepareLaunch: async () => ({ state: 'admitted', admission: {} }), consumeLaunchAdmission: async () => proof, verifyLiveProof: async () => true, releaseLaunchProof },
    lifecycle: { reserve },
  } as unknown as StockOmxProviderDependencies);
  await expect(provider.preflightResume(threadId)).rejects.toMatchObject({ reason: 'omx_stock_resume_unowned' });
  expect(releaseLaunchProof).not.toHaveBeenCalled();
  // a direct launch must still enforce the same boundary without a caller preflight
  await expect(provider.start({ id: 'fixture-agent', kind: 'omx', place: adhocScratchPlace('/workspace'), resume: threadId, sandboxed: false, nonce: 'fixture-nonce' }, () => {})).rejects.toMatchObject({ reason: 'omx_stock_resume_unowned' });
  expect(reserve).not.toHaveBeenCalled();
  expect(prepareNew).not.toHaveBeenCalled();
  expect(claimPrepared).not.toHaveBeenCalled();
  expect(releaseLaunchProof).toHaveBeenCalledWith(proof);
});

// require current full trust before creating or loading the thread
test.each([
  { restored: false, trusted: false }, { restored: true, trusted: false },
  { restored: false, trusted: true }, { restored: true, trusted: true }
])('stock startup checks current hook trust before selection (restored=$restored trusted=$trusted)', async ({ restored, trusted }) => {
  const cwd = '/fixture/workspace';
  const hostCheckout = '/fixture/checkout';
  const proof = { kind: 'omx' };
  const prepared = { ...provisional('/fixture'), owner: null, phase: 'prepared', operation: restored ? 'cold-resume' : 'new', threadId: restored ? threadId : null };
  const holder = { agentId: 'fixture-agent', socket: '/fixture/holder.sock', pane: '%fixture', host: true };
  const hello = { holder: 1 as const, pid: owner.child.pid, startTime: owner.child.startTime, from: 0, dropped: 0 };
  const requests: { method: string; params?: unknown }[] = [];
  const events: StructuredEvent[] = [];
  // stop at host capture after checking thread-scoped inventory
  const baseline = vi.fn(async () => { throw new Error('fixture stops before owner activation'); });
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  // provide protocol data without starting a real process
  const open: StockOmxOwnerLifecycle['open'] = async (_place, _id, spec) => {
    const common = { eventName: 'sessionStart', enabled: true, handlerType: 'command', async: false, sourcePath: '/fixture/hooks.json' };
    let hookReads = 0;
    // keep the plugin trusted while a user hook changes after manifest collection
    const hooks = (first: boolean) => [
      { ...common, key: 'initializer', source: 'plugin', pluginId: 'oh-my-codex@local', command: 'fixture initializer',
        displayOrder: 1, currentHash: `sha256:${'a'.repeat(64)}`, trustStatus: 'trusted' },
      { ...common, key: 'stopper', source: 'sessionFlags', command: spec.stockOmx.bootstrapStopper.command,
        displayOrder: 2, currentHash: `sha256:${'b'.repeat(64)}`, trustStatus: 'trusted', matcher: 'startup|resume|clear', timeoutSec: 10 },
      { key: 'plugin-workflow', source: 'plugin', pluginId: 'oh-my-codex@local', eventName: 'userPromptSubmit', enabled: true,
        currentHash: `sha256:${'c'.repeat(64)}`, trustStatus: 'trusted' },
      { key: 'user-workflow', source: 'user', eventName: 'userPromptSubmit', enabled: true,
        currentHash: `sha256:${(first ? 'd' : 'e').repeat(64)}`, trustStatus: first || trusted ? 'trusted' : 'untrusted' }
    ];
    let receive = (_line: string) => {};
    const channel: LineChannel = {
      close: () => {}, onClose: () => {}, onLine: listener => { receive = listener; },
      // let genuine client validation reach the thread selection boundary
      send(line) {
        const { id, method, params } = JSON.parse(line);
        // only requests receive a response
        if (id === undefined) return;
        requests.push({ method, params });
        const result = method === 'initialize' ? { serverInfo: { name: 'codex', version: '0.174.0' } }
          : method === 'experimentalFeature/list' ? { data: [{ name: 'default_mode_request_user_input', enabled: true }, { name: 'goals', enabled: false }] }
          : method === 'hooks/list' ? { data: [{ cwd, hooks: hooks(++hookReads === 1), errors: [], warnings: [] }] }
          : method === 'skills/list' ? { data: [{ cwd, skills: [{ name: 'oh-my-codex:deep-interview', enabled: true }] }] }
          : method === 'thread/start' || method === 'thread/resume' ? { thread: { id: threadId, cwd, status: { type: 'idle' }, turns: [] } }
          : {};
        queueMicrotask(() => receive(JSON.stringify({ id, result })));
      }
    };
    return { holder, connected: { channel, hello } };
  };
  const provider = new StockOmxProvider({
    hostCheckout,
    configs: { codex: { launchable: true, program: '/usr/bin/codex', args: [], env: {} }, omx: { launchable: true, program: '/usr/bin/omx', args: [], env: {} } },
    store: { snapshot: async () => ({ revision: 0, records: restored ? [prepared] : [] }), prepareNew: async () => ({ record: prepared }), claimPrepared: async () => ({ record: prepared }) },
    compatibility: { prepareLaunch: async () => ({ state: 'admitted', admission: {} }), consumeLaunchAdmission: async () => proof,
      verifyLiveProof: async () => true, verifySpawnedExecutable: async () => true, verifySpawnedManifest: async () => true, releaseLaunchProof: () => {} },
    manifest: { executableIdentities: () => ({}), fromObservation: () => ({}) },
    evidence: { inspectStockOmxChild: async () => ({ stockOmx: { wrapperPid: wrapper.pid, wrapperStartTime: wrapper.startTime },
      runtime: owner.child, entrypoint: { path: '/usr/bin/omx' }, nativeExecutable: { path: '/usr/bin/codex' } }),
      stockInitializeProtocolMismatch: () => undefined, featureCapabilities: async () => ({}),
      // emulate the hook read in the live manifest sweep
      collectLiveStock: async (_context: unknown, _spec: unknown, _hello: unknown, _initialized: unknown, request: (method: string, params: unknown) => Promise<unknown>) => {
        await request('hooks/list', { cwds: [cwd] });
        return {};
      } },
    capture: { baseline }, lifecycle: { open }
  } as unknown as StockOmxProviderDependencies);
  let process: Awaited<ReturnType<StockOmxProvider['start']>>;
  try {
    process = await provider.start({ id: holder.agentId, kind: 'omx', place: adhocScratchPlace(cwd), sandboxed: false, nonce: 'fixture-nonce',
      ...(restored ? { resume: threadId } : {}) }, event => events.push(event));
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'exited' }));
    expect(requests.filter(request => request.method === 'thread/start' || request.method === 'thread/resume').map(request => request.method))
      .toEqual(trusted ? [restored ? 'thread/resume' : 'thread/start'] : []);
    expect(requests.filter(request => request.method === 'hooks/list' && typeof request.params === 'object' && request.params !== null && 'cwds' in request.params)).toHaveLength(2);
    expect(baseline).toHaveBeenCalledTimes(trusted ? 1 : 0);
    expect(requests.some(request => request.method === 'turn/start')).toBe(false);
  } finally {
    process?.connection.close();
    process?.releaseAdmission?.();
    warning.mockRestore();
  }
});

// preflight observes the exact owner but never obtains retirement or startup authority
test('stock resume preflight admits the current owner without retiring it', async () => {
  const stockOmx = { ...provisional('/private'), owner, generation: 2 };
  const holder: HolderRef = { agentId: 'agent-1', socket: '/private/data.sock', pane: '%10', host: true, pid: wrapper.pid, startTime: wrapper.startTime, stockOmx };
  const snapshot = vi.fn(async () => ({ records: [{ ...stockOmx, threadId, phase: 'committed', retirement: null }] }));
  const retired = vi.fn();
  const prepareColdResume = vi.fn();
  const provider = new StockOmxProvider({ store: { snapshot, prepareColdResume }, lifecycle: { retired } } as unknown as StockOmxProviderDependencies);
  await expect(provider.preflightResume(threadId, holder)).resolves.toBeUndefined();
  // a stale route must not authorize replacement of the selected live writer
  await expect(provider.preflightResume(threadId, { ...holder, stockOmx: { ...stockOmx, generation: 1 } })).rejects.toMatchObject({ reason: 'omx_workflow_launch_unproved' });
  // unreadable ownership stays unproved without exposing the private filesystem error
  snapshot.mockRejectedValueOnce(new Error('private routing file unavailable'));
  await expect(provider.preflightResume(threadId, holder)).rejects.toMatchObject({ reason: 'omx_workflow_launch_unproved' });
  expect(retired).not.toHaveBeenCalled();
  expect(prepareColdResume).not.toHaveBeenCalled();
});

test.each(['no-effect', 'retryable-preparation', 'ambiguous'] as const)('stock OMX restart retains one exact pre-holder startup (%s)', async outcome => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-omx-intent-recovery-')));
  const file = join(root, 'agents.json');
  const first = new StructuredAgents({
    stockOmxStartup: true,
    start: async launch => {
      expect(await launch.bindStockOmxIntent?.({ schema: 'rac-stock-omx-startup-intent/v1', operation: 'new' })).toBe(true);
      return undefined;
    },
    attach: async () => undefined, stderr: async () => undefined, stop: async () => {},
  }, { file });
  try {
    expect(await first.launch(adhocScratchPlace(root), 'omx')).toBeUndefined();
    await first.saved();
    const failed = JSON.parse(await readFile(file, 'utf8'))[0];
    const recoverStockOmxIntent = vi.fn(async () => outcome === 'ambiguous' ? undefined : { state: outcome } as const);
    const second = new StructuredAgents({
      stockOmxStartup: true, start: async () => undefined, recoverStockOmxIntent,
      attach: async () => undefined, stderr: async () => undefined, stop: async () => {},
    }, { file });
    await second.reattach();
    await second.saved();
    expect(recoverStockOmxIntent).toHaveBeenCalledWith(failed.id, root, failed.stockOmxIntent);
    const recovered = JSON.parse(await readFile(file, 'utf8'))[0];
    expect(recovered).toMatchObject({ id: failed.id, lifecycle: outcome === 'ambiguous' ? 'failed' : 'exited', stockOmxIntent: failed.stockOmxIntent });
    expect(recovered.holder).toBeUndefined();
    expect(await second.close(failed.id)).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('stock OMX recovery fences Stop Restart and Close while provider evidence is pending', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-omx-recovery-race-')));
  const file = join(root, 'agents.json');
  const first = new StructuredAgents({
    stockOmxStartup: true,
    start: async launch => {
      expect(await launch.bindStockOmxIntent?.({ schema: 'rac-stock-omx-startup-intent/v1', operation: 'new' })).toBe(true);
      return undefined;
    },
    attach: async () => undefined, stderr: async () => undefined, stop: async () => {},
  }, { file });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let observed!: () => void;
  const requested = new Promise<void>(resolve => { observed = resolve; });
  try {
    expect(await first.launch(adhocScratchPlace(root), 'omx')).toBeUndefined();
    await first.saved();
    const id = JSON.parse(await readFile(file, 'utf8'))[0].id as string;
    const second = new StructuredAgents({
      stockOmxStartup: true, start: async () => undefined,
      recoverStockOmxIntent: async () => { observed(); await gate; return { state: 'no-effect' }; },
      attach: async () => undefined, stderr: async () => undefined, stop: async () => {},
    }, { file });
    const recovery = second.reattach();
    await requested;
    expect(await second.stop(id, 'operator stop')).toBe(false);
    expect(await second.restart(id)).toBe(false);
    expect(await second.close(id)).toBe(false);
    release();
    await recovery;
    await second.saved();
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({ id, lifecycle: 'exited', stockOmxIntent: { operation: 'new' } });
  } finally {
    release();
    await rm(root, { recursive: true, force: true });
  }
});

test('stock OMX recovery rolls back its exact mutation when persistence fails', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-omx-recovery-write-')));
  const file = join(root, 'agents.json');
  const first = new StructuredAgents({
    stockOmxStartup: true,
    start: async launch => {
      expect(await launch.bindStockOmxIntent?.({ schema: 'rac-stock-omx-startup-intent/v1', operation: 'new' })).toBe(true);
      return undefined;
    },
    attach: async () => undefined, stderr: async () => undefined, stop: async () => {},
  }, { file });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await first.launch(adhocScratchPlace(root), 'omx')).toBeUndefined();
    await first.saved();
    const failed = JSON.parse(await readFile(file, 'utf8'))[0];
    const second = new StructuredAgents({
      stockOmxStartup: true, start: async () => undefined,
      recoverStockOmxIntent: async () => ({ state: 'no-effect' }),
      attach: async () => undefined, stderr: async () => undefined, stop: async () => {},
    }, { file });
    await chmod(root, 0o500);
    await second.reattach();
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({ id: failed.id, lifecycle: 'failed', stockOmxIntent: failed.stockOmxIntent });
    await chmod(root, 0o700);
    await second.reattach();
    await second.saved();
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({ id: failed.id, lifecycle: 'exited', stockOmxIntent: failed.stockOmxIntent });
  } finally {
    log.mockRestore();
    await chmod(root, 0o700).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test.each([true, false])('holderless stock OMX Close requires exact provider settlement (settled=%s)', async settled => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-omx-close-intent-')));
  const file = join(root, 'agents.json');
  const first = new StructuredAgents({
    stockOmxStartup: true,
    start: async launch => {
      expect(await launch.bindStockOmxIntent?.({ schema: 'rac-stock-omx-startup-intent/v1', operation: 'new' })).toBe(true);
      return undefined;
    },
    attach: async () => undefined, stderr: async () => undefined, stop: async () => {},
  }, { file });
  try {
    expect(await first.launch(adhocScratchPlace(root), 'omx')).toBeUndefined();
    await first.saved();
    const retained = JSON.parse(await readFile(file, 'utf8'))[0];
    const closeStockOmxIntent = vi.fn(async () => settled ? { state: 'settled-preparation' as const } : undefined);
    const second = new StructuredAgents({
      stockOmxStartup: true, start: async () => undefined, closeStockOmxIntent,
      attach: async () => undefined, stderr: async () => undefined, stop: async () => {},
    }, { file });
    expect(await second.close(retained.id)).toBe(settled);
    expect(closeStockOmxIntent).toHaveBeenCalledWith(retained.id, root, retained.stockOmxIntent);
    expect(JSON.parse(await readFile(file, 'utf8'))).toHaveLength(settled ? 0 : 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// committed Close must retain the persisted workspace for independent host exit recovery
test('stock provider passes the exact owner and workspace to Close recovery', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-omx-provider-stop-')));
  const base = join(root, 'store');
  try {
    await mkdir(base, { mode: 0o700 });
    const store = await StockOmxConversationStore.create(base, 2);
    const prepared = await store.prepareNew({ expectedRevision: 0 });
    const committed = await store.commitPrepared({ reservationId: prepared.record.reservationId,
      expectedGeneration: prepared.record.generation, expectedRevision: prepared.revision, owner });
    const record = committed.record;
    const close = vi.fn(async () => {});
    const provider = new StockOmxProvider({ store, lifecycle: { close } } as unknown as StockOmxProviderDependencies);
    const holder: HolderRef = { agentId: 'agent-1', socket: '/private/data.sock', pane: '%fixture', tmuxSocket: '/private/tmux',
      pid: wrapper.pid, startTime: wrapper.startTime, stockOmx: { schema: 'rac-stock-omx-holder/v1',
        rootId: record.rootId, rootPath: record.rootPath, reservationId: record.reservationId, generation: record.generation, owner } };
    await expect(provider.stop(holder, root)).resolves.toBeUndefined();
    expect(close).toHaveBeenCalledWith(holder, record, root);
    // changed routing and births cannot reach the lifecycle stop implementation
    for (const changed of [
      { ...holder, stockOmx: { ...holder.stockOmx!, rootId: 'root-changed' } },
      { ...holder, pid: wrapper.pid + 1 },
      { ...holder, startTime: '999' }
    ]) {
      await expect(provider.stop(changed, root)).rejects.toMatchObject({ reason: 'process_identity_changed' });
      expect(close).toHaveBeenCalledOnce();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('stock provider Close abandons only its exact unclaimed New allocation', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-omx-provider-close-')));
  const base = join(root, 'store');
  try {
    await mkdir(base, { mode: 0o700 });
    const store = await StockOmxConversationStore.create(base, 2);
    const prepared = await store.prepareNew({ expectedRevision: 0, agentId: 'exact-rac-agent' });
    const provider = new StockOmxProvider({ store, lifecycle: {} } as unknown as StockOmxProviderDependencies);
    const intent = { schema: 'rac-stock-omx-startup-intent/v1' as const, operation: 'new' as const };
    await expect(provider.closeIntent('exact-rac-agent', root, intent)).resolves.toEqual({ state: 'settled-preparation' });
    const abandoned = (await store.snapshot()).records[0]!;
    expect(abandoned).toMatchObject({ reservationId: prepared.record.reservationId, generation: 2, abandonedAgentId: 'exact-rac-agent' });
    expect(abandoned.preparedAgentId).toBeUndefined();
    await expect(provider.closeIntent('exact-rac-agent', root, intent)).resolves.toEqual({ state: 'no-effect' });
    await expect(provider.closeIntent('foreign-rac-agent', root, intent)).resolves.toEqual({ state: 'no-effect' });
    // historical abandonment cannot stand in for a newer committed owner
    const next = await store.prepareNew({ expectedRevision: (await store.snapshot()).revision, agentId: 'exact-rac-agent' });
    await store.commitPrepared({ reservationId: next.record.reservationId,
      expectedGeneration: next.record.generation, expectedRevision: next.revision, owner });
    await expect(provider.closeIntent('exact-rac-agent', root, intent)).resolves.toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// clear reuses the agent identity but not the retired owner or its conversation
test('stock provider excludes retired history from fresh startup recovery', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-omx-provider-fresh-intent-')));
  const base = join(root, 'store');
  const agentId = 'exact-rac-agent';
  const schema = 'rac-stock-omx-startup-intent/v1' as const;
  const fresh = { schema, operation: 'new' as const };
  const latest = { schema, operation: 'pending-latest' as const };
  const resume = { schema, operation: 'resume' as const, conversation: threadId };
  const unrelatedResume = { ...resume, conversation: '019b0053-f4c5-7e19-8000-000000000004' };
  try {
    await mkdir(base, { mode: 0o700 });
    const store = await StockOmxConversationStore.create(base, 2);
    const prepared = await store.prepareNew({ expectedRevision: 0, agentId });
    const committed = await store.commitPrepared({ reservationId: prepared.record.reservationId,
      expectedGeneration: prepared.record.generation, expectedRevision: prepared.revision, owner });
    const provider = new StockOmxProvider({ store } as unknown as StockOmxProviderDependencies);
    // even an unrelated owner remains evidence while its retirement is unproved
    for (const intent of [fresh, latest, resume, unrelatedResume]) {
      await expect(provider.recoverIntent(agentId, root, intent)).resolves.toBeUndefined();
      await expect(provider.closeIntent(agentId, root, intent)).resolves.toBeUndefined();
    }

    const retired = await store.recordRetirement({ threadId, expectedGeneration: committed.record.generation,
      expectedRevision: committed.revision, retirement: { schema: 'rac-stock-omx-retirement-proof/v1', proofId: 'retirement-exact',
        threadId, rootId: committed.record.rootId, recordGeneration: committed.record.generation,
        ownerId: owner.ownerId, wrapper: owner.wrapper, child: owner.child,
        basis: 'verified-process-exit', retiredAt: new Date(0).toISOString() } });
    // a retired exact target can pass preflight without changing its durable record
    await expect(provider.preflightResume(threadId)).resolves.toBeUndefined();
    expect((await store.snapshot()).revision).toBe(retired.revision);
    // settled history on another conversation cannot block an exact unissued resume
    expect((await store.snapshot()).records).toEqual([retired.record]);
    for (const intent of [fresh, latest, unrelatedResume]) {
      await expect(provider.recoverIntent(agentId, root, intent), `${intent.operation} recovery`).resolves.toEqual({ state: 'no-effect' });
      await expect(provider.closeIntent(agentId, root, intent), `${intent.operation} close`).resolves.toEqual({ state: 'no-effect' });
    }
    // the exact retired owner settles only the matching retained Resume
    await expect(provider.recoverIntent(agentId, root, resume)).resolves.toEqual({ state: 'retired-owner', conversation: threadId });
    await expect(provider.closeIntent(agentId, root, resume)).resolves.toEqual({ state: 'retired-owner', conversation: threadId });
    await expect(provider.recoverIntent('foreign-rac-agent', root, resume)).resolves.toEqual({ state: 'no-effect' });
    await expect(provider.closeIntent('foreign-rac-agent', root, resume)).resolves.toEqual({ state: 'no-effect' });

    // a current attempt takes precedence over the original preparation identity
    const attempt = retainedAttempt(root, 'current-rac-agent', join(retired.record.rootPath, '.omx', 'state'));
    const current = { ...retired.record, launchAttempt: attempt };
    const withAttempt = new StockOmxProvider({ store: { snapshot: async () => ({ records: [current] }) } } as unknown as StockOmxProviderDependencies);
    await expect(withAttempt.recoverIntent(agentId, root, resume)).resolves.toBeUndefined();
    await expect(withAttempt.closeIntent(agentId, root, resume)).resolves.toBeUndefined();
    await expect(withAttempt.recoverIntent(attempt.agentId, root, resume)).resolves.toEqual({ state: 'retired-owner', conversation: threadId });
    await expect(withAttempt.closeIntent(attempt.agentId, root, resume)).resolves.toEqual({ state: 'retired-owner', conversation: threadId });

    // Close removes the failed row without touching its retired conversation
    const file = join(root, 'agents.json');
    const place = adhocScratchPlace(root);
    const source: StructuredRecord = { id: agentId, kind: 'omx', home: root, placeId: place.id, lifecycle: 'failed',
      sandboxed: false, origin: 'operator', launchedAt: 1, processGeneration: 2, conversationId: threadId, stockOmxIntent: resume };
    const start = vi.fn<StructuredProcesses['start']>(async () => undefined);
    const stop = vi.fn(async () => {});
    const attach = vi.fn(async () => undefined);
    const processes: StructuredProcesses = { stockOmxStartup: true, start, stop, attach, stderr: async () => undefined,
      recoverStockOmxIntent: (...args) => provider.recoverIntent(...args), closeStockOmxIntent: (...args) => provider.closeIntent(...args),
      preflightStockOmxResume: (...args) => provider.preflightResume(...args), conversationEnvironment: () => ({ CODEX_HOME: root }),
      admitNative: async () => ({ kind: 'omx', processLaunchGeneration: 'a'.repeat(64), contextClass: 'b'.repeat(64),
        processProofId: 'proof_123456789012345678901234', admittedAt: new Date(0).toISOString() }) };
    await writeFile(file, JSON.stringify([source]));
    await expect(new StructuredAgents(processes, { file }).close(agentId, { operator: true })).resolves.toBe(true);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual([]);

    // boot also clears the retry marker without starting a successor
    await writeFile(file, JSON.stringify([source]));
    const agents = new StructuredAgents(processes, { file });
    await agents.reattach();
    const [recovered] = JSON.parse(await readFile(file, 'utf8'));
    expect(recovered).toMatchObject({ id: agentId, lifecycle: 'exited', conversationId: threadId, processGeneration: 2 });
    expect(recovered.stockOmxIntent).toBeUndefined();
    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(attach).not.toHaveBeenCalled();
    expect((await store.snapshot()).revision).toBe(retired.revision);

    // only an explicit Resume reaches launch for this original history
    const sessions = join(root, 'sessions', '2026', '12', '22');
    await mkdir(sessions, { recursive: true });
    await writeFile(join(sessions, `rollout-2026-12-22T00-00-00-${threadId}.jsonl`), `${JSON.stringify({ type: 'session_meta',
      payload: { id: threadId, cwd: root, originator: 'remote-agent-console', source: 'vscode' } })}\n`);
    agents.usePlaces(async id => id === place.id ? place : undefined);
    await expect(agents.resume(agentId)).resolves.toBe(false);
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: agentId, resume: threadId }), expect.any(Function));

    await store.prepareNew({ expectedRevision: retired.revision, agentId });
    await expect(provider.recoverIntent(agentId, root, fresh)).resolves.toEqual({ state: 'retryable-preparation' });
    await expect(provider.recoverIntent(agentId, root, latest)).resolves.toBeUndefined();
    await expect(provider.closeIntent(agentId, root, latest)).resolves.toBeUndefined();
    // a different uncommitted preparation cannot be discarded as retired history
    await expect(provider.recoverIntent(agentId, root, resume)).resolves.toBeUndefined();
    await expect(provider.closeIntent(agentId, root, resume)).resolves.toBeUndefined();
    await expect(provider.recoverIntent(agentId, root, unrelatedResume)).resolves.toBeUndefined();
    await expect(provider.closeIntent(agentId, root, unrelatedResume)).resolves.toBeUndefined();
    await expect(provider.closeIntent(agentId, root, fresh)).resolves.toEqual({ state: 'settled-preparation' });
    expect((await store.snapshot()).records.find(record => record.threadId === threadId)).toEqual(retired.record);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('stock provider recovers only a preclaim root carrying the same RAC agent identity', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-omx-provider-intent-')));
  const base = join(root, 'store');
  try {
    await mkdir(base, { mode: 0o700 });
    const store = await StockOmxConversationStore.create(base, 3);
    const fresh = await store.prepareNew({ expectedRevision: 0 });
    const committed = await store.commitPrepared({ reservationId: fresh.record.reservationId,
      expectedGeneration: fresh.record.generation, expectedRevision: fresh.revision, owner });
    const retirement = { schema: 'rac-stock-omx-retirement-proof/v1' as const, proofId: 'retirement-exact',
      threadId, rootId: committed.record.rootId, recordGeneration: committed.record.generation,
      ownerId: owner.ownerId, wrapper: owner.wrapper, child: owner.child,
      basis: 'verified-process-exit' as const, retiredAt: new Date(0).toISOString() };
    const retired = await store.recordRetirement({ threadId, expectedGeneration: committed.record.generation,
      expectedRevision: committed.revision, retirement });
    await store.prepareColdResume({ threadId, expectedGeneration: retired.record.generation,
      expectedRevision: retired.revision, retirement });
    const beforeNew = await store.snapshot();
    await store.prepareNew({ expectedRevision: beforeNew.revision, agentId: 'exact-rac-agent' });
    const provider = new StockOmxProvider({ store, lifecycle: {} } as unknown as StockOmxProviderDependencies);
    await expect(provider.recoverIntent('exact-rac-agent', root, {
      schema: 'rac-stock-omx-startup-intent/v1', operation: 'new',
    })).resolves.toEqual({ state: 'retryable-preparation' });
    await expect(provider.recoverIntent('exact-rac-agent', root, {
      schema: 'rac-stock-omx-startup-intent/v1', operation: 'resume', conversation: threadId,
    })).resolves.toBeUndefined();
    await expect(provider.closeIntent('exact-rac-agent', root, {
      schema: 'rac-stock-omx-startup-intent/v1', operation: 'resume', conversation: threadId,
    })).resolves.toEqual({ state: 'settled-preparation' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
