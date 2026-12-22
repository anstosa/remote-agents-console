import { chmod, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import type { NativeStockOmxProcessSpec } from '../src/adapters/native-codex-launch.js';
import { adhocScratchPlace } from '../src/places/places.js';
import type { StockOmxConversationRecord } from '../src/transports/stock-omx-conversation-store.js';
import { acquireStockOmxAttemptController, reserveStockOmxLaunchAttempt, validateStockOmxLaunchAttempt, type StockOmxLaunchAttempt } from '../src/transports/stock-omx-launch-attempt.js';
import { StockOmxOwnerLifecycleService, type StockOmxOwnerLifecycleDependencies } from '../src/transports/stock-omx-owner-lifecycle.js';
import { StockOmxProvider, type StockOmxProviderDependencies } from '../src/transports/stock-omx-provider.js';

const rootId = 'root-019b0053-f4c5-4e19-8000-000000000001';
const reservationId = 'reservation-019b0053-f4c5-4e19-8000-000000000002';
const threadId = '019b0053-f4c5-7e19-8000-000000000003';

// keep native admission and process creation inert while exercising claim ordering
test.each([true, false, undefined])('contained launch prepares its exact pointer before opening a holder (%s)', async ready => {
  const attempt = { claimId: 'claim-fixture', attemptId: 'attempt-fixture' } as StockOmxLaunchAttempt;
  const root = { rootId, reservationId, generation: 2 } as StockOmxConversationRecord;
  const claimed = { ...root, generation: 3, claimedBy: attempt.claimId, launchAttempt: attempt };
  const spec = {} as NativeStockOmxProcessSpec;
  const proof = { kind: 'omx' };
  const reserve = vi.fn(async () => attempt);
  const prepareForLaunch = vi.fn(async () => ready);
  const open = vi.fn(async () => undefined);
  const claimPrepared = vi.fn(async () => ({ record: claimed }));
  const provider = new StockOmxProvider({
    containedLaunches: true,
    compatibility: { verifyLiveProof: async () => true, releaseLaunchProof: vi.fn() },
    store: { snapshot: async () => ({ revision: 4, records: [root] }), claimPrepared },
    lifecycle: { reserve, open, ...(ready === undefined ? {} : { prepareForLaunch }) }
  } as unknown as StockOmxProviderDependencies);
  // isolate the gate from unrelated admission and launch-spec contracts
  const internals = provider as unknown as { admit: () => Promise<typeof proof>; prepareRoot: () => Promise<StockOmxConversationRecord>; spec: () => NativeStockOmxProcessSpec };
  vi.spyOn(internals, 'admit').mockResolvedValue(proof);
  vi.spyOn(internals, 'prepareRoot').mockResolvedValue(root);
  vi.spyOn(internals, 'spec').mockReturnValue(spec);
  const place = adhocScratchPlace('/workspace');
  await expect(provider.start({ id: 'fixture-agent', kind: 'omx', place, sandboxed: false, nonce: 'fixture-nonce' }, () => {}))
    .rejects.toMatchObject({ reason: ready === true ? 'native_holder_open_failed' : 'omx_stock_launch_recovery_required' });
  expect(claimPrepared).toHaveBeenCalledOnce();
  // both absent and refusing recovery stop before the irreversible holder boundary
  if (ready !== true) expect(open).not.toHaveBeenCalled();
  else {
    expect(prepareForLaunch).toHaveBeenCalledExactlyOnceWith(claimed, place, spec, attempt);
    expect(claimPrepared).toHaveBeenCalledBefore(prepareForLaunch);
    expect(prepareForLaunch).toHaveBeenCalledBefore(open);
  }
});

// a successor may prepare a pointer only while its exact controller lease and store claim survive
test('pointer preparation keeps the armed controller and checks the store after host recovery', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'rac-pointer-routing-')));
  await chmod(base, 0o700);
  const rootPath = join(base, 'stock-omx-roots', rootId);
  const stateRoot = join(rootPath, '.omx', 'state');
  const attempt = await reserveStockOmxLaunchAttempt(base, { agentId: 'fixture-agent', stateRoot, holderDirectory: base });
  let retained: StockOmxConversationRecord = {
    schema: 'rac-stock-omx-conversation/v1', rootId, rootPath, reservationId, threadId,
    rootIdentity: { device: '1', inode: '2', uid: process.getuid!() },
    generation: 3, phase: 'prepared', operation: 'cold-resume', owner: null, forkSource: null,
    archivedOwners: [], claimedBy: attempt.claimId, launchAttempt: attempt
  };
  const original = retained;
  const spec = { stockOmx: { omxRoot: rootPath, stateRoot, wrapperProgram: '/opt/omx' } } as NativeStockOmxProcessSpec;
  const preparePointer = vi.fn(async () => true);
  const snapshot = vi.fn(async () => ({ records: [retained] }));
  const lifecycle = new StockOmxOwnerLifecycleService({
    windows: { reserveStockOmxAttempt: async () => attempt }, store: { snapshot }, capture: { preparePointer }
  } as unknown as StockOmxOwnerLifecycleDependencies);
  const place = adhocScratchPlace('/workspace');
  let remoteRelease: (() => Promise<void>) | undefined;
  try {
    // a structurally matching record alone cannot substitute for a controller lease
    expect(await lifecycle.prepareForLaunch(original, place, spec, attempt)).toBe(false);
    expect(preparePointer).not.toHaveBeenCalled();
    expect(await lifecycle.reserve(place, attempt.agentId, spec)).toEqual(attempt);
    expect(await lifecycle.prepareForLaunch(original, place, spec, attempt)).toBe(true);
    expect(preparePointer).toHaveBeenCalledExactlyOnceWith(original, place.home, attempt, '/opt/omx');
    // an outstanding host worker keeps real kernel authority after a lost response
    preparePointer.mockImplementationOnce(async () => {
      remoteRelease = await acquireStockOmxAttemptController(attempt);
      expect(remoteRelease).toBeDefined();
      return true;
    });
    expect(await lifecycle.prepareForLaunch(original, place, spec, attempt)).toBe(false);
    await lifecycle.releaseAttempt(attempt);
    expect(await validateStockOmxLaunchAttempt(attempt)).toBe('armed');
    await remoteRelease?.();
    expect(await lifecycle.reserve(place, attempt.agentId, spec)).toEqual(attempt);
    // a changed selection during the host operation never authorizes opening the successor
    preparePointer.mockImplementationOnce(async () => { retained = { ...original, generation: 4 }; return true; });
    expect(await lifecycle.prepareForLaunch(original, place, spec, attempt)).toBe(false);
  } finally {
    await remoteRelease?.();
    await lifecycle.releaseAttempt(attempt);
    await rm(base, { recursive: true, force: true });
  }
});
