import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { adhocScratchPlace } from '../src/places/places.js';
import type { StockOmxConversationRecord, StockOmxConversationStore } from '../src/transports/stock-omx-conversation-store.js';
import type { StockOmxLaunchAttempt, StockOmxLaunchAttemptSnapshot } from '../src/transports/stock-omx-launch-attempt.js';
import { StockOmxProvider, type StockOmxProviderDependencies } from '../src/transports/stock-omx-provider.js';
import { StructuredAgents, type HolderRef, type StructuredRecord } from '../src/transports/structured-agents.js';
import type { StructuredConnection } from '../src/transports/structured.js';
import { tempDir } from './helpers/codex-fixtures.js';

const agentId = 'test-stock-close';
const threadId = '019b0053-f4c5-7e19-8000-000000000003';
const rootId = 'root-019b0053-f4c5-4e19-8000-000000000001';
const reservationId = 'reservation-019b0053-f4c5-4e19-8000-000000000002';
const attemptId = 'attempt-019b0053-f4c5-4e19-8000-000000000010';
const proof = { kind: 'omx' as const, processLaunchGeneration: 'a'.repeat(64), contextClass: 'b'.repeat(64), processProofId: 'proof_123456789012345678901234', admittedAt: new Date(0).toISOString() };

// model a controller-owned cold resume interrupted before owner publication
async function fixture({ graceful, replaceClaimDuringEof = false }: { graceful: boolean; replaceClaimDuringEof?: boolean }) {
  const home = await realpath(await tempDir('rac-stock-prepared-close-'));
  const file = join(home, 'agents.json');
  const place = adhocScratchPlace(home);
  const rootPath = join(home, 'stock-omx-roots', rootId);
  const holderDirectory = join(home, 'holders');
  const endpoint = { schema: 'rac-stock-omx-holder-control/v1' as const, socket: join(holderDirectory, 'control.sock'), stateRoot: join(rootPath, '.omx', 'state'), generation: 'fixture-generation' };
  const identity = { device: '1', inode: '2', uid: 1000 };
  const attempt: StockOmxLaunchAttempt = {
    schema: 'rac-stock-omx-launch-attempt/v1', attemptId, agentId,
    claimId: 'claim-019b0053-f4c5-4e19-8000-000000000011',
    gateGeneration: 'gate-019b0053-f4c5-4e19-8000-000000000012',
    holderGeneration: endpoint.generation, endpoint,
    baseDirectory: join(home, 'attempts'), attemptDirectory: join(home, 'attempts', attemptId),
    baseIdentity: identity, holderDirectoryIdentity: identity, attemptIdentity: identity,
    armedIdentity: identity, controllerLockIdentity: identity,
  };
  const holder: HolderRef = { agentId, socket: join(holderDirectory, 'data.sock'), pane: '%42', tmuxSocket: '/fixture/tmux',
    host: true, pid: 101, startTime: '10', nativeProof: proof, stockOmxAttempt: attempt, stockOmxHolder: endpoint,
    stockOmx: { schema: 'rac-stock-omx-holder/v1', rootId, rootPath, reservationId, generation: 4 },
  };
  const directory = join(home, 'sessions', '2026', '12', '22');
  await mkdir(directory, { recursive: true });
  const rollout = join(directory, `rollout-2026-12-22T00-00-00-${threadId}.jsonl`);
  const history = `${JSON.stringify({ type: 'session_meta', payload: { id: threadId, cwd: home, originator: 'remote-agent-console', source: 'vscode' } })}\n`;
  await writeFile(rollout, history);
  const source: StructuredRecord = { id: agentId, kind: 'omx', home, placeId: place.id, lifecycle: 'exited',
    origin: 'operator', sandboxed: false, launchedAt: 1, processGeneration: 2, conversationId: threadId };
  await writeFile(file, JSON.stringify([source]));
  // preserve one previously retired owner in the synthetic routing snapshot
  const lineage = [{ recordGeneration: 2 }] as StockOmxConversationRecord['archivedOwners'];
  const prepared: StockOmxConversationRecord = { schema: 'rac-stock-omx-conversation/v1', rootId, rootPath, rootIdentity: identity,
    reservationId, threadId, phase: 'prepared', operation: 'cold-resume', owner: null, forkSource: null, archivedOwners: lineage,
    generation: 4, claimedBy: attempt.claimId, launchAttempt: attempt };
  let record = prepared;
  let revision = 7;
  let wrapperAlive = true;
  let controllerHeld = true;
  let proved = graceful;
  // emulate exact durable settlement after the independently observed terminal proof
  const settlePreparedAttempt = vi.fn(async (input: Parameters<StockOmxConversationStore['settlePreparedAttempt']>[0]) => {
    expect(input).toMatchObject({ reservationId, expectedGeneration: 4, expectedRevision: revision, claimId: attempt.claimId, observed: { attempt } });
    expect(wrapperAlive).toBe(false);
    const { claimedBy: _claim, launchAttempt: _attempt, ...retained } = record;
    record = { ...retained, generation: 5, retiredPreparations: [{ attempt, basis: 'contained-exit' }] };
    return { record, revision: ++revision };
  });
  // graceful eof can be unavailable after the prepared native client disconnects
  const close = vi.fn(async (selected: HolderRef, root: StockOmxConversationRecord) => {
    expect(selected).toEqual(holder);
    expect(root).toEqual(prepared);
    // model lifecycle.close releasing its in-memory claim in finally
    controllerHeld = false;
    // emulate a concurrent generation advance after the original root snapshot
    if (replaceClaimDuringEof) record = { ...record, generation: 5 };
    if (!graceful) throw new Error('Stock OMX owner retirement is unproved');
    wrapperAlive = false;
  });
  // exact contained evidence is distinct from losing the data protocol
  const recoverPrepared = vi.fn(async (root: StockOmxConversationRecord, workspace: string, selected?: HolderRef) => {
    expect(root).toEqual(prepared);
    expect(workspace).toBe(home);
    expect(selected).toEqual(holder);
    expect(controllerHeld).toBe(false);
    // no row removal is allowed until the host can prove the wrapper terminal
    expect(JSON.parse(await readFile(file, 'utf8'))).toHaveLength(1);
    if (!proved) return undefined;
    wrapperAlive = false;
    return { attempt, gate: 'started', namespaceInitState: 'absent', monitorState: 'absent' } as StockOmxLaunchAttemptSnapshot;
  });
  const releaseAttempt = vi.fn(async (released: StockOmxLaunchAttempt) => {
    expect(released).toEqual(attempt);
    controllerHeld = false;
  });
  const provider = new StockOmxProvider({ containedLaunches: true, store: {
    snapshot: async () => ({ records: [record], revision }), settlePreparedAttempt
  }, lifecycle: { close, recoverPrepared, releaseAttempt } } as unknown as StockOmxProviderDependencies);
  const entered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const connection: StructuredConnection = {
    // no ordinary prompt may reach the provisional client
    deliver: async () => 'refused', newConversation: async () => false,
    renameConversation: async () => false, compact: async () => 'unavailable', models: async () => [],
    setModel: async () => false, steer: async () => false, cancel: async () => undefined, answer: async () => false, close: vi.fn()
  };
  const agents = new StructuredAgents({
    stockOmxStartup: true,
    // read the same exact history target through structured resume validation
    conversationEnvironment: () => ({ CODEX_HOME: home }),
    // delegate preflight and stop through the production routing provider
    preflightStockOmxResume: (conversation, owner) => provider.preflightResume(conversation, owner),
    admitNative: async () => proof,
    stop: (selected, agent) => provider.stop(selected, agent.home),
    // stage the exact holder before its protocol emits an unsuccessful bootstrap exit
    start: async (launch, emit) => {
      entered.resolve();
      await proceed.promise;
      expect(await launch.stageStockOmxHolder?.(holder)).toBe(true);
      emit({ type: 'exited' });
      return { holder, connection };
    },
    // no reconnection or raw terminal handling can authorize retirement
    attach: async () => undefined, stderr: async () => undefined
  }, { file });
  // resolve the same checkout without a live host service
  agents.usePlaces(async id => id === place.id ? place : undefined);
  return { agents, file, home, holder, rollout, history, lineage, prepared, provider, close, releaseAttempt, recoverPrepared, settlePreparedAttempt,
    entered: entered.promise, proceed: proceed.resolve, isAlive: () => wrapperAlive, view: () => record,
    proveTerminal: () => { proved = true; } };
}

// close refuses pending startup and after failure waits for independently proved retirement
test.each([true, false])('explicit close settles the failed prepared OMX holder (graceful=%s)', async graceful => {
  const f = await fixture({ graceful });
  const resuming = f.agents.resume(agentId);
  await Promise.race([f.entered, resuming]);
  try {
    expect((await f.agents.agent(agentId))?.structured?.lifecycle).toBe('starting');
    expect(await f.agents.close(agentId, { operator: true })).toBe(false);
    expect(f.close).not.toHaveBeenCalled();
    expect(f.recoverPrepared).not.toHaveBeenCalled();
  } finally { f.proceed(); }
  await expect(resuming).resolves.toBe(false);
  expect((await f.agents.agent(agentId))?.structured?.lifecycle).toBe('exited');
  expect(f.isAlive()).toBe(true);
  const [before] = JSON.parse(await readFile(f.file, 'utf8'));
  expect(before).toMatchObject({ conversationId: threadId, stockOmxIntent: { operation: 'resume', conversation: threadId }, holder: { stockOmxAttempt: f.prepared.launchAttempt } });
  // ambiguous host retirement must preserve the same row and retry intent
  if (!graceful) {
    await expect(f.agents.close(agentId, { operator: true })).rejects.toThrow();
    expect(f.isAlive()).toBe(true);
    expect(JSON.parse(await readFile(f.file, 'utf8'))).toEqual([before]);
    expect(f.settlePreparedAttempt).not.toHaveBeenCalled();
    f.proveTerminal();
  }
  await expect(f.agents.close(agentId, { operator: true })).resolves.toBe(true);
  expect(f.isAlive()).toBe(false);
  expect(f.settlePreparedAttempt).toHaveBeenCalledOnce();
  expect(JSON.parse(await readFile(f.file, 'utf8'))).toEqual([]);
  expect(f.view()).toMatchObject({ phase: 'prepared', operation: 'cold-resume', threadId, archivedOwners: f.lineage });
  expect(f.view().claimedBy).toBeUndefined();
  expect(f.view().launchAttempt).toBeUndefined();
  expect(await readFile(f.rollout, 'utf8')).toBe(f.history);
  await expect(f.provider.preflightResume(threadId)).resolves.toBeUndefined();
  // a subsequent RAC write retry must reuse only the exact archived attempt
  const gracefulCalls = f.close.mock.calls.length;
  await expect(f.provider.stop(f.holder, f.home)).resolves.toBeUndefined();
  expect(f.close).toHaveBeenCalledTimes(gracefulCalls);
  expect(f.settlePreparedAttempt).toHaveBeenCalledOnce();
  await expect(f.provider.stop({ ...f.holder, agentId: 'different-actor' }, f.home)).rejects.toThrow();
  expect(f.close).toHaveBeenCalledTimes(gracefulCalls);
});

// do not send recovered host actions after the selected claim advances during graceful eof
test('retirement refuses a prepared generation changed during close', async () => {
  const f = await fixture({ graceful: false, replaceClaimDuringEof: true });
  // use the direct provider boundary to isolate the registry race
  await expect(f.provider.stop(f.holder, f.home)).rejects.toThrow();
  expect(f.close).toHaveBeenCalledOnce();
  expect(f.recoverPrepared).not.toHaveBeenCalled();
  expect(f.settlePreparedAttempt).not.toHaveBeenCalled();
  expect(f.isAlive()).toBe(true);
});
