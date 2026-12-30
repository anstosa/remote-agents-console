import { join } from 'node:path';
import { chmod, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import type { NativeCodexProcessInspection } from '../src/adapters/native-codex-host-evidence.js';
import type { NativeStockOmxProcessSpec } from '../src/adapters/native-codex-launch.js';
import { adhocScratchPlace } from '../src/places/places.js';
import type { StockOmxForkCreatorIdentity, StockOmxForkCreatorRetirement } from '../src/transports/stock-omx-activation.js';
import type { StockOmxConversationRecord } from '../src/transports/stock-omx-conversation-store.js';
import { StockOmxHolderRetirementError, type StockOmxHolderEndpoint } from '../src/transports/stock-omx-holder-control.js';
import { StockOmxOwnerLifecycleService } from '../src/transports/stock-omx-owner-lifecycle.js';
import type {
  StockOmxOwnerHostBaseline,
  StockOmxOwnerReceipt,
  StockOmxVerifiedProcessExitReceipt,
} from '../src/transports/stock-omx-owner.js';
import type { HolderRef, HolderWindows } from '../src/transports/structured-agents.js';
import type { HolderHello, LineChannel } from '../src/transports/structured.js';
import { acquireStockOmxAttemptController, persistStockOmxContainedHolderRoute, reserveStockOmxLaunchAttempt, transitionStockOmxLaunchAttempt, type StockOmxLaunchAttemptSnapshot } from '../src/transports/stock-omx-launch-attempt.js';

const rootId = 'root-019b0053-f4c5-4e19-8000-000000000001';
const reservationId = 'reservation-019b0053-f4c5-4e19-8000-000000000002';
const sourceThread = '019b0053-f4c5-7e19-8000-000000000003';
const childThread = '019b0053-f4c5-7e19-8000-000000000004';
const rootPath = `/private/stock-omx-roots/${rootId}`;
const workspace = '/workspace';
const bootId = '00000000-0000-0000-0000-000000000000';
const wrapper = { pid: 101, startTime: '10', bootId, uid: 1000 };
const nativeChild = { pid: 102, startTime: '11', bootId, uid: 1000 };
const owner: StockOmxOwnerReceipt = {
  schema: 'rac-stock-omx-owner-evidence/v1', ownerId: 'omx-owner', threadId: sourceThread,
  turnId: 'activation', wrapper, child: nativeChild, lineageToken: 'lineage-token',
  history: { startIndex: 0, reconciledIndex: 1 },
};

// create one inert line channel with observable closure
function channel(): LineChannel & { close: ReturnType<typeof vi.fn> } {
  return { send: vi.fn(), onLine: vi.fn(), onClose: vi.fn(), close: vi.fn() };
}

// retain only the process and pointer fields consumed by the concrete lifecycle
function baseline(): StockOmxOwnerHostBaseline {
  return {
    stateRoot: join(rootPath, '.omx', 'state'), workspace, uid: 1000,
    before: { value: { session_id: owner.ownerId } },
    wrapper: { ...wrapper, parentPid: 50 }, child: { ...nativeChild, parentPid: wrapper.pid },
  } as unknown as StockOmxOwnerHostBaseline;
}

// describe one exact stock launch rooted at the generated conversation directory
function spec(): NativeStockOmxProcessSpec {
  return {
    program: '/usr/bin/env', args: ['/opt/omx', '--direct', 'app-server'], env: { OMX_ROOT: rootPath },
    stockOmx: {
      omxRoot: rootPath, stateRoot: join(rootPath, '.omx', 'state'),
      wrapperProgram: '/opt/omx', codexProgram: '/opt/codex',
      bootstrapStopper: {
        eventName: 'sessionStart', source: 'sessionFlags', sessionFlagGroupOrder: 0,
        matcher: 'startup|resume|clear', command: '/usr/bin/python3 stopper.py',
        async: false, onFailure: 'block', timeoutSec: 10,
      },
    },
  };
}

// build a store record without granting it any live process authority
function record(options: Readonly<{
  phase: 'prepared' | 'committed';
  operation: 'new' | 'fork';
  owner: StockOmxOwnerReceipt | null;
  generation: number;
}>): StockOmxConversationRecord {
  return {
    schema: 'rac-stock-omx-conversation/v1', reservationId, threadId: options.owner?.threadId ?? null,
    rootId, rootPath, rootIdentity: { device: '1', inode: '2', uid: 1000 },
    generation: options.generation, phase: options.phase, operation: options.operation,
    ...(options.phase === 'prepared' && options.operation === 'fork' ? { claimedBy: 'launch-fork' } : {}),
    owner: options.owner, retirement: null, forkSource: options.operation === 'fork' ? {
      threadId: sourceThread, rootId: 'root-019b0053-f4c5-4e19-8000-000000000009',
      rootPath: '/private/stock-omx-roots/root-019b0053-f4c5-4e19-8000-000000000009',
      recordGeneration: 2, ownerId: 'source-owner',
    } : null,
    ...(options.operation === 'fork' ? { forkEffect: {
      schema: 'rac-stock-omx-fork-effect/v1' as const, effectId: 'fork-effect-fixture',
      sourceThreadId: sourceThread, lastTurnId: 'turn-last', phase: 'intent' as const,
    } } : {}),
    archivedOwners: [],
  };
}

// return the exact successful EOF receipt for one supplied preLaunch identity
function retirement(identity: StockOmxForkCreatorIdentity): StockOmxForkCreatorRetirement {
  return {
    ...identity, schema: 'rac-stock-omx-fork-creator-retirement/v1', shutdown: 'stdin-eof',
    returnCode: 0, sessionEndObserved: true, wrapperExited: true, childExited: true,
    remainingDescendants: 0,
  };
}

// retain the structured host evidence that distinguishes process exit from a boolean claim
function verifiedExit(): StockOmxVerifiedProcessExitReceipt {
  const file = { device: '1', inode: '20', uid: 1000, mode: 0o100600, kind: 'file' as const };
  return {
    schema: 'rac-stock-omx-verified-process-exit/v1', ownerId: owner.ownerId,
    threadId: owner.threadId, rootPath, rootIdentity: { device: '1', inode: '2', uid: 1000 },
    pointer: file, sidecar: { ...file, inode: '21' },
    wrapper: { expected: wrapper, state: 'absent' }, child: { expected: nativeChild, state: 'absent' },
    census: {
      state: 'boot-changed', expectedBootId: bootId,
      currentBootId: '11111111-1111-1111-1111-111111111111',
      sessionId: wrapper.pid, processGroupId: wrapper.pid,
    },
    history: structuredClone(owner.history),
  };
}

// assemble a fully offline lifecycle with exact host evidence and holder collaborators
function fixture() {
  const endpoint: StockOmxHolderEndpoint = {
    schema: 'rac-stock-omx-holder-control/v1', socket: '/private/holders/control.sock',
    stateRoot: join(rootPath, '.omx', 'state'), generation: 'holder-generation',
  };
  const baseHolder: HolderRef = {
    agentId: 'agent-1', socket: '/private/holders/data.sock', pane: '%10', tmuxSocket: '/private/tmux',
    host: true, stockOmxHolder: endpoint,
  };
  const line = channel();
  const hello: HolderHello = { holder: 1, pid: wrapper.pid, startTime: wrapper.startTime, from: 0, dropped: 0 };
  const connected = { channel: line, hello };
  const openHolderWindow = vi.fn(async () => ({ ...baseHolder }));
  const holderRunning = vi.fn(async () => true);
  const closeHolder = vi.fn(async () => {});
  const windows = {
    openHolderWindow, holderRunning, closeHolder,
    captureHolder: vi.fn(async () => undefined),
  } as unknown as HolderWindows;
  const connect = vi.fn(async () => connected);
  const process = {
    runtime: { pid: nativeChild.pid, startTime: nativeChild.startTime },
    stockOmx: { root: rootPath, wrapperPid: wrapper.pid, wrapperStartTime: wrapper.startTime },
  } as unknown as NativeCodexProcessInspection;
  const evidence = { inspectStockOmxChild: vi.fn(async () => process) };
  const capture = { baseline: vi.fn(async () => baseline()), exited: vi.fn(async () => undefined as StockOmxVerifiedProcessExitReceipt | undefined) };
  const retireCreator = vi.fn(async (_endpoint: StockOmxHolderEndpoint, identity: StockOmxForkCreatorIdentity) => retirement(identity));
  const retireOwner = vi.fn(async (_endpoint: StockOmxHolderEndpoint, receipt: StockOmxOwnerReceipt) => retirement({
    stateRoot: endpoint.stateRoot, ownerId: receipt.ownerId, wrapper: receipt.wrapper, child: receipt.child,
  }));
  let stored: StockOmxConversationRecord | undefined;
  let revision = 7;
  const snapshot = vi.fn(async () => ({
    schema: 'rac-stock-omx-conversation-store/v1' as const, revision, maxRecords: 8,
    records: stored === undefined ? [] : [structuredClone(stored)],
  }));
  const recordRetirement = vi.fn(async (input: { retirement: import('../src/transports/stock-omx-conversation-store.js').StockOmxRetirementProof }) => {
    // the fixture publishes only against the exact root selected by its test
    if (stored === undefined) throw new Error('missing fixture root');
    stored = { ...stored, retirement: structuredClone(input.retirement) };
    revision += 1;
    return { revision, record: structuredClone(stored) };
  });
  const stageForkCreator = vi.fn(async () => { throw new Error('uncontained fixture cannot stage a creator'); });
  const armForkEffect = vi.fn(async (input: { baselineThreadIds: readonly string[] }) => {
    if (stored?.forkEffect?.phase !== 'intent') throw new Error('missing fixture intent');
    stored = { ...stored, generation: stored.generation + 1, forkEffect: { ...stored.forkEffect, phase: 'armed', baselineThreadIds: [...input.baselineThreadIds] } };
    revision += 1;
    return { revision, record: structuredClone(stored) };
  });
  const recordForkResult = vi.fn(async (input: { childThreadId: string }) => {
    if (stored?.forkEffect?.phase !== 'armed') throw new Error('missing fixture arm');
    stored = { ...stored, generation: stored.generation + 1, forkEffect: { ...stored.forkEffect, phase: 'result', childThreadId: input.childThreadId } };
    revision += 1;
    return { revision, record: structuredClone(stored) };
  });
  const store = { snapshot, recordRetirement, stageForkCreator, armForkEffect, recordForkResult };
  return {
    endpoint, baseHolder, line, connected, openHolderWindow, holderRunning, closeHolder, connect,
    evidence, capture, retireCreator, retireOwner, windows, store, recordRetirement, stageForkCreator, armForkEffect, recordForkResult,
    setStored: (value: StockOmxConversationRecord): void => { stored = structuredClone(value); },
  };
}

describe('stock OMX owner lifecycle', () => {
  // an expired controller cannot open or adopt a socket after another retry starts
  it.each(['before', 'liveness', 'hello'] as const)('cancels same holder attach during %s', async phase => {
    const fx = fixture();
    const lifecycle = new StockOmxOwnerLifecycleService({
      windows: fx.windows, store: fx.store, evidence: fx.evidence, capture: fx.capture, specFor: spec,
      connect: fx.connect, retireCreator: fx.retireCreator, retireOwner: fx.retireOwner
    });
    const holder = { ...fx.baseHolder, pid: wrapper.pid, startTime: wrapper.startTime, read: 7 };
    const controller = new AbortController();
    let release!: () => void;
    // keep one asynchronous boundary open past cancellation
    const gate = new Promise<void>(resolve => { release = resolve; });
    // delay tagged liveness without opening a data socket
    if (phase === 'liveness') fx.holderRunning.mockImplementation(async () => { await gate; return true; });
    // model a channel returned after its caller cancelled recovery
    if (phase === 'hello') fx.connect.mockImplementation(async () => { await gate; return fx.connected; });
    // pre aborted operations must not reach even liveness discovery
    if (phase === 'before') controller.abort();
    const pending = lifecycle.attach(holder, controller.signal);
    try {
      // ensure cancellation crosses the selected pending boundary
      if (phase !== 'before') await vi.waitFor(() => expect(phase === 'hello' ? fx.connect : fx.holderRunning).toHaveBeenCalledOnce());
      controller.abort();
    } finally {
      release();
    }
    await expect(pending).resolves.toBeUndefined();
    // a late socket is detached without retiring the native holder
    if (phase === 'hello') {
      expect(fx.connect).toHaveBeenCalledWith(holder.socket, { from: 7, pauseUntilSubscribed: true, signal: controller.signal });
      expect(fx.line.close).toHaveBeenCalledOnce();
    } else expect(fx.connect).not.toHaveBeenCalled();
    expect(fx.closeHolder).not.toHaveBeenCalled();
    expect(fx.retireOwner).not.toHaveBeenCalled();
  });

  it('opens, reattaches and retains only an exact committed graceful retirement proof', async () => {
    const fx = fixture();
    const lifecycle = new StockOmxOwnerLifecycleService({
      windows: fx.windows, store: fx.store, evidence: fx.evidence, capture: fx.capture, specFor: spec,
      connect: fx.connect, retireCreator: fx.retireCreator, retireOwner: fx.retireOwner,
    });
    const opened = await lifecycle.open(adhocScratchPlace(workspace), 'agent-1', spec());
    expect(opened?.holder).toMatchObject({ pid: wrapper.pid, startTime: wrapper.startTime, stockOmxHolder: fx.endpoint });
    expect(fx.openHolderWindow).toHaveBeenCalledWith(expect.anything(), 'agent-1', expect.objectContaining({
      kind: 'omx', stockOmxHolder: { stateRoot: fx.endpoint.stateRoot },
    }));

    const attached = await lifecycle.attach({ ...opened!.holder, read: 7 });
    expect(attached).toBe(fx.connected);
    expect(fx.connect).toHaveBeenLastCalledWith(fx.baseHolder.socket, { from: 7, pauseUntilSubscribed: true });

    const committed = record({ phase: 'committed', operation: 'new', owner, generation: 2 });
    fx.setStored(committed);
    await expect(lifecycle.close(opened!.holder, committed)).resolves.toBeUndefined();
    expect(fx.retireOwner).toHaveBeenCalledWith(fx.endpoint, owner);
    expect(fx.retireCreator).not.toHaveBeenCalled();
    expect(fx.closeHolder).toHaveBeenCalledWith(opened!.holder);
    expect(fx.recordRetirement.mock.invocationCallOrder[0]).toBeLessThan(fx.closeHolder.mock.invocationCallOrder[0]!);
    await expect(lifecycle.retired(committed)).resolves.toMatchObject({
      schema: 'rac-stock-omx-retirement-proof/v1', rootId, recordGeneration: 2,
      ownerId: owner.ownerId, wrapper, child: nativeChild, basis: 'graceful-stop-receipt',
    });
    await expect(lifecycle.retired({ ...committed, generation: 3 })).resolves.toBeUndefined();
    await expect(lifecycle.retired({
      ...committed, rootIdentity: { ...committed.rootIdentity, inode: '3' },
    })).resolves.toBeUndefined();
    const restarted = new StockOmxOwnerLifecycleService({
      windows: fx.windows, store: fx.store, evidence: fx.evidence, capture: fx.capture, specFor: spec,
      connect: fx.connect, retireCreator: fx.retireCreator, retireOwner: fx.retireOwner,
    });
    await expect(restarted.retired(committed)).resolves.toMatchObject({ ownerId: owner.ownerId, recordGeneration: 2 });
  });

  it('persists exact verified process exit and recovers it after a lifecycle restart', async () => {
    const fx = fixture();
    const committed = record({ phase: 'committed', operation: 'new', owner, generation: 2 });
    fx.setStored(committed);
    fx.capture.exited.mockResolvedValueOnce(verifiedExit());
    const lifecycle = new StockOmxOwnerLifecycleService({
      windows: fx.windows, store: fx.store, evidence: fx.evidence, capture: fx.capture, specFor: spec,
      connect: fx.connect, retireCreator: fx.retireCreator, retireOwner: fx.retireOwner,
    });
    await expect(lifecycle.retired(committed, workspace)).resolves.toMatchObject({
      schema: 'rac-stock-omx-retirement-proof/v1', rootId, recordGeneration: 2,
      ownerId: owner.ownerId, wrapper, child: nativeChild, basis: 'verified-process-exit',
    });
    expect(fx.capture.exited).toHaveBeenCalledWith({
      receipt: owner, rootPath, rootIdentity: committed.rootIdentity,
      stateRoot: join(rootPath, '.omx', 'state'), workspace, uid: 1000,
    });
    expect(fx.recordRetirement).toHaveBeenCalledOnce();

    const restartedCapture = { ...fx.capture, exited: vi.fn(async () => { throw new Error('host capture unavailable'); }) };
    const restarted = new StockOmxOwnerLifecycleService({
      windows: fx.windows, store: fx.store, evidence: fx.evidence, capture: restartedCapture, specFor: spec,
      connect: fx.connect, retireCreator: fx.retireCreator, retireOwner: fx.retireOwner,
    });
    await expect(restarted.retired(committed, workspace)).resolves.toMatchObject({
      ownerId: owner.ownerId, recordGeneration: 2, basis: 'verified-process-exit',
    });
    expect(restartedCapture.exited).not.toHaveBeenCalled();
  });

  it('does not persist hard-crash retirement without exact host exit evidence', async () => {
    const fx = fixture();
    const committed = record({ phase: 'committed', operation: 'new', owner, generation: 2 });
    fx.setStored(committed);
    const lifecycle = new StockOmxOwnerLifecycleService({
      windows: fx.windows, store: fx.store, evidence: fx.evidence, capture: fx.capture, specFor: spec,
      connect: fx.connect, retireCreator: fx.retireCreator, retireOwner: fx.retireOwner,
    });
    await expect(lifecycle.retired(committed, workspace)).resolves.toBeUndefined();
    expect(fx.recordRetirement).not.toHaveBeenCalled();
    await expect(lifecycle.retired(committed)).resolves.toBeUndefined();
    expect(fx.capture.exited).toHaveBeenCalledOnce();
  });

  it('forks through a separate preLaunch identity and retires it without forging an owner receipt', async () => {
    const fx = fixture();
    const request = vi.fn(async (method: string) => method === 'initialize' ? { version: 'fixture' }
      : method === 'thread/list' ? { data: [], nextCursor: null } : {
      thread: {
        id: childThread, sessionId: childThread, forkedFromId: sourceThread, parentThreadId: null,
        ephemeral: false, cwd: workspace, turns: [{ id: 'turn-last', status: 'completed' }],
      },
    });
    const notify = vi.fn();
    const close = vi.fn();
    const lifecycle = new StockOmxOwnerLifecycleService({
      windows: fx.windows, store: fx.store, evidence: fx.evidence, capture: fx.capture, specFor: spec,
      connect: fx.connect, retireCreator: fx.retireCreator, retireOwner: fx.retireOwner,
      client: () => ({ request, notify, close }),
    });
    const prepared = record({ phase: 'prepared', operation: 'fork', owner: null, generation: 2 });
    fx.setStored(prepared);
    const receipt = await lifecycle.forkCreator(adhocScratchPlace(workspace), prepared, {
      sourceThreadId: sourceThread, lastTurnId: 'turn-last',
    });
    expect(receipt).toEqual({ sourceThreadId: sourceThread, lastTurnId: 'turn-last', childThreadId: childThread });
    expect(request).toHaveBeenNthCalledWith(1, 'initialize', expect.objectContaining({ capabilities: expect.any(Object) }));
    expect(request).toHaveBeenCalledWith('thread/fork', { threadId: sourceThread, lastTurnId: 'turn-last' });
    expect(fx.armForkEffect).toHaveBeenCalledWith(expect.objectContaining({ baselineThreadIds: [] }));
    expect(fx.recordForkResult).toHaveBeenCalledWith(expect.objectContaining({ childThreadId: childThread }));
    expect(notify).toHaveBeenCalledWith('initialized');
    expect(close).toHaveBeenCalledOnce();
    expect(fx.retireCreator).toHaveBeenCalledWith(fx.endpoint, {
      stateRoot: fx.endpoint.stateRoot, ownerId: owner.ownerId, wrapper, child: nativeChild,
    });
    expect(fx.retireOwner).not.toHaveBeenCalled();
    expect(fx.closeHolder).toHaveBeenCalledOnce();
    await expect(lifecycle.retired(prepared)).resolves.toBeUndefined();
  });

  it('fails closed and removes the exact holder when preLaunch host evidence is absent', async () => {
    const fx = fixture();
    fx.capture.baseline.mockRejectedValueOnce(new Error('missing pointer'));
    const lifecycle = new StockOmxOwnerLifecycleService({
      windows: fx.windows, store: fx.store, evidence: fx.evidence, capture: fx.capture, specFor: spec,
      connect: fx.connect, retireCreator: fx.retireCreator, retireOwner: fx.retireOwner,
    });
    await expect(lifecycle.open(adhocScratchPlace(workspace), 'agent-1', spec())).resolves.toBeUndefined();
    expect(fx.line.close).toHaveBeenCalledOnce();
    expect(fx.closeHolder).toHaveBeenCalledWith(fx.baseHolder);
    expect(fx.retireCreator).not.toHaveBeenCalled();
    expect(fx.retireOwner).not.toHaveBeenCalled();
  });

  it('does not remove a committed holder or publish proof when graceful retirement is unproved', async () => {
    const fx = fixture();
    fx.retireOwner.mockResolvedValueOnce(undefined);
    const lifecycle = new StockOmxOwnerLifecycleService({
      windows: fx.windows, store: fx.store, evidence: fx.evidence, capture: fx.capture, specFor: spec,
      connect: fx.connect, retireCreator: fx.retireCreator, retireOwner: fx.retireOwner,
    });
    const opened = await lifecycle.open(adhocScratchPlace(workspace), 'agent-1', spec());
    const committed = record({ phase: 'committed', operation: 'new', owner, generation: 2 });
    fx.setStored(committed);
    await expect(lifecycle.close(opened!.holder, committed, workspace)).rejects.toMatchObject({ reason: 'shutdown_incomplete' });
    expect(fx.closeHolder).not.toHaveBeenCalled();
    expect(fx.capture.exited).toHaveBeenCalledOnce();
    await expect(lifecycle.retired(committed)).resolves.toBeUndefined();
  });

  // classified failures remain actionable while preserving independent exit recovery
  it.each([false, true])('preserves retirement diagnostics with verified exit %s', async exited => {
    const fx = fixture();
    const failure = new StockOmxHolderRetirementError('lifecycle_log_corrupt');
    fx.retireOwner.mockRejectedValue(failure);
    // only the independent host proof may recover a classified holder refusal
    if (exited) fx.capture.exited.mockResolvedValueOnce(verifiedExit());
    const committed = record({ phase: 'committed', operation: 'new', owner, generation: 2 });
    fx.setStored(committed);
    const lifecycle = new StockOmxOwnerLifecycleService({
      windows: fx.windows, store: fx.store, evidence: fx.evidence, capture: fx.capture, specFor: spec,
      connect: fx.connect, retireCreator: fx.retireCreator, retireOwner: fx.retireOwner
    });
    const holder = { ...fx.baseHolder, pid: wrapper.pid, startTime: wrapper.startTime };
    // an unproved owner remains selected with its original classified failure
    if (!exited) {
      await expect(lifecycle.close(holder, committed, workspace)).rejects.toBe(failure);
      expect(fx.closeHolder).not.toHaveBeenCalled();
      expect(fx.recordRetirement).not.toHaveBeenCalled();
    } else {
      await expect(lifecycle.close(holder, committed, workspace)).resolves.toBeUndefined();
      expect(fx.closeHolder).toHaveBeenCalledOnce();
      expect(fx.recordRetirement).toHaveBeenCalledOnce();
    }
    expect(fx.capture.exited).toHaveBeenCalledOnce();
  });

  // a missing control socket can be recovered only through independently verified owner exit
  it('closes a crashed owner and persists exit proof before removing its retained pane', async () => {
    const fx = fixture();
    fx.retireOwner.mockResolvedValue(undefined);
    fx.capture.exited.mockResolvedValueOnce(verifiedExit());
    const committed = record({ phase: 'committed', operation: 'new', owner, generation: 2 });
    fx.setStored(committed);
    const lifecycle = new StockOmxOwnerLifecycleService({
      windows: fx.windows, store: fx.store, evidence: fx.evidence, capture: fx.capture, specFor: spec,
      connect: fx.connect, retireCreator: fx.retireCreator, retireOwner: fx.retireOwner,
    });
    const holder = { ...fx.baseHolder, pid: wrapper.pid, startTime: wrapper.startTime };
    fx.closeHolder.mockRejectedValueOnce(new Error('pane cleanup failed'));
    await expect(lifecycle.close(holder, committed, workspace)).rejects.toThrow('pane cleanup failed');
    expect(fx.recordRetirement.mock.invocationCallOrder[0]).toBeLessThan(fx.closeHolder.mock.invocationCallOrder[0]!);
    await expect(lifecycle.retired(committed)).resolves.toMatchObject({ basis: 'verified-process-exit' });
    await expect(lifecycle.close(holder, committed, workspace)).resolves.toBeUndefined();
    expect(fx.closeHolder).toHaveBeenCalledTimes(2);
    expect(fx.retireOwner).toHaveBeenCalledOnce();
    expect(fx.capture.exited).toHaveBeenCalledOnce();
  });

  // a terminal proof for another root or birth never permits pane removal
  it.each(['owner', 'holder', 'generation'] as const)('rejects crashed owner Close with a changed %s', async changed => {
    const fx = fixture();
    fx.retireOwner.mockResolvedValue(undefined);
    fx.capture.exited.mockResolvedValueOnce({ ...verifiedExit(), ...(changed === 'owner' ? { ownerId: 'foreign-owner' } : {}) });
    const committed = record({ phase: 'committed', operation: 'new', owner, generation: 2 });
    fx.setStored(committed);
    const lifecycle = new StockOmxOwnerLifecycleService({
      windows: fx.windows, store: fx.store, evidence: fx.evidence, capture: fx.capture, specFor: spec,
      connect: fx.connect, retireCreator: fx.retireCreator, retireOwner: fx.retireOwner,
    });
    const holder = { ...fx.baseHolder, pid: wrapper.pid, startTime: changed === 'holder' ? '999' : wrapper.startTime,
      ...(changed === 'generation' ? { stockOmx: { schema: 'rac-stock-omx-holder/v1' as const,
        rootId, rootPath, reservationId, generation: committed.generation + 1, owner } } : {}),
    };
    // changed routing is classified before any independent process exit probe
    if (changed === 'holder' || changed === 'generation') {
      await expect(lifecycle.close(holder, committed, workspace)).rejects.toMatchObject({ reason: 'process_identity_changed' });
      expect(fx.capture.exited).not.toHaveBeenCalled();
    } else {
      await expect(lifecycle.close(holder, committed, workspace)).rejects.toThrow();
    }
    expect(fx.closeHolder).not.toHaveBeenCalled();
    expect(fx.recordRetirement).not.toHaveBeenCalled();
  });

  // verified host exit is insufficient until the exact proof is durably published
  it('retains a crashed owner when its exit proof cannot be persisted', async () => {
    const fx = fixture();
    fx.retireOwner.mockResolvedValue(undefined);
    fx.capture.exited.mockResolvedValueOnce(verifiedExit());
    fx.recordRetirement.mockRejectedValue(Object.assign(new Error('ENOSPC: cannot write /private/stock-omx-conversations.json'), { code: 'ENOSPC' }));
    const committed = record({ phase: 'committed', operation: 'new', owner, generation: 2 });
    fx.setStored(committed);
    const lifecycle = new StockOmxOwnerLifecycleService({
      windows: fx.windows, store: fx.store, evidence: fx.evidence, capture: fx.capture, specFor: spec,
      connect: fx.connect, retireCreator: fx.retireCreator, retireOwner: fx.retireOwner,
    });
    const holder = { ...fx.baseHolder, pid: wrapper.pid, startTime: wrapper.startTime };
    const failure = new StockOmxHolderRetirementError('storage_failure');
    await expect(lifecycle.close(holder, committed, workspace)).rejects.toMatchObject({ reason: failure.reason, message: failure.message });
    expect(fx.closeHolder).not.toHaveBeenCalled();
    await expect(lifecycle.retired(committed)).resolves.toBeUndefined();
  });

  // retain the real cleanup method receiver for both holderless and staged retirement
  it('archives a terminal started attempt only after closing its exact staged holder', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-omx-recovery-holder-')));
    await chmod(root, 0o700);
    const attempts = join(root, 'attempts');
    const holders = join(root, 'holders');
    const generated = join(root, 'stock-omx-roots', rootId);
    await Promise.all([attempts, holders, generated].map(path => mkdir(path, { recursive: true, mode: 0o700 })));
    try {
      const attempt = await reserveStockOmxLaunchAttempt(attempts, { agentId: 'agent-1', holderDirectory: holders, stateRoot: join(generated, '.omx', 'state') });
      const holderRoute = {
        schema: 'rac-stock-omx-contained-holder-route/v1', attemptId: attempt.attemptId,
        claimId: attempt.claimId, agentId: attempt.agentId, dataSocket: join(holders, `${attempt.agentId}.sock`),
        controlSocket: attempt.endpoint.socket, pane: '%10', tmuxSocket: '/private/tmux',
        generationTag: attempt.gateGeneration,
      } as const;
      await persistStockOmxContainedHolderRoute(attempt, holderRoute);
      await transitionStockOmxLaunchAttempt(attempt, 'started');
      const process = { pid: 901, startTime: '90', bootId, uid: 1000, parentPid: 1, processGroupId: 901,
        sessionId: 901, namespacePid: 1, pidNamespace: 'pid:[1]', executable: '/usr/bin/bwrap', argvSha256: 'a'.repeat(64) };
      const observed = { attempt, gate: 'started', holderRoute, prepared: { monitor: process, namespaceInit: { ...process, pid: 902 }, gate: {} },
        monitorState: 'absent', namespaceInitState: 'absent' } as unknown as StockOmxLaunchAttemptSnapshot;
      const closeHolder = vi.fn(async () => {});
      // class-based window cleanup depends on its original receiver
      const closeStockOmxAttemptRoute = vi.fn(async function(this: HolderWindows) {
        expect(this).toBe(windows);
        return true;
      });
      const fx = fixture();
      const windows = { ...fx.windows, closeHolder, closeStockOmxAttemptRoute } as HolderWindows;
      // record any host observation made after the exact claim is no longer present
      const inspectAttempt = vi.fn(async () => observed);
      const lifecycle = new StockOmxOwnerLifecycleService({
        windows, store: fx.store, evidence: fx.evidence,
        capture: { ...fx.capture, inspectAttempt }, specFor: spec,
      });
      const pending = { ...record({ phase: 'prepared', operation: 'new', owner: null, generation: 2 }),
        rootPath: generated, claimedBy: attempt.claimId, launchAttempt: attempt };
      const holder: HolderRef = { ...fx.baseHolder, agentId: attempt.agentId, stockOmxAttempt: attempt,
        stockOmxHolder: attempt.endpoint, stockOmx: {
          schema: 'rac-stock-omx-holder/v1', rootId: pending.rootId, rootPath: pending.rootPath,
          reservationId: pending.reservationId, generation: pending.generation,
        } };
      fx.setStored(pending);
      await expect(lifecycle.recoverPrepared(pending, workspace)).resolves.toEqual(observed);
      expect(closeStockOmxAttemptRoute).toHaveBeenCalledWith(attempt, holderRoute);
      expect(closeHolder).not.toHaveBeenCalled();
      await expect(lifecycle.recoverPrepared(pending, workspace, holder)).resolves.toEqual(observed);
      expect(closeHolder).toHaveBeenCalledWith(holder);
      const forkHolder = {
        ...holder,
        stockOmx: { ...holder.stockOmx!, generation: 2 },
      };
      const forkPending = {
        ...record({ phase: 'prepared', operation: 'fork', owner: null, generation: 3 }),
        rootPath: generated, claimedBy: attempt.claimId, launchAttempt: attempt,
        forkEffect: {
          schema: 'rac-stock-omx-fork-effect/v1' as const, effectId: 'fork-effect-fixture',
          sourceThreadId: sourceThread, lastTurnId: 'turn-last', phase: 'armed' as const,
          baselineThreadIds: [], creatorAttemptId: attempt.attemptId, creatorHolder: forkHolder,
        },
      };
      // the immutable staged holder generation precedes only the exact arm CAS for this crash point
      fx.setStored(forkPending);
      await expect(lifecycle.recoverPrepared(forkPending, workspace, forkHolder)).resolves.toEqual(observed);
      expect(closeHolder).toHaveBeenLastCalledWith(forkHolder);
      // a committed owner published before the recovery lease was acquired blocks all host actions
      fx.setStored({ ...pending, phase: 'committed', owner, threadId: owner.threadId, generation: pending.generation + 1 });
      const ordinarySnapshot = fx.store.snapshot.getMockImplementation()!;
      // prove the freshness check happens with the exact controller lease held
      fx.store.snapshot.mockImplementationOnce(async () => {
        const competing = await acquireStockOmxAttemptController(attempt);
        await competing?.();
        expect(competing).toBeUndefined();
        return await ordinarySnapshot();
      });
      inspectAttempt.mockClear();
      closeHolder.mockClear();
      await expect(lifecycle.recoverPrepared(pending, workspace, holder)).resolves.toBeUndefined();
      expect(inspectAttempt).not.toHaveBeenCalled();
      expect(closeHolder).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // the local startup lease must serialize owner publication against prepared retirement
  it.each(['close first', 'publication in flight'])('fences prepared EOF against a late owner write (%s)', async order => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-omx-publication-lease-')));
    const attempts = join(home, 'attempts');
    const holders = join(home, 'holders');
    const generated = join(home, 'stock-omx-roots', rootId);
    await Promise.all([attempts, holders, generated].map(path => mkdir(path, { recursive: true, mode: 0o700 })));
    try {
      const fx = fixture();
      const place = adhocScratchPlace(home);
      const attempt = await reserveStockOmxLaunchAttempt(attempts, { agentId: fx.baseHolder.agentId, holderDirectory: holders, stateRoot: join(generated, '.omx', 'state') });
      const target = { ...spec(), stockOmx: { ...spec().stockOmx, omxRoot: generated, stateRoot: attempt.endpoint.stateRoot } };
      const root = { ...record({ phase: 'prepared', operation: 'new', owner: null, generation: 2 }), rootPath: generated, claimedBy: attempt.claimId, launchAttempt: attempt };
      fx.setStored(root);
      const lifecycle = new StockOmxOwnerLifecycleService({
        // keep the exact real test lease without spawning its holder process
        windows: { ...fx.windows, reserveStockOmxAttempt: async () => attempt },
        store: fx.store, evidence: fx.evidence, capture: fx.capture, specFor: spec, retireCreator: fx.retireCreator,
      });
      expect(await lifecycle.reserve(place, attempt.agentId, target)).toEqual(attempt);
      const holder = { ...fx.baseHolder, stockOmxHolder: attempt.endpoint, stockOmxAttempt: attempt };
      const entering = Promise.withResolvers<void>();
      const complete = Promise.withResolvers<void>();
      // a write already in flight may settle, but retirement must not overtake it
      const write = vi.fn(async () => {
        entering.resolve();
        await complete.promise;
        fx.setStored({ ...root, phase: 'committed', owner, threadId: owner.threadId, generation: root.generation + 1 });
        return true;
      });
      const publishing = order === 'publication in flight' ? lifecycle.publishForAttempt(attempt, write) : undefined;
      // allow the first write to pass the lease fence before racing close
      if (publishing !== undefined) await entering.promise;
      const closed = expect(lifecycle.close(holder, root, workspace)).rejects.toThrow();
      try {
        const late = vi.fn(async () => true);
        await expect(lifecycle.publishForAttempt(attempt, late)).resolves.toBe(false);
        expect(late).not.toHaveBeenCalled();
        // independently prove the lease is retained until the started write can settle
        if (publishing !== undefined) {
          const competing = await acquireStockOmxAttemptController(attempt);
          await competing?.();
          expect(competing).toBeUndefined();
        }
      } finally { complete.resolve(); }
      await publishing;
      await closed;
      expect(fx.retireCreator).not.toHaveBeenCalled();
      expect(fx.closeHolder).not.toHaveBeenCalled();
      await expect(lifecycle.publishForAttempt(attempt, write)).resolves.toBe(false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
