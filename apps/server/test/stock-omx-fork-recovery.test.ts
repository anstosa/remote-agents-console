import { chmod, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { adhocScratchPlace } from '../src/places/places.js';
import { StockOmxConversationStore } from '../src/transports/stock-omx-conversation-store.js';
import type { StockOmxOwnerReceipt } from '../src/transports/stock-omx-owner.js';
import { StockOmxProvider, type StockOmxProviderDependencies } from '../src/transports/stock-omx-provider.js';
import type { HolderRef } from '../src/transports/structured-agents.js';

const sourceThread = '019b0053-f4c5-7e19-8000-000000000003';
const childThread = '019b0053-f4c5-7e19-8000-000000000004';
const workspace = '/workspace';

// create one exact committed source owner without any live process authority
function owner(threadId: string, ownerId: string, pid: number): StockOmxOwnerReceipt {
  return {
    schema: 'rac-stock-omx-owner-evidence/v1', ownerId, threadId, turnId: `turn-${ownerId}`,
    wrapper: { pid, startTime: `${pid}1`, bootId: '00000000-0000-0000-0000-000000000000', uid: process.getuid!() },
    child: { pid: pid + 1, startTime: `${pid}2`, bootId: '00000000-0000-0000-0000-000000000000', uid: process.getuid!() },
    lineageToken: `lineage-${ownerId}`, history: { startIndex: 0, reconciledIndex: 1 },
  };
}

test('stock OMX fork publishes a journaled child once and reuses it until owner admission', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-fork-provider-')));
  await chmod(base, 0o700);
  try {
    const store = await StockOmxConversationStore.create(base, 4);
    const fresh = await store.prepareNew({ expectedRevision: 0 });
    const sourceOwner = owner(sourceThread, 'source-owner', 7100);
    const source = await store.commitPrepared({
      reservationId: fresh.record.reservationId, expectedGeneration: fresh.record.generation,
      expectedRevision: fresh.revision, owner: sourceOwner,
    });
    const holder: HolderRef = {
      agentId: 'source-agent', socket: '/private/source.sock', pane: '%source', host: true,
      pid: sourceOwner.wrapper.pid, startTime: sourceOwner.wrapper.startTime,
      stockOmx: {
        schema: 'rac-stock-omx-holder/v1', rootId: source.record.rootId, rootPath: source.record.rootPath,
        reservationId: source.record.reservationId, generation: source.record.generation, owner: sourceOwner,
      },
    };
    const forkCreator = vi.fn(async (_place, record, boundary) => {
      const beforeArm = await store.snapshot();
      const armed = await store.armForkEffect({
        reservationId: record.reservationId, effectId: record.forkEffect!.effectId,
        baselineThreadIds: [], expectedGeneration: record.generation, expectedRevision: beforeArm.revision,
      });
      const recorded = await store.recordForkResult({
        reservationId: record.reservationId, effectId: record.forkEffect!.effectId,
        childThreadId: childThread, expectedGeneration: armed.record.generation, expectedRevision: armed.revision,
      });
      return recorded.record.forkEffect?.phase === 'result' ? { ...boundary, childThreadId: childThread } : undefined;
    });
    const lifecycle = { forkCreator };
    const provider = new StockOmxProvider({
      store, lifecycle, containedLaunches: false,
      capture: { reattach: vi.fn(async () => true) },
    } as unknown as StockOmxProviderDependencies);
    const boundary = { sourceThreadId: sourceThread, lastTurnId: 'turn-source' };
    const place = adhocScratchPlace(workspace);

    await expect(provider.fork(holder, boundary, place)).resolves.toBe(childThread);
    await expect(provider.fork(holder, boundary, place)).resolves.toBe(childThread);
    expect(forkCreator).toHaveBeenCalledOnce();
    const child = (await store.snapshot()).records.find(record => record.threadId === childThread);
    expect(child?.claimedBy).toBeUndefined();
    expect(child).toMatchObject({
      phase: 'prepared', operation: 'fork',
      forkEffect: { phase: 'result', sourceThreadId: sourceThread, lastTurnId: 'turn-source', childThreadId: childThread },
    });
  } finally {
    // remove only the exact disposable store created by this test
    await rm(base, { recursive: true, force: true });
  }
});

test('stock OMX fork never replays an armed response-lost effect', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-fork-unknown-')));
  await chmod(base, 0o700);
  try {
    const durable = await StockOmxConversationStore.create(base, 4);
    const fresh = await durable.prepareNew({ expectedRevision: 0 });
    const sourceOwner = owner(sourceThread, 'source-owner', 7200);
    const source = await durable.commitPrepared({
      reservationId: fresh.record.reservationId, expectedGeneration: fresh.record.generation,
      expectedRevision: fresh.revision, owner: sourceOwner,
    });
    const prepared = await durable.prepareFork({
      sourceThreadId: sourceThread, lastTurnId: 'turn-unknown',
      expectedSourceGeneration: source.record.generation, expectedRevision: source.revision,
    });
    const claimed = await durable.claimPrepared({
      reservationId: prepared.record.reservationId, claimId: 'claim-unknown',
      expectedGeneration: prepared.record.generation, expectedRevision: prepared.revision,
    });
    const armed = await durable.armForkEffect({
      reservationId: claimed.record.reservationId, effectId: claimed.record.forkEffect!.effectId,
      baselineThreadIds: [], expectedGeneration: claimed.record.generation, expectedRevision: claimed.revision,
    });
    const snapshot = await durable.snapshot();
    const recovered = {
      ...snapshot,
      records: snapshot.records.map(record => record.reservationId === armed.record.reservationId
        ? { ...armed.record, claimedBy: undefined }
        : record),
    };
    const forkCreator = vi.fn(async () => undefined);
    const provider = new StockOmxProvider({
      store: { snapshot: vi.fn(async () => recovered) },
      lifecycle: { forkCreator }, containedLaunches: false,
      capture: { reattach: vi.fn(async () => true) },
    } as unknown as StockOmxProviderDependencies);
    const holder: HolderRef = {
      agentId: 'source-agent', socket: '/private/source.sock', pane: '%source', host: true,
      pid: sourceOwner.wrapper.pid, startTime: sourceOwner.wrapper.startTime,
      stockOmx: {
        schema: 'rac-stock-omx-holder/v1', rootId: source.record.rootId, rootPath: source.record.rootPath,
        reservationId: source.record.reservationId, generation: source.record.generation, owner: sourceOwner,
      },
    };
    await expect(provider.fork(holder, {
      sourceThreadId: sourceThread, lastTurnId: 'turn-unknown',
    }, adhocScratchPlace(workspace))).resolves.toBeUndefined();
    expect(forkCreator).not.toHaveBeenCalled();
  } finally {
    // remove only the exact disposable store created by this test
    await rm(base, { recursive: true, force: true });
  }
});
