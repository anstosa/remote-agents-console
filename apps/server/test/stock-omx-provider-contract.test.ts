import { chmod, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { adhocScratchPlace } from '../src/places/places.js';
import { StructuredAgents, type HolderRef, type StructuredProcesses } from '../src/transports/structured-agents.js';
import { validStockOmxHolderControl, type StockOmxHolderControl } from '../src/transports/stock-omx-provider-contract.js';
import { StockOmxConversationStore } from '../src/transports/stock-omx-conversation-store.js';
import type { StockOmxLaunchAttempt } from '../src/transports/stock-omx-launch-attempt.js';
import type { StockOmxOwnerReceipt } from '../src/transports/stock-omx-owner.js';
import { StockOmxProvider, stockOmxOwnerReceiptDigest, type StockOmxProviderDependencies } from '../src/transports/stock-omx-provider.js';
import { NativeStructuredLaunchError } from '../src/transports/native-launch-error.js';
import { NativeQuestionAdmissionError } from '../src/agent-compatibility/service.js';
import { launchTmuxAgent } from '../src/transports/tmux.js';
import type { StructuredConnection } from '../src/transports/structured.js';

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

test.each(['committed', 'settled-preparation', 'ambiguous'] as const)('stock OMX restart recovers only its exact staged startup (%s)', async outcome => {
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
    const committed = { ...staged!.stockOmx!, generation: staged!.stockOmx!.generation + 1, owner };
    const attach = vi.fn(async (holder: HolderRef) => ({ connection, holder }));
    const second = new StructuredAgents({
      stockOmxStartup: true,
      start: async () => undefined,
      recoverStockOmx: async holder => outcome === 'committed'
        ? { state: 'committed', holder: { ...holder, stockOmx: committed }, conversation: threadId }
        : outcome === 'settled-preparation' ? { state: 'settled-preparation' } : undefined,
      attach, stderr: async () => undefined, stop: async () => {},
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
    } else {
      expect(attach).not.toHaveBeenCalled();
      expect(recovered).toMatchObject({ lifecycle: 'failed', holder: { stockOmxAttempt: staged!.stockOmxAttempt } });
      expect(recovered.conversationId).toBeUndefined();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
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
  await expect(provider.start({ id: 'fixture-agent', kind: 'omx', place: adhocScratchPlace('/workspace'), resume: threadId, sandboxed: false, nonce: 'fixture-nonce' }, () => {})).rejects.toMatchObject({ reason: 'omx_stock_resume_unowned' });
  expect(reserve).not.toHaveBeenCalled();
  expect(prepareNew).not.toHaveBeenCalled();
  expect(claimPrepared).not.toHaveBeenCalled();
  expect(releaseLaunchProof).toHaveBeenCalledWith(proof);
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
  try {
    await mkdir(base, { mode: 0o700 });
    const store = await StockOmxConversationStore.create(base, 2);
    const prepared = await store.prepareNew({ expectedRevision: 0, agentId });
    const committed = await store.commitPrepared({ reservationId: prepared.record.reservationId,
      expectedGeneration: prepared.record.generation, expectedRevision: prepared.revision, owner });
    const provider = new StockOmxProvider({ store } as unknown as StockOmxProviderDependencies);
    // an unresolved committed owner is never proof of no effect
    for (const intent of [fresh, latest]) {
      await expect(provider.recoverIntent(agentId, root, intent)).resolves.toBeUndefined();
      await expect(provider.closeIntent(agentId, root, intent)).resolves.toBeUndefined();
    }

    const retired = await store.recordRetirement({ threadId, expectedGeneration: committed.record.generation,
      expectedRevision: committed.revision, retirement: { schema: 'rac-stock-omx-retirement-proof/v1', proofId: 'retirement-exact',
        threadId, rootId: committed.record.rootId, recordGeneration: committed.record.generation,
        ownerId: owner.ownerId, wrapper: owner.wrapper, child: owner.child,
        basis: 'verified-process-exit', retiredAt: new Date(0).toISOString() } });
    // a fresh startup before root allocation can recover without disturbing history
    expect((await store.snapshot()).records).toEqual([retired.record]);
    for (const intent of [fresh, latest]) {
      await expect(provider.recoverIntent(agentId, root, intent), `${intent.operation} recovery`).resolves.toEqual({ state: 'no-effect' });
      await expect(provider.closeIntent(agentId, root, intent), `${intent.operation} close`).resolves.toEqual({ state: 'no-effect' });
    }
    await expect(provider.recoverIntent(agentId, root, resume)).resolves.toBeUndefined();
    await expect(provider.closeIntent(agentId, root, resume)).resolves.toBeUndefined();

    await store.prepareNew({ expectedRevision: retired.revision, agentId });
    await expect(provider.recoverIntent(agentId, root, fresh)).resolves.toEqual({ state: 'retryable-preparation' });
    await expect(provider.recoverIntent(agentId, root, latest)).resolves.toBeUndefined();
    await expect(provider.closeIntent(agentId, root, latest)).resolves.toBeUndefined();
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
