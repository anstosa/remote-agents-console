import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import type { NativeStockOmxProcessSpec } from '../src/adapters/native-codex-launch.js';
import { prepareStockOmxContainment } from '../src/transports/stock-omx-containment.js';
import {
  StockOmxConversationStore,
  type StockOmxRetirementProof,
} from '../src/transports/stock-omx-conversation-store.js';
import type { StockOmxOwnerReceipt } from '../src/transports/stock-omx-owner.js';
import {
  inspectStockOmxLaunchAttempt,
  persistStockOmxContainedHolderRoute,
  persistStockOmxForkRequest,
  persistStockOmxForkResult,
  reserveStockOmxLaunchAttempt,
  revokeStockOmxLaunchAttempt,
} from '../src/transports/stock-omx-launch-attempt.js';

const firstThread = '019b076d-8465-7d12-a941-88b706c9205f';
const secondThread = '019b076d-8465-7d12-b260-eec7a2c15fc5';
const priorForkThread = '019b076d-8465-7d12-b260-eec7a2c15fc6';
const resumedForkThread = '019b076d-8465-7d12-b260-eec7a2c15fc7';

// preserve an exact preclaim New root through controller restart without consuming another slot
test('stock OMX New intent retains its RAC agent identity before attempt allocation', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-new-intent-')));
  const base = join(root, 'stock-omx-conversations');
  const attempts = join(root, 'stock-omx-launch-attempts');
  const holders = join(root, 'holders');
  try {
    await Promise.all([base, attempts, holders].map(path => mkdir(path, { mode: 0o700 })));
    const store = await StockOmxConversationStore.create(base, 2);
    const prepared = await store.prepareNew({ expectedRevision: 0, agentId: 'exact-rac-agent' });
    const reopened = await StockOmxConversationStore.open(base);
    expect((await reopened.snapshot()).records).toEqual([prepared.record]);
    await expect(reopened.prepareNew({ expectedRevision: 1, agentId: 'exact-rac-agent' })).rejects.toThrow('prepared agent already exists');
    const foreign = await reserveStockOmxLaunchAttempt(attempts, { agentId: 'foreign-agent', holderDirectory: holders, stateRoot: join(prepared.record.rootPath, '.omx', 'state') });
    await expect(reopened.claimPrepared({ reservationId: prepared.record.reservationId, expectedGeneration: 1, expectedRevision: 1, claimId: foreign.claimId, attempt: foreign })).rejects.toThrow('prepared agent identity changed');
    const exact = await reserveStockOmxLaunchAttempt(attempts, { agentId: 'exact-rac-agent', holderDirectory: holders, stateRoot: join(prepared.record.rootPath, '.omx', 'state') });
    const claimed = await reopened.claimPrepared({ reservationId: prepared.record.reservationId, expectedGeneration: 1, expectedRevision: 1, claimId: exact.claimId, attempt: exact });
    expect(claimed.record).toMatchObject({ preparedAgentId: 'exact-rac-agent', launchAttempt: exact });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('stock OMX New Close archives its exact unclaimed allocation and prevents reuse', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-new-abandon-')));
  const base = join(root, 'stock-omx-conversations');
  try {
    await mkdir(base, { mode: 0o700 });
    const store = await StockOmxConversationStore.create(base, 2);
    const prepared = await store.prepareNew({ expectedRevision: 0, agentId: 'closed-rac-agent' });
    const abandoned = await store.abandonPreparedNew({ reservationId: prepared.record.reservationId,
      agentId: 'closed-rac-agent', expectedGeneration: 1, expectedRevision: 1 });
    expect(abandoned.record).toMatchObject({ generation: 2, phase: 'prepared', operation: 'new', abandonedAgentId: 'closed-rac-agent' });
    expect(abandoned.record.preparedAgentId).toBeUndefined();
    const reopened = await StockOmxConversationStore.open(base);
    expect((await reopened.snapshot()).records).toEqual([abandoned.record]);
    await expect(reopened.claimPrepared({ reservationId: abandoned.record.reservationId, claimId: 'replacement-claim',
      expectedGeneration: 2, expectedRevision: 2 })).rejects.toThrow('launch already claimed');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// build one public verifier receipt with exact boot-qualified process identities
function owner(threadId: string, ownerId: string, pid: number): StockOmxOwnerReceipt {
  return {
    schema: 'rac-stock-omx-owner-evidence/v1',
    ownerId,
    threadId,
    turnId: `turn-${ownerId}`,
    wrapper: { pid, startTime: `${pid}01`, bootId: '2f7f4d7e-c92a-42db-8194-f0bc19a8c028', uid: process.getuid!() },
    child: { pid: pid + 1, startTime: `${pid}02`, bootId: '2f7f4d7e-c92a-42db-8194-f0bc19a8c028', uid: process.getuid!() },
    lineageToken: `lineage-${ownerId}`,
    history: { startIndex: 0, reconciledIndex: 1 },
  };
}

// bind an independent retirement proof to one committed record and owner
function retirement(
  threadId: string,
  rootId: string,
  generation: number,
  receipt: StockOmxOwnerReceipt,
): StockOmxRetirementProof {
  return {
    schema: 'rac-stock-omx-retirement-proof/v1',
    proofId: `retirement-${receipt.ownerId}`,
    threadId,
    rootId,
    recordGeneration: generation,
    ownerId: receipt.ownerId,
    wrapper: receipt.wrapper,
    child: receipt.child,
    basis: 'verified-process-exit',
    retiredAt: '2026-12-08T18:00:00.000Z',
  };
}

// prepare and commit exact New and Fork roots without adopting caller paths
test('stock OMX conversation store commits New and Fork only from exact owner receipts', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-conversations-')));
  await chmod(base, 0o700);
  try {
    const store = await StockOmxConversationStore.create(base, 4);
    const prepared = await store.prepareNew({ expectedRevision: 0 });
    expect(prepared.record).toMatchObject({
      threadId: null, generation: 1, phase: 'prepared', operation: 'new', owner: null, retirement: null,
    });
    expect(prepared.record.rootPath).toBe(join(base, 'stock-omx-roots', prepared.record.rootId));
    expect((await lstat(prepared.record.rootPath)).mode & 0o777).toBe(0o700);
    const sourceOwner = owner(firstThread, 'source-owner', 3100);
    const committed = await store.commitPrepared({
      reservationId: prepared.record.reservationId,
      expectedGeneration: 1,
      expectedRevision: 1,
      owner: sourceOwner,
    });
    expect(committed.record).toMatchObject({ generation: 2, phase: 'committed', owner: sourceOwner, retirement: null });

    const forked = await store.prepareFork({
      sourceThreadId: firstThread,
      lastTurnId: 'turn-source',
      expectedSourceGeneration: 2,
      expectedRevision: 2,
    });
    expect(forked.record.rootPath).not.toBe(committed.record.rootPath);
    expect(forked.record.forkSource).toEqual({
      threadId: firstThread,
      rootId: committed.record.rootId,
      rootPath: committed.record.rootPath,
      recordGeneration: 2,
      ownerId: sourceOwner.ownerId,
    });
    const childOwner = owner(secondThread, 'fork-owner', 3200);
    await expect(store.commitPrepared({
      reservationId: forked.record.reservationId,
      expectedGeneration: 1,
      expectedRevision: 3,
      owner: childOwner,
    })).rejects.toThrow('thread changed');
    const claimedFork = await store.claimPrepared({
      reservationId: forked.record.reservationId, claimId: 'fork-claim', expectedGeneration: 1, expectedRevision: 3,
    });
    const armedFork = await store.armForkEffect({
      reservationId: forked.record.reservationId, effectId: forked.record.forkEffect!.effectId,
      baselineThreadIds: [priorForkThread], expectedGeneration: claimedFork.record.generation, expectedRevision: claimedFork.revision,
    });
    await expect(store.recordForkResult({
      reservationId: forked.record.reservationId, effectId: forked.record.forkEffect!.effectId,
      childThreadId: priorForkThread, expectedGeneration: armedFork.record.generation, expectedRevision: armedFork.revision,
    })).rejects.toThrow('result changed');
    const recordedFork = await store.recordForkResult({
      reservationId: forked.record.reservationId, effectId: forked.record.forkEffect!.effectId,
      childThreadId: secondThread, expectedGeneration: armedFork.record.generation, expectedRevision: armedFork.revision,
    });
    const bound = await store.bindPreparedThread({
      reservationId: forked.record.reservationId,
      threadId: secondThread,
      claimId: 'fork-claim',
      expectedGeneration: recordedFork.record.generation,
      expectedRevision: recordedFork.revision,
    });
    expect(bound.record).toMatchObject({ threadId: secondThread, generation: 5, phase: 'prepared', forkEffect: { phase: 'result', childThreadId: secondThread } });
    await store.commitPrepared({
      reservationId: forked.record.reservationId,
      expectedGeneration: bound.record.generation,
      expectedRevision: bound.revision,
      owner: childOwner,
    });

    const reopened = await StockOmxConversationStore.open(base);
    const snapshot = await reopened.snapshot();
    expect(snapshot).toMatchObject({ revision: 8, maxRecords: 4 });
    expect(snapshot.records).toHaveLength(2);
    expect(snapshot.records.find(record => record.threadId === firstThread)?.owner).toEqual(sourceOwner);
    expect(snapshot.records.find(record => record.threadId === secondThread)?.owner).toEqual(childOwner);
  } finally {
    // remove only the exact disposable test base
    await rm(base, { recursive: true, force: true });
  }
});

// reuse one exact root only after matching retirement evidence and preserve its lineage
test('stock OMX cold Resume rejects unresolved writers and archives the prior exact owner', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-resume-')));
  await chmod(base, 0o700);
  try {
    const store = await StockOmxConversationStore.create(base, 2);
    const prepared = await store.prepareNew({ expectedRevision: 0 });
    const initialOwner = owner(firstThread, 'initial-owner', 4100);
    const committed = await store.commitPrepared({
      reservationId: prepared.record.reservationId,
      expectedGeneration: 1,
      expectedRevision: 1,
      owner: initialOwner,
    });
    const wrongProof = retirement(firstThread, committed.record.rootId, 2, initialOwner);
    const changedProof = { ...wrongProof, wrapper: { ...wrongProof.wrapper, startTime: 'changed' } };
    await expect(store.recordRetirement({
      threadId: firstThread,
      expectedGeneration: 2,
      expectedRevision: 2,
      retirement: changedProof,
    })).rejects.toThrow('does not match');

    await expect(store.prepareColdResume({
      threadId: firstThread,
      expectedGeneration: 2,
      expectedRevision: 2,
      retirement: wrongProof,
    })).rejects.toThrow('does not match');

    const recorded = await store.recordRetirement({
      threadId: firstThread,
      expectedGeneration: 2,
      expectedRevision: 2,
      retirement: wrongProof,
    });
    expect(recorded.record).toMatchObject({ generation: 2, phase: 'committed', retirement: wrongProof });
    const reopenedRetired = await StockOmxConversationStore.open(base);
    await expect(reopenedRetired.snapshot()).resolves.toMatchObject({
      revision: 3, records: [expect.objectContaining({ retirement: wrongProof })],
    });
    await expect(store.recordRetirement({
      threadId: firstThread, expectedGeneration: 2, expectedRevision: 3, retirement: wrongProof,
    })).rejects.toThrow('already resolved');

    const resumed = await store.prepareColdResume({
      threadId: firstThread,
      expectedGeneration: 2,
      expectedRevision: 3,
      retirement: wrongProof,
    });
    expect(resumed.record).toMatchObject({
      rootId: prepared.record.rootId,
      rootPath: prepared.record.rootPath,
      generation: 3,
      phase: 'prepared',
      operation: 'cold-resume',
      owner: null,
      retirement: null,
    });
    expect(resumed.record.archivedOwners).toEqual([{
      recordGeneration: 2, owner: initialOwner, retirement: wrongProof,
    }]);
    await expect(store.prepareColdResume({
      threadId: firstThread,
      expectedGeneration: 3,
      expectedRevision: 4,
      retirement: { ...wrongProof, recordGeneration: 3 },
    })).rejects.toThrow('unresolved writer');
    await expect(store.commitPrepared({
      reservationId: resumed.record.reservationId,
      expectedGeneration: 3,
      expectedRevision: 4,
      owner: initialOwner,
    })).rejects.toThrow('not replaced');

    const replacement = owner(firstThread, 'replacement-owner', 4200);
    const finished = await store.commitPrepared({
      reservationId: resumed.record.reservationId,
      expectedGeneration: 3,
      expectedRevision: 4,
      owner: replacement,
    });
    expect(finished.record).toMatchObject({
      rootId: prepared.record.rootId, generation: 4, phase: 'committed', owner: replacement,
    });
    const forked = await store.prepareFork({
      sourceThreadId: firstThread, lastTurnId: 'turn-source', expectedSourceGeneration: 4, expectedRevision: 5,
    });
    expect(forked.record.archivedOwners).toEqual([{
      recordGeneration: 2, owner: initialOwner, retirement: wrongProof,
    }]);
    await expect((await StockOmxConversationStore.open(base)).snapshot()).resolves.toMatchObject({ revision: 6 });
  } finally {
    // remove only the exact disposable test base
    await rm(base, { recursive: true, force: true });
  }
});

test('stock OMX cold Resume preserves resolved Fork lineage without reopening its effect', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-resume-fork-')));
  await chmod(base, 0o700);
  try {
    const store = await StockOmxConversationStore.create(base, 3);
    const fresh = await store.prepareNew({ expectedRevision: 0 });
    const sourceOwner = owner(firstThread, 'fork-source-owner', 3_500);
    const source = await store.commitPrepared({
      reservationId: fresh.record.reservationId, expectedGeneration: fresh.record.generation,
      expectedRevision: fresh.revision, owner: sourceOwner,
    });
    const forked = await store.prepareFork({
      sourceThreadId: firstThread, lastTurnId: 'turn-source',
      expectedSourceGeneration: source.record.generation, expectedRevision: source.revision,
    });
    const claimed = await store.claimPrepared({
      reservationId: forked.record.reservationId, claimId: 'fork-claim',
      expectedGeneration: forked.record.generation, expectedRevision: forked.revision,
    });
    const armed = await store.armForkEffect({
      reservationId: claimed.record.reservationId, effectId: claimed.record.forkEffect!.effectId,
      baselineThreadIds: [], expectedGeneration: claimed.record.generation, expectedRevision: claimed.revision,
    });
    const result = await store.recordForkResult({
      reservationId: armed.record.reservationId, effectId: armed.record.forkEffect!.effectId,
      childThreadId: secondThread, expectedGeneration: armed.record.generation, expectedRevision: armed.revision,
    });
    const bound = await store.bindPreparedThread({
      reservationId: result.record.reservationId, threadId: secondThread, claimId: 'fork-claim',
      expectedGeneration: result.record.generation, expectedRevision: result.revision,
    });
    const forkOwner = owner(secondThread, 'fork-child-owner', 3_600);
    const committed = await store.commitPrepared({
      reservationId: bound.record.reservationId, expectedGeneration: bound.record.generation,
      expectedRevision: bound.revision, owner: forkOwner,
    });
    const proof = retirement(secondThread, committed.record.rootId, committed.record.generation, forkOwner);
    const retired = await store.recordRetirement({
      threadId: secondThread, expectedGeneration: committed.record.generation,
      expectedRevision: committed.revision, retirement: proof,
    });
    const resumed = await store.prepareColdResume({
      threadId: secondThread, expectedGeneration: retired.record.generation,
      expectedRevision: retired.revision, retirement: proof,
    });
    expect(resumed.record).toMatchObject({
      operation: 'cold-resume', forkSource: forked.record.forkSource,
      forkEffect: {
        effectId: forked.record.forkEffect!.effectId, phase: 'result',
        sourceThreadId: firstThread, lastTurnId: 'turn-source', childThreadId: secondThread,
      },
    });
    const resumedOwner = owner(resumedForkThread, 'fork-resumed-owner', 3_700);
    await expect(store.commitPrepared({
      reservationId: resumed.record.reservationId, expectedGeneration: resumed.record.generation,
      expectedRevision: resumed.revision, owner: resumedOwner,
    })).rejects.toThrow('thread changed');
    const exactOwner = owner(secondThread, 'fork-resumed-owner', 3_700);
    await store.commitPrepared({
      reservationId: resumed.record.reservationId, expectedGeneration: resumed.record.generation,
      expectedRevision: resumed.revision, owner: exactOwner,
    });
    const reopened = await StockOmxConversationStore.open(base);
    expect((await reopened.snapshot()).records.find(record => record.threadId === secondThread)).toMatchObject({
      operation: 'cold-resume', forkEffect: { phase: 'result', childThreadId: secondThread }, owner: exactOwner,
    });
  } finally {
    // remove only the exact disposable store created by this test
    await rm(base, { recursive: true, force: true });
  }
});

// enforce both global and per-record CAS without evicting retained mappings
test('stock OMX conversation store fails closed on stale generations and record bounds', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-bounds-')));
  await chmod(base, 0o700);
  try {
    const store = await StockOmxConversationStore.create(base, 1);
    const prepared = await store.prepareNew({ expectedRevision: 0 });
    await expect(store.prepareNew({ expectedRevision: 0 })).rejects.toThrow('revision changed');
    await expect(store.prepareNew({ expectedRevision: 1 })).rejects.toThrow('record bound reached');
    await expect(store.commitPrepared({
      reservationId: prepared.record.reservationId,
      expectedGeneration: 2,
      expectedRevision: 1,
      owner: owner(firstThread, 'stale-owner', 5100),
    })).rejects.toThrow('generation changed');
    expect((await readdir(join(base, 'stock-omx-roots')))).toHaveLength(1);
    expect((await store.snapshot()).records).toHaveLength(1);
    const displaced = `${prepared.record.rootPath}-displaced`;
    await rename(prepared.record.rootPath, displaced);
    await mkdir(prepared.record.rootPath, { mode: 0o700 });
    await expect(store.snapshot()).rejects.toThrow('root changed');
  } finally {
    // remove only the exact disposable test base
    await rm(base, { recursive: true, force: true });
  }
});

// retain lineage beyond the former byte ceiling without evicting mappings
test('stock OMX metadata above 256 KiB can reopen and publish another New preparation', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-byte-growth-')));
  const file = join(base, 'stock-omx-conversations.json');
  try {
    const store = await StockOmxConversationStore.create(base, 32);
    const initial = await store.prepareNew({ expectedRevision: 0 });
    let source = await store.commitPrepared({
      reservationId: initial.record.reservationId, expectedGeneration: initial.record.generation,
      expectedRevision: initial.revision, owner: owner(firstThread, 'initial-owner', 10_000)
    });
    // retain exact public retirement and resume transitions for every archived owner
    for (let index = 0; index < 32; index += 1) {
      const proof = retirement(firstThread, source.record.rootId, source.record.generation, source.record.owner!);
      const retired = await store.recordRetirement({ threadId: firstThread, expectedGeneration: source.record.generation,
        expectedRevision: source.revision, retirement: proof });
      const resumed = await store.prepareColdResume({ threadId: firstThread, expectedGeneration: retired.record.generation,
        expectedRevision: retired.revision, retirement: proof });
      source = await store.commitPrepared({ reservationId: resumed.record.reservationId,
        expectedGeneration: resumed.record.generation, expectedRevision: resumed.revision,
        owner: owner(firstThread, `resumed-owner-${index}`, 10_002 + index * 2) });
    }
    // public forks retain the source lineage on distinct private roots
    let revision = source.revision;
    for (let index = 0; index < 15; index += 1) {
      const forked = await store.prepareFork({ sourceThreadId: firstThread, lastTurnId: source.record.owner!.turnId,
        expectedSourceGeneration: source.record.generation, expectedRevision: revision });
      revision = forked.revision;
    }
    const snapshot = await store.snapshot();
    const records = snapshot.records;
    expect((await lstat(file)).size).toBeGreaterThan(256 * 1024);
    const reopened = await StockOmxConversationStore.open(base);
    expect((await reopened.snapshot()).records).toEqual(records);
    const prepared = await reopened.prepareNew({ expectedRevision: snapshot.revision, agentId: 'recovered-launch' });
    expect(prepared.record.preparedAgentId).toBe('recovered-launch');
    const retained = await (await StockOmxConversationStore.open(base)).snapshot();
    expect(retained.records.slice(0, records.length)).toEqual(records);
    expect(retained.records).toHaveLength(records.length + 1);
    expect((await lstat(file)).size).toBeGreaterThan(256 * 1024);
  } finally {
    // remove only this disposable store and its generated roots
    await rm(base, { recursive: true, force: true });
  }
});

// keep the expanded metadata ceiling finite and inclusive
test('stock OMX metadata accepts 4 MiB but rejects larger snapshots', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-byte-bound-')));
  const file = join(base, 'stock-omx-conversations.json');
  try {
    const store = await StockOmxConversationStore.create(base, 2);
    await store.prepareNew({ expectedRevision: 0 });
    const original = await readFile(file, 'utf8');
    await writeFile(file, original.padEnd(4 * 1024 * 1024, ' '), { mode: 0o600 });
    expect((await (await StockOmxConversationStore.open(base)).snapshot()).records).toHaveLength(1);
    await writeFile(file, `${original.padEnd(4 * 1024 * 1024, ' ')} `, { mode: 0o600 });
    await expect(StockOmxConversationStore.open(base)).rejects.toThrow('store file changed');
  } finally {
    // remove only this disposable boundary fixture
    await rm(base, { recursive: true, force: true });
  }
});

// claim a durable launch generation before opening its first holder
test('stock OMX preparation cannot be claimed again by a replacement controller', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-claim-')));
  await chmod(base, 0o700);
  try {
    const store = await StockOmxConversationStore.create(base, 2);
    const prepared = await store.prepareNew({ expectedRevision: 0 });
    const claimed = await store.claimPrepared({ reservationId: prepared.record.reservationId, expectedGeneration: 1, expectedRevision: 1, claimId: 'launch-a' });
    expect(claimed.record).toMatchObject({ claimedBy: 'launch-a', generation: 2 });
    const replacement = await StockOmxConversationStore.open(base);
    await expect(replacement.claimPrepared({ reservationId: prepared.record.reservationId, expectedGeneration: 2, expectedRevision: 2, claimId: 'launch-b' })).rejects.toThrow('already claimed');
    const receipt = owner(firstThread, 'launch-owner', 6100);
    await expect(replacement.commitPrepared({ reservationId: prepared.record.reservationId, expectedGeneration: 2, expectedRevision: 2, claimId: 'launch-b', owner: receipt })).rejects.toThrow('claim changed');
    const committed = await store.commitPrepared({ reservationId: prepared.record.reservationId, expectedGeneration: 2, expectedRevision: 2, claimId: 'launch-a', owner: receipt });
    expect(committed.record.claimedBy).toBeUndefined();
    expect(committed.record.owner).toEqual(receipt);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// recovery may release an exact revoked preparation without adopting a delayed stock writer
test('stock OMX persists the pre-spawn attempt and reopens only after its exact gate is revoked', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-attempt-store-')));
  const base = join(root, 'stock-omx-conversations');
  const attempts = join(root, 'stock-omx-launch-attempts');
  const holders = join(root, 'holders');
  try {
    await Promise.all([base, attempts, holders].map(path => mkdir(path, { mode: 0o700 })));
    const store = await StockOmxConversationStore.create(base, 2);
    const prepared = await store.prepareNew({ expectedRevision: 0 });
    const attempt = await reserveStockOmxLaunchAttempt(attempts, { agentId: 'agent-1', holderDirectory: holders, stateRoot: join(prepared.record.rootPath, '.omx', 'state') });
    const claimed = await store.claimPrepared({ reservationId: prepared.record.reservationId, expectedGeneration: 1, expectedRevision: 1, claimId: attempt.claimId, attempt });
    expect(claimed.record.launchAttempt).toEqual(attempt);
    const coordinates = { reservationId: prepared.record.reservationId, generation: 2 };
    expect(claimed.record.launchClaim).toEqual(coordinates);
    const replacement = await StockOmxConversationStore.open(base);
    expect((await replacement.snapshot()).records[0]?.launchClaim).toEqual(coordinates);
    await expect(replacement.settlePreparedAttempt({ reservationId: claimed.record.reservationId, expectedGeneration: 2, expectedRevision: 2, claimId: attempt.claimId, observed: { attempt, gate: 'armed' } })).rejects.toThrow('retirement is unresolved');
    const observed = await revokeStockOmxLaunchAttempt(attempt);
    const retired = await replacement.settlePreparedAttempt({ reservationId: claimed.record.reservationId, expectedGeneration: 2, expectedRevision: 2, claimId: attempt.claimId, observed });
    expect(retired.record.claimedBy).toBeUndefined();
    expect(retired.record.launchAttempt).toBeUndefined();
    expect(retired.record.launchClaim).toBeUndefined();
    const reopened = await StockOmxConversationStore.open(base);
    expect((await reopened.snapshot()).records[0]?.retiredPreparations).toEqual([{ attempt, basis: 'revoked-before-start', launchClaim: coordinates }]);
    const fresh = await reserveStockOmxLaunchAttempt(attempts, { agentId: 'agent-2', holderDirectory: holders, stateRoot: join(prepared.record.rootPath, '.omx', 'state') });
    await expect(replacement.claimPrepared({ reservationId: retired.record.reservationId, expectedGeneration: 3, expectedRevision: 3, claimId: fresh.claimId, attempt: fresh })).resolves.toMatchObject({ record: { launchAttempt: fresh, claimedBy: fresh.claimId } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// exercise terminal fork classification against real immutable attempt receipts
async function recoveredFork(phase: 'unissued' | 'unknown' | 'result'): Promise<Readonly<{ effectPhase: string; childThreadId?: string }>> {
  const root = await realpath(await mkdtemp(join(tmpdir(), `rac-stock-fork-${phase}-`)));
  const base = join(root, 'stock-omx-conversations');
  const attempts = join(root, 'stock-omx-launch-attempts');
  const holders = join(root, 'holders');
  const home = join(root, 'home');
  const codex = join(home, '.codex');
  const temp = join(root, 'tmp');
  const childThreadId = secondThread;
  try {
    // exact sibling layout is part of the persisted attempt authority
    await Promise.all([base, attempts, holders, home, codex, temp].map(path => mkdir(path, { recursive: true, mode: 0o700 })));
    const store = await StockOmxConversationStore.create(base, 3);
    const fresh = await store.prepareNew({ expectedRevision: 0 });
    const source = await store.commitPrepared({
      reservationId: fresh.record.reservationId, expectedGeneration: fresh.record.generation,
      expectedRevision: fresh.revision, owner: owner(firstThread, `source-${phase}`, 6_300),
    });
    const prepared = await store.prepareFork({
      sourceThreadId: firstThread, lastTurnId: 'turn-source',
      expectedSourceGeneration: source.record.generation, expectedRevision: source.revision,
    });
    const attempt = await reserveStockOmxLaunchAttempt(attempts, {
      agentId: `fork-${phase}`, holderDirectory: holders, stateRoot: join(prepared.record.rootPath, '.omx', 'state'),
    });
    const claimed = await store.claimPrepared({
      reservationId: prepared.record.reservationId, claimId: attempt.claimId, attempt,
      expectedGeneration: prepared.record.generation, expectedRevision: prepared.revision,
    });
    const staged = await store.stageForkCreator({
      reservationId: claimed.record.reservationId, effectId: claimed.record.forkEffect!.effectId,
      creatorHolder: {
        agentId: attempt.agentId, socket: join(root, 'data.sock'), pane: '%1', tmuxSocket: join(root, 'tmux.sock'),
        host: true, pid: 9_001, startTime: '10001', stockOmxHolder: attempt.endpoint, stockOmxAttempt: attempt,
        stockOmx: {
          schema: 'rac-stock-omx-holder/v1', rootId: claimed.record.rootId, rootPath: claimed.record.rootPath,
          reservationId: claimed.record.reservationId, generation: claimed.record.generation + 1,
        },
      },
      expectedGeneration: claimed.record.generation, expectedRevision: claimed.revision,
    });
    const armed = await store.armForkEffect({
      reservationId: staged.record.reservationId, effectId: staged.record.forkEffect!.effectId,
      baselineThreadIds: [], expectedGeneration: staged.record.generation, expectedRevision: staged.revision,
    });
    const spec: NativeStockOmxProcessSpec = {
      program: '/usr/bin/env', args: ['/usr/bin/python3'], env: { HOME: home, CODEX_HOME: codex, TMPDIR: temp },
      stockOmx: {
        omxRoot: prepared.record.rootPath, stateRoot: join(prepared.record.rootPath, '.omx', 'state'),
        wrapperProgram: '/usr/bin/python3', codexProgram: '/usr/bin/false',
        bootstrapStopper: {
          eventName: 'sessionStart', source: 'sessionFlags', sessionFlagGroupOrder: 0,
          matcher: 'startup|resume|clear', command: 'fixed', async: false, onFailure: 'block', timeoutSec: 10,
        },
      },
    };
    const containment = await prepareStockOmxContainment(spec, async () => undefined, {
      workingDirectory: prepared.record.rootPath, attempt,
      testCommand: ['/usr/bin/python3', '-c', 'import time;time.sleep(0.5)'],
    });
    await persistStockOmxContainedHolderRoute(attempt, {
      schema: 'rac-stock-omx-contained-holder-route/v1', attemptId: attempt.attemptId,
      claimId: attempt.claimId, agentId: attempt.agentId, dataSocket: join(holders, `${attempt.agentId}.sock`),
      controlSocket: attempt.endpoint.socket, pane: '%1', tmuxSocket: join(root, 'tmux.sock'),
      generationTag: attempt.gateGeneration,
    });
    await containment.release();
    const request = {
      schema: 'rac-stock-omx-fork-request/v1' as const, attemptId: attempt.attemptId, claimId: attempt.claimId,
      requestId: `request-${phase}`, sourceThreadId: firstThread, lastTurnId: 'turn-source', requestSha256: 'a'.repeat(64),
    };
    // unissued recovery intentionally retains no request receipt
    if (phase !== 'unissued') await persistStockOmxForkRequest(attempt, request);
    // only the exact result branch receives a matching response receipt
    if (phase === 'result') await persistStockOmxForkResult(attempt, {
      schema: 'rac-stock-omx-fork-result/v1', request, childThreadId, responseSha256: 'b'.repeat(64),
    });
    await containment.waitForExit();
    const observed = await inspectStockOmxLaunchAttempt(attempt);
    const settled = await store.settlePreparedAttempt({
      reservationId: armed.record.reservationId, claimId: attempt.claimId,
      expectedGeneration: armed.record.generation, expectedRevision: armed.revision, observed,
    });
    expect(settled.record.retiredPreparations).toEqual([{ attempt, basis: 'contained-exit',
      launchClaim: { reservationId: prepared.record.reservationId, generation: claimed.record.generation } }]);
    let retained = settled.record;
    // a recovered contained result must keep its immutable lineage through a later cold Resume reservation
    if (phase === 'result') {
      const bound = await store.bindPreparedThread({
        reservationId: retained.reservationId, threadId: childThreadId,
        expectedGeneration: retained.generation, expectedRevision: settled.revision,
      });
      const forkOwner = owner(childThreadId, 'recovered-fork-owner', 6_400);
      const committed = await store.commitPrepared({
        reservationId: bound.record.reservationId, expectedGeneration: bound.record.generation,
        expectedRevision: bound.revision, owner: forkOwner,
      });
      const proof = retirement(childThreadId, committed.record.rootId, committed.record.generation, forkOwner);
      const retired = await store.recordRetirement({
        threadId: childThreadId, expectedGeneration: committed.record.generation,
        expectedRevision: committed.revision, retirement: proof,
      });
      await store.prepareColdResume({
        threadId: childThreadId, expectedGeneration: retired.record.generation,
        expectedRevision: retired.revision, retirement: proof,
      });
      const reopened = await StockOmxConversationStore.open(base);
      retained = (await reopened.snapshot()).records.find(record => record.threadId === childThreadId)!;
    }
    return {
      effectPhase: retained.forkEffect!.phase,
      ...(retained.forkEffect?.childThreadId === undefined ? {} : { childThreadId: retained.forkEffect.childThreadId }),
    };
  } finally {
    // remove only the exact disposable fixture
    await rm(root, { recursive: true, force: true });
  }
}

test('stock OMX terminal recovery retries only unissued forks and preserves exact or unknown effects', async () => {
  await expect(recoveredFork('unissued')).resolves.toEqual({ effectPhase: 'intent' });
  await expect(recoveredFork('unknown')).resolves.toEqual({ effectPhase: 'armed' });
  await expect(recoveredFork('result')).resolves.toEqual({ effectPhase: 'result', childThreadId: secondThread });
}, 30_000);

// prove an exact disposable controller death releases the kernel writer lock
test('stock OMX writer lock recovers after an exact crashed controller', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-kernel-lock-')));
  const store = await StockOmxConversationStore.create(base);
  const lockPath = join(base, '.stock-omx-conversations.lock');
  const child = spawn('/usr/bin/python3', ['-c', 'import os,fcntl,sys; fd=os.open(sys.argv[1],os.O_CREAT|os.O_RDWR,0o600); fcntl.flock(fd,fcntl.LOCK_EX); print("ready",flush=True); sys.stdin.buffer.read()', lockPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = once(child, 'exit');
  try {
    const [ready] = await once(child.stdout!, 'data');
    expect(String(ready).trim()).toBe('ready');
    const replacement = await StockOmxConversationStore.open(base);
    await expect(replacement.prepareNew({ expectedRevision: 0 })).rejects.toThrow('writer is unresolved');
    // only the just-created test child may be terminated
    expect(child.kill('SIGKILL')).toBe(true);
    await closed;
    const prepared = await replacement.prepareNew({ expectedRevision: 0 });
    expect(prepared.revision).toBe(1);
    expect(prepared.record.phase).toBe('prepared');
    expect((await lstat(lockPath)).isFile()).toBe(true);
  } finally {
    // the test never scans or terminates another process
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await closed; }
    await rm(base, { recursive: true, force: true });
  }
});

// reclaim only unpublished transaction artifacts after an interrupted store write
test('stock OMX reconciles an unpublished snapshot and empty root under the recovered writer lock', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-unpublished-')));
  try {
    const store = await StockOmxConversationStore.create(base);
    const snapshot = join(base, '.stock-omx-conversations-2f7f4d7e-c92a-42db-8194-f0bc19a8c028.tmp');
    const orphan = join(base, 'stock-omx-roots', 'root-2f7f4d7e-c92a-42db-8194-f0bc19a8c028');
    const unrelated = join(base, 'unrelated.txt');
    await writeFile(snapshot, 'interrupted', { mode: 0o600 });
    await writeFile(unrelated, 'untouched', { mode: 0o600 });
    await mkdir(orphan, { mode: 0o700 });
    const result = await store.prepareNew({ expectedRevision: 0 });
    await expect(lstat(snapshot)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(orphan)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await lstat(unrelated)).isFile()).toBe(true);
    expect(await readdir(join(base, 'stock-omx-roots'))).toEqual([result.record.rootId]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// refuse unknown root contents rather than inferring authority to remove a writer's files
test('stock OMX preserves a nonempty unrecorded root and refuses a new writer', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'rac-stock-unresolved-')));
  try {
    const store = await StockOmxConversationStore.create(base);
    const orphan = join(base, 'stock-omx-roots', 'root-2f7f4d7e-c92a-42db-8194-f0bc19a8c028');
    await mkdir(orphan, { mode: 0o700 });
    await writeFile(join(orphan, 'unknown'), 'preserve', { mode: 0o600 });
    await expect(store.prepareNew({ expectedRevision: 0 })).rejects.toThrow('unrecorded root is unresolved');
    expect(await readdir(orphan)).toEqual(['unknown']);
    expect((await store.snapshot()).revision).toBe(0);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
