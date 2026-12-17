import { createHash, createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { open, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compileCodexConductorPolicy } from '../src/adapters/codex-conductor-policy.js';
import { openCodexConductorActorSchedule } from '../src/transports/codex-conductor-actor-schedule.js';
import type { CodexConductorAdmissionSnapshot } from '../src/transports/codex-conductor-admission-head.js';
import type { CodexConductorRoleSidecarPort } from '../src/transports/codex-conductor-agent.js';
import { codexCompactionAbandonedTransition, parseCodexConductorCompactionDocument } from '../src/transports/codex-conductor-compaction.js';
import { createCodexConductorCompactionCoordinator, isCodexConductorCompactionBoundaryProof,
  type CodexConductorCompactionBoundaryProof } from '../src/transports/codex-conductor-compaction-coordinator.js';
import { codexConductorContextSource, codexConductorRefreshRequest } from '../src/transports/codex-conductor-context.js';
import type { CodexConductorHostBootstrapBinding } from '../src/transports/codex-conductor-host-bootstrap.js';
import { readCodexConductorAbandonedCompaction } from '../src/transports/codex-conductor-host-helper.js';
import { codexConductorHistoricalSource } from '../src/transports/codex-conductor-history.js';
import type { CodexConductorHolderRef } from '../src/transports/codex-conductor-provider-contract.js';
import type { CodexConductorCachedPolicyReadback } from '../src/transports/codex-conductor-readback.js';
import { codexConductorRuntimeNativeSnapshotDigest, codexConductorRuntimeScope, publishCodexConductorRuntimeActivation,
  readCodexConductorRuntimeActivation, readCodexConductorRuntimeCompactionBoundary,
  readCodexConductorRuntimeCredentialGeneration, type CodexConductorRuntimeActivation } from '../src/transports/codex-conductor-runtime-receipts.js';
import type { CodexConductorSidecarResult } from '../src/transports/codex-conductor-sidecar-control.js';
import { createCodexConductorWatchProvider, type CodexConductorWatchOwner } from '../src/transports/codex-conductor-watch-provider.js';
import type { CodexCommandWatchReader } from '../src/watches/codex-command.js';

const fixtureProofs = vi.hoisted(() => new WeakSet<object>());
vi.mock('../src/transports/codex-conductor-readback.js', async load => {
  const actual = await load<typeof import('../src/transports/codex-conductor-readback.js')>();
  return { ...actual,
    // only the designated isolated fixture can substitute for the larger qualified cached verifier
    isCodexConductorCachedPolicyReadback: (value: object) => fixtureProofs.has(value) || actual.isCodexConductorCachedPolicyReadback(value),
    codexConductorCachedHandoffMetadata: (value: CodexConductorCachedPolicyReadback, model: string, effort: string) =>
      fixtureProofs.has(value) ? { id: model, contextWindow: 128_000, supportedReasoningEfforts: [{ reasoningEffort: effort }] }
        : actual.codexConductorCachedHandoffMetadata(value, model, effort),
  };
});

const roots: string[] = [];
const readers: CodexCommandWatchReader[] = [];
const a = 'a'.repeat(64);
const b = 'b'.repeat(64);
const c = 'c'.repeat(64);
const checkpoint = JSON.stringify({ version: 1, standingDecisions: ['Retain verified project scope'], openQuestions: [], currentWork: [],
  nextSteps: [], promises: [], watchIds: [], workerIds: [] });
const selected = { holderId: 'exact-holder', generation: 'native-generation', epoch: 3, threadId: 'exact-thread' };
const turn = { ...selected, turnId: 'compact-turn', turnSequence: 7 };
const request = { instructions: 'Keep project scope.', state: 'stale summary must not reach helper' };
const nativeRequestId = 'rac-conductor-3-11';
const compactLine = JSON.stringify({ id: nativeRequestId, method: 'thread/compact/start', params: { threadId: selected.threadId } });
const refresh = { threadId: selected.threadId, turnId: turn.turnId, sourceId: codexConductorContextSource, windowId: 'fresh-window' } as const;

// remove only the fixture-owned directory trees after tests complete
afterEach(async () => {
  // close only fixture read subscriptions before cleaning their isolated state
  for (const reader of readers.splice(0)) reader.channel.close();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

// hash exact test-only native and journal bytes
function sha(value: string): string { return createHash('sha256').update(value).digest('hex'); }

// use actual permission and inode coordinates for all fixture-private state
async function directory(path: string) {
  await mkdir(path, { mode: 0o700 });
  const stat = await lstat(path, { bigint: true });
  return { path, uid: Number(stat.uid), device: String(stat.dev), inode: String(stat.ino) };
}

// drive the parent against a modeled authenticated actor and actual fsynced journals
async function fixture(scenario: 'positive' | 'unarmed' | 'unreleased' | 'forged-artifact' | 'rotates' | 'no-effect' | 'abandoned' = 'positive') {
  const root = await mkdtemp('/tmp/rac-compaction-coordinator-');
  roots.push(root);
  const [compaction, sidecars, credential, ownerDir] = await Promise.all(['compaction', 'sidecars', 'credentials', 'owner'].map(name => directory(join(root, name))));
  await writeFile(join(credential!.path, 'auth.json'), '{}', { mode: 0o600, flag: 'wx' });
  const cloud = { kind: 'verified-empty' as const, sourceSha256: c };
  const binding = { descriptorSha256: a, descriptor: {
    scope: { instanceId: 'fixture-instance', ownerAgentId: 'owner-agent', placeId: 'place:/fixture', projectId: 'project',
      holderId: selected.holderId, generation: selected.generation },
    containment: { cwd: { path: root }, credentialDirectory: credential, config: { sha256: a }, requirements: { sha256: b } },
    selection: { kind: 'start', model: 'model-selected', modelProvider: 'openai', developerInstructions: 'fixture' },
    qualification: { evidenceSha256: c, policySha256: a, accountDigest: b, catalogSha256: c, externalPolicySources: { packagedPolicySha256: a, cloud } },
    approvedCatalog: [], roleLaunch: { model: 'model-selected', effort: 'high' },
  } } as unknown as CodexConductorHostBootstrapBinding;
  const rac = { pid: 18, startTime: '10', bootId: '12345678-1234-1234-1234-123456789abc' };
  const physical = { owner: { ...rac, pid: 19 }, native: { ...rac, pid: 20 }, endpoint: { device: '1', inode: '2' }, mountsSha256: c };
  const holder = { holderId: selected.holderId, generation: selected.generation, descriptorSha256: a, host: physical.owner,
    native: physical.native, endpoint: { ...physical.endpoint, path: join(root, 'fixture.sock') } } as CodexConductorHolderRef;
  const store = { directory: sidecars!, key: Buffer.alloc(32, 77), scope: codexConductorRuntimeScope(binding, 'fixture-instance') };
  const allocation = join(root, 'watch-allocation');
  const cwd = join(root, 'work');
  const operatorHome = join(root, 'operator');
  const roleHomeSource = join(allocation, 'home');
  const tempDirectorySource = join(allocation, 'tmp');
  await mkdir(allocation, { mode: 0o700 });
  await Promise.all([cwd, operatorHome, roleHomeSource, tempDirectorySource].map(directory));
  const policy = compileCodexConductorPolicy({ allowWrite: [], denyWrite: [], denyRead: [], allowedDomains: [], deniedDomains: ['*'], env: [] }, {
    cwd, operatorHome, roleHome: '/role/home', tempDirectory: '/role/tmp', privatePaths: [allocation],
    namespaceStorage: { roleHomeSource, tempDirectorySource }, protectedRoots: [], readOnlyPaths: [], commandEnvironment: {},
  });
  const origin = { holderGeneration: 'watch-holder', stdoutOrigin: 'watch-stdout' };
  const opened = { binding: { ownerAgentId: store.scope.ownerAgentId, ownerBirth: store.scope.generation, placeId: store.scope.placeId,
    cwd, policyGeneration: store.scope.policySha256, watchId: 'watch-test', watchBirth: randomUUID() }, origin };
  // observe only the actual protected fixture credential generation
  const credentialGeneration = (): string => readCodexConductorRuntimeCredentialGeneration({ ...store, directory: credential! })!;
  // mint fixture evidence for earlier independently qualified cached observations
  const checked = (): CodexConductorCachedPolicyReadback => {
    const value = { receiptSha256: a, windowId: 'initial-window', authGeneration: 'native-auth', mainContext: null, models: [],
      nativeSnapshot: { schema: 'rac-codex-conductor-native-continuity/v1', threadId: selected.threadId, profile: 'rac-conductor',
        accountDigest: b, policySha256: a, catalogSha256: c, configSha256: a, requirementsSha256: b, effectivePolicySha256: a,
        packagedPolicySha256: a, credentialGenerationSha256: credentialGeneration(), cloud: { ...cloud, accountDigest: b } } } as const;
    fixtureProofs.add(value);
    return value;
  };
  const initialProof = checked();
  const journalPath = join(compaction!.path, 'compaction.json');
  const journalOptions = { ...store, directory: compaction!, threadId: selected.threadId };
  const ownerOptions = { ...store, directory: ownerDir! };
  // inspect actual persisted transitions instead of allowing a fake status to fabricate journal state
  const doc = async () => parseCodexConductorCompactionDocument(JSON.parse(await readFile(journalPath, 'utf8')))!;
  let current = true;
  let cut = 13;
  let receiptSha256: string | undefined;
  let helperGeneration = initialProof.nativeSnapshot.credentialGenerationSha256;
  let boundary: CodexConductorCompactionBoundaryProof | undefined;
  let pendingWatchRead: Promise<void> | undefined;
  let exchanging = false;
  const wire: string[] = [];
  // mock the real port's single outstanding exchange and fail deterministically on interleaving
  const exchange = async <T>(call: () => Promise<T>): Promise<T> => {
    if (exchanging) throw new Error('fixture sidecar exchange already outstanding');
    exchanging = true;
    try { return await call(); }
    finally { exchanging = false; }
  };
  // publish only fixture-owned private artifacts with their actual per-inode authentication
  const save = async (kind: 'result' | 'no-effect' | 'attempt', selector: string, row: object) => {
    const path = join(sidecars!.path, `helper-${kind}-${selector}.json`);
    const file = await open(path, 'wx', 0o600);
    try {
      const info = await file.stat({ bigint: true });
      const key = scenario === 'forged-artifact' ? Buffer.alloc(32) : store.key;
      const mac = createHmac('sha256', key).update(`rac-conductor/private-helper/${kind}/v1\0`)
        .update(JSON.stringify([store.directory, store.scope, String(info.dev), String(info.ino), row])).digest('hex');
      await file.writeFile(JSON.stringify({ row, mac }) + '\n');
      await file.sync();
    } finally { await file.close(); }
    receiptSha256 = sha(JSON.stringify(row));
  };
  // the host test double will not accept an enqueue before the exact helper hold and source exist
  const send = vi.fn<CodexConductorRoleSidecarPort['send']>(async reservation => {
    wire.push('helper.begin');
    const held = (await doc()).active!;
    const selector = reservation.frame.requestSha256;
    expect(held.phase).toBe('held');
    expect(held.operationId).toBe(reservation.frame.operationId);
    expect(held.before.cursor).toBe(13);
    const request = JSON.parse(await readFile(join(sidecars!.path, `helper-request-${selector}.json`), 'utf8')).row;
    expect(request).toEqual({ operationId: held.operationId, threadId: selected.threadId, epoch: selected.epoch, from: 10, cut: 13,
      operatorFocus: 'Keep project scope.' });
    // model one real inode replacement and require the successor callback before a ready result
    if (scenario === 'rotates') {
      const replacement = join(credential!.path, 'next-auth.json');
      await writeFile(replacement, '{"rotated":true}', { mode: 0o600, flag: 'wx' });
      await rename(replacement, join(credential!.path, 'auth.json'));
    }
    const common = { operationId: held.operationId, requestSha256: selector, threadId: selected.threadId, holder: held.holder,
      before: held.before, helperRetiredSha256: a };
    // disconnection leaves the actual hold and the exact owning helper attempt, not a status response
    if (scenario === 'abandoned') {
      await save('attempt', held.operationId, { operationId: held.operationId, requestSha256: selector,
        historyDigest: held.source.historyDigest, inputDigest: held.source.inputDigest });
      return { kind: 'unknown' };
    }
    if (scenario === 'no-effect') await save('no-effect', selector, { kind: 'no-main-effect', ...common, requestDigest: null, neverReleased: true });
    else await save('result', selector, { kind: 'ready', ...common, inputSha256: held.source.inputDigest, historicalSha256: sha(checkpoint),
      historicalJson: checkpoint, model: 'model-selected', effort: 'high', accountDigest: b, credentialGenerationSha256: credentialGeneration() });
    return { kind: 'accepted' };
  });
  // separate positive ready, exact continuation acknowledgement and verified release receipts
  const read = vi.fn<CodexConductorRoleSidecarPort['read']>(async (_op, operationId, selector) => {
    expect(selector).toEqual(send.mock.calls[0]?.[0].frame.requestSha256);
    expect(operationId).toEqual(send.mock.calls[0]?.[0].frame.operationId);
    const journal = await doc();
    wire.push(`helper.status:${journal.active?.phase ?? journal.retained?.phase ?? 'inactive'}`);
    if (journal.active?.phase === 'held') {
      if (scenario === 'no-effect') return { kind: 'retired', receiptSha256 };
      return helperGeneration === credentialGeneration() ? { kind: 'ready', receiptSha256 } : { kind: 'running' };
    }
    if (journal.active?.phase === 'prepared') {
      expect(journal.active.request).toEqual({ id: nativeRequestId, digest: sha(compactLine) });
      return scenario === 'unarmed' ? { kind: 'ready', receiptSha256 } : { kind: 'running', receiptSha256 };
    }
    if (journal.active === null && journal.retained?.phase === 'applied') {
      return scenario === 'unreleased' ? { kind: 'running', receiptSha256 } : { kind: 'exited', receiptSha256 };
    }
    return { kind: 'unknown' };
  });
  const port: CodexConductorRoleSidecarPort = {
    position: () => ({ threadId: selected.threadId, epoch: selected.epoch, cut }),
    reserve: (op, operationId, requestSha256) => ({ epoch: selected.epoch, frame: { op, operationId, requestSha256, sequence: 1 } }),
    cancel: vi.fn(),
    send: reservation => exchange(() => send(reservation)),
    // drive actual parent Watch calls and helper status through the same modeled transport
    read: (op, operationId, selector, page) => exchange(async (): Promise<CodexConductorSidecarResult> => {
      // verify the local Watch provider sent its fixed private selector instead of a caller-selected body
      if (op === 'watch.read' && page !== undefined) {
        expect(JSON.parse(await readFile(join(sidecars!.path, `request-${selector}.json`), 'utf8')).row.op).toBe(op);
        const { from } = page;
        wire.push(`watch.read:${from}`);
        await pendingWatchRead;
        return { kind: 'page', origin, from, first: 4, next: from + 1, end: from + 1, terminal: from === 5,
          gap: false, lines: [{ index: from, line: `line:${from}` }] };
      }
      if (op === 'watch.status') { wire.push('watch.status'); return { kind: 'running', origin }; }
      return await read(op, operationId, selector, page);
    }),
  };
  const actor: CodexConductorWatchOwner = { store, port, current: () => current, grant: vi.fn(() => true), cwd, policy,
    schedule: openCodexConductorActorSchedule({ current: () => current }), revalidateContinuity: async () => true, continuityCurrent: () => true };
  const watch = createCodexConductorWatchProvider(id => id === store.scope.ownerAgentId ? actor : undefined);
  const refreshReadback = vi.fn(async (_reader, source) => {
    if (source === 'successor') {
      cut += 1;
      helperGeneration = credentialGeneration();
    }
    return checked();
  });
  const refreshBoundary = vi.fn((proof: CodexConductorCompactionBoundaryProof) => {
    expect(isCodexConductorCompactionBoundaryProof(proof)).toBe(true);
    expect(isCodexConductorCompactionBoundaryProof({ ...proof })).toBe(false);
    // read the actual writer's original ordered json rather than hashing a projected schema object
    const published = readCodexConductorRuntimeCompactionBoundary(journalOptions);
    expect(published?.digest).toBe(sha(readFileSync(journalPath, 'utf8')));
    expect(published?.document.active).toBeNull();
    boundary = proof;
    return true;
  });
  const options = { directory: compaction!, holder, binding, model: { model: 'model-selected', effort: 'high' },
    fresh: true, current: () => current, actor: () => actor, refreshReadback, refreshBoundary, recoverRetained: () => undefined };
  const coordinator = createCodexConductorCompactionCoordinator(options)!;
  await coordinator.prepare(initialProof, selected);
  // keep a deliberately non-projected minified byte order for the prior signed activation
  if (scenario === 'abandoned') {
    const { revision, ...other } = JSON.parse(readFileSync(journalPath, 'utf8'));
    await writeFile(journalPath, JSON.stringify({ revision, ...other }));
  }
  const originalBaseline = sha(readFileSync(journalPath, 'utf8'));
  // select the actual fixture's held-only signed witness without producing another helper request
  const abandon = async () => {
    const held = JSON.parse(await readFile(journalPath, 'utf8'));
    const { operationId, holder, before } = held.active;
    const selector = send.mock.calls[0]![0].frame.requestSha256;
    const proof = { operationId, holder, before, threadId: selected.threadId, requestDigest: null, neverReleased: true as const };
    const transition = codexCompactionAbandonedTransition(held, proof)!;
    expect(transition.baselineSha256).toBe(originalBaseline);
    const { document: _inactive, ...recovery } = transition;
    await save('no-effect', selector, { kind: 'no-main-effect', operationId, requestSha256: selector,
      threadId: selected.threadId, holder, before, helperRetiredSha256: a, requestDigest: null, neverReleased: true, recovery });
  };
  const source = { threadId: selected.threadId, epoch: selected.epoch, from: 10, cut, turns: [{
    id: 'last-turn', status: 'completed', items: [{ id: 'user-1', type: 'userMessage', content: [{ type: 'text', text: 'fixture only' }] }],
  }] };
  const reader = { source, cached: {}, read: vi.fn() };
  const prepare = () => coordinator.effects.prepareCompact!(selected, request, reader);
  // the actual journal writer is exercised while only its downstream Agent notifications are fixtures
  const execute = (prepared: object | undefined, badApplication = false) => {
    let events: Promise<void> | undefined;
    const writeExact = vi.fn((line: string): undefined => {
      expect(line).toBe(compactLine);
      wire.push('native.compact');
      events = new Promise<void>((resolve, reject) => {
        // model real asynchronous delivery even when the native write itself is synchronous
        queueMicrotask(() => {
          void (async () => {
            expect((await doc()).active?.phase).toBe('dispatch-unknown');
            coordinator.effects.observeLifecycle!(turn, { type: 'started', sequence: 15 });
            const restored = await coordinator.effects.restoration!(refresh, { id: 9, kind: 'request', method: codexConductorRefreshRequest, params: refresh });
            expect(restored.historicalContext?.value).toBe(checkpoint);
            const application = await coordinator.effects.applied!(selected, { ...refresh, requestId: 9, generation: restored.generation,
              liveDigest: b, historicalDigest: badApplication ? a : sha(checkpoint) }, 18);
            expect(application).toBe(!badApplication);
            coordinator.effects.observeLifecycle!(turn, { type: 'compacted', itemId: 'actual-compaction-item', sequence: 19 });
            coordinator.effects.observeLifecycle!(turn, { type: 'terminal', status: 'completed', sequence: 20 });
          })().then(resolve, reject);
        });
      });
      return undefined;
    });
    const result = coordinator.effects.compact!({ ...selected, request, nativeRequestId, line: compactLine, response: Promise.resolve({}),
      writeExact, prepared, source });
    return { result, writeExact, wait: () => events };
  };
  // model the parent verifier with an actual signed receipt and actual independently pinned inactive journal
  const recovery = () => {
    const activation: CodexConductorRuntimeActivation = { rac, holder: physical, lease: { epoch: selected.epoch, cut: 10 },
      headRevision: 11, nativeSnapshot: initialProof.nativeSnapshot, nativeSnapshotDigest: codexConductorRuntimeNativeSnapshotDigest(initialProof.nativeSnapshot),
      originSelectionReceiptSha256: a, selectionReceiptSha256: b, intentRevision: 3,
      intentEpochDigest: Buffer.alloc(32, 25).toString('base64url'), answerCutDigest: c, policyExternal: 'verified',
      compactionBaselineDigest: scenario === 'abandoned' ? originalBaseline : readCodexConductorRuntimeCompactionBoundary(journalOptions)?.digest ?? null };
    expect(activation.compactionBaselineDigest).not.toBeNull();
    // the resumed fixture cut has an actual previous start rather than inventing its genesis epoch
    expect(publishCodexConductorRuntimeActivation({ ...ownerOptions, row: { ...activation,
      lease: { epoch: 1, cut: 0 }, headRevision: 1, intentRevision: 1, originSelectionReceiptSha256: null, selectionReceiptSha256: a } })).toBe(true);
    expect(publishCodexConductorRuntimeActivation({ ...ownerOptions, row: activation })).toBe(true);
    const next = { ...selected, epoch: selected.epoch + 1 };
    const head: CodexConductorAdmissionSnapshot = { scope: store.scope, holder: physical, rac: { ...rac, pid: 21 },
      selected: { threadId: selected.threadId, receiptSha256: a }, revision: 12, lease: { epoch: next.epoch, cut: 13 }, phase: 'effects-released',
      controller: 'observer', grants: [], requestGrantHigh: 0, nativeSettlementFrame: 20, settledCallbacks: null, sidecarGrants: [], sidecarRequestHigh: 0 };
    const recoverRetained = () => {
      const previous = readCodexConductorRuntimeActivation({ ...ownerOptions, rac, holder: physical, lease: activation.lease, headRevision: 11 });
      const current = readCodexConductorRuntimeCompactionBoundary(journalOptions);
      // use production HMAC and raw journal verification to bridge only an exact abandoned-helper delta
      if (scenario === 'abandoned' && previous?.compactionBaselineDigest != null) {
        const proof = readCodexConductorAbandonedCompaction({ store, compaction: compaction!, threadId: selected.threadId,
          priorEpoch: previous.lease.epoch, baselineSha256: previous.compactionBaselineDigest });
        return proof === undefined ? undefined : { document: proof.document, activation: previous, head, abandonment: proof.recovery };
      }
      return previous !== undefined && current !== undefined && previous.compactionBaselineDigest === current.digest
        ? { document: current.document, activation: previous, head } : undefined;
    };
    return { next, recoverRetained };
  };
  return { coordinator, doc, prepare, execute, send, read, refreshReadback, refreshBoundary, boundary: () => boundary, recovery, journalPath,
    revoke: () => { current = false; actor.schedule.close(); }, options, initialProof, directory: compaction!, actor, reader, watch, opened, wire, abandon,
    // pause only the fixture's actual occupied read exchange
    pauseWatch(pending: Promise<void>) { pendingWatchRead = pending; } };
}

describe('parent compaction coordinator', () => {
  // one real parent Watch read and the whole pre-N helper transaction take turns on the same port
  it('queues an occupied watch before the hold and defers the next read through native arm and final release', async () => {
    const sample = await fixture();
    let finishWatch!: () => void;
    sample.pauseWatch(new Promise(resolve => { finishWatch = resolve; }));
    const watching = sample.watch.connect(sample.opened, 4);
    await vi.waitFor(() => expect(sample.wire).toEqual(['watch.read:4']));
    const preparing = sample.prepare();
    expect((await sample.doc()).active).toBeNull();
    expect(sample.send).not.toHaveBeenCalled();
    // the original page finishes without retiring the watch or changing its stdout cursor
    finishWatch();
    const reader = (await watching)!;
    readers.push(reader);
    const line = vi.fn();
    reader.channel.onLine(line);
    const prepared = await preparing;
    expect(prepared).toBeDefined();
    const status = sample.watch.status(sample.opened);
    expect(sample.wire).toEqual(['watch.read:4', 'helper.begin', 'helper.status:held']);
    const execution = sample.execute(prepared);
    expect(await execution.result).toBe(true);
    await execution.wait();
    expect(await status).toEqual({ kind: 'active', opened: sample.opened });
    await vi.waitFor(() => expect(line.mock.calls).toEqual([['line:4'], ['line:5']]));
    expect(sample.wire).toEqual(['watch.read:4', 'helper.begin', 'helper.status:held', 'helper.status:prepared', 'native.compact',
      'helper.status:applied', 'watch.status', 'watch.read:5']);
  });

  // require all three native barrier facts and the final physical release, not an accepted helper enqueue
  it('holds before helper release, prepares exact N, and settles only after applied and actual terminal', async () => {
    const sample = await fixture();
    const prepared = await sample.prepare();
    expect(prepared).toBeDefined();
    expect((await sample.doc()).active?.phase).toBe('held');
    const execution = sample.execute(prepared);
    expect(await execution.result).toBe(true);
    await execution.wait();
    expect(execution.writeExact).toHaveBeenCalledTimes(1);
    const document = await sample.doc();
    expect(document.active).toBeNull();
    expect(document.retained?.phase).toBe('applied');
    expect(document.retained?.completion).toMatchObject({ threadId: selected.threadId, compactTurnId: turn.turnId,
      compactionItemId: 'actual-compaction-item', terminal: 'completed' });
    expect(sample.boundary()).toMatchObject({ phase: 'applied', threadId: selected.threadId, checkpointDigest: sha(checkpoint) });
    expect(isCodexConductorCompactionBoundaryProof(sample.boundary())).toBe(false);
    expect(sample.send).toHaveBeenCalledTimes(1);
    // an ordinary inline refresh retains historical data without letting it become current application instructions
    expect(await sample.coordinator.effects.restoration!({ ...refresh, turnId: 'ordinary-inline-turn' },
      { id: 10, kind: 'request', method: codexConductorRefreshRequest, params: refresh })).toEqual({
      historicalContext: { kind: 'untrusted', value: checkpoint },
    });
  });

  // artifact or continuation mismatches never produce another helper or a native N write
  it('rejects a forged ready artifact and a positive-ready reply without an armed proof', async () => {
    const forged = await fixture('forged-artifact');
    expect(await forged.prepare()).toBeUndefined();
    expect((await forged.doc()).active?.phase).toBe('held');
    expect(forged.send).toHaveBeenCalledTimes(1);
    const unarmed = await fixture('unarmed');
    const prepared = await unarmed.prepare();
    expect(prepared).toBeDefined();
    const execution = unarmed.execute(prepared);
    expect(await execution.result).toBe(false);
    expect(execution.writeExact).not.toHaveBeenCalled();
    expect((await unarmed.doc()).active?.phase).toBe('prepared');
  });

  // a stale digest or a disk-only apply cannot be normalized to successful release
  it('holds on an invalid native applied observation or missing terminal release marker', async () => {
    const bad = await fixture();
    const invalid = bad.execute(await bad.prepare(), true);
    expect(await invalid.result).toBe(false);
    await invalid.wait();
    expect((await bad.doc()).active?.phase).toBe('dispatch-unknown');
    expect(bad.refreshBoundary).not.toHaveBeenCalled();
    const unreleased = await fixture('unreleased');
    const pending = unreleased.execute(await unreleased.prepare());
    const watch = unreleased.watch.status(unreleased.opened);
    expect(await pending.result).toBe(false);
    await pending.wait();
    expect((await unreleased.doc()).retained?.phase).toBe('applied');
    expect(unreleased.refreshBoundary).not.toHaveBeenCalled();
    expect(unreleased.wire).not.toContain('watch.status');
    // owned controller closure cancels the local wait without manufacturing a native retirement
    unreleased.revoke();
    expect(await watch).toEqual({ kind: 'unknown' });
  });

  // only a measured auth inode change schedules a native successor read before N exists
  it('rebinds one changed credential generation during the same held cut', async () => {
    const sample = await fixture('rotates');
    const execution = sample.execute(await sample.prepare());
    expect(await execution.result).toBe(true);
    await execution.wait();
    expect(sample.refreshReadback.mock.calls.map(([, purpose]) => purpose)).toEqual(['cut', 'successor']);
    expect((await sample.doc()).retained?.before.cursor).toBe(13);
  });

  // an exact no-main-effect proof retires the hold without compact dispatch or synthetic success
  it('retires only a positively released no-effect helper', async () => {
    const sample = await fixture('no-effect');
    expect(await sample.prepare()).toBeUndefined();
    expect((await sample.doc()).active).toBeNull();
    expect((await sample.doc()).retired).toMatchObject({ threadId: selected.threadId, requestDigest: null, neverReleased: true });
    expect(sample.boundary()).toMatchObject({ phase: 'never-released', checkpointDigest: null });
    expect(sample.send).toHaveBeenCalledTimes(1);
  });

  // reconnect before and after reconciliation without bypassing an unresolved native compact
  it('recovers a held helper only from its authenticated no-effect witness without replay', async () => {
    const sample = await fixture('abandoned');
    expect(await sample.prepare()).toBeUndefined();
    const held = await readFile(sample.journalPath, 'utf8');
    const { next, recoverRetained } = sample.recovery();
    const attach = () => createCodexConductorCompactionCoordinator({ ...sample.options, fresh: false, recoverRetained })!;
    await expect(attach().prepare(sample.initialProof, next)).rejects.toThrow();
    expect(await readFile(sample.journalPath, 'utf8')).toBe(held);
    await sample.abandon();
    await expect(attach().prepare(sample.initialProof, next)).resolves.toBeUndefined();
    expect((await sample.doc()).active).toBeNull();
    const reconciled = await readFile(sample.journalPath, 'utf8');
    // the prior signed activation remains unchanged across this simulated observer crash
    await expect(attach().prepare(sample.initialProof, next)).resolves.toBeUndefined();
    expect(await readFile(sample.journalPath, 'utf8')).toBe(reconciled);
    expect(sample.send).toHaveBeenCalledTimes(1);
    expect(sample.wire).toEqual(['helper.begin']);
  });

  // a real retained generation can survive an exact same-live observer without becoming a fresh authority
  it('continues the signed retained checkpoint after the same physical holder advances its controller epoch', async () => {
    const sample = await fixture();
    const execution = sample.execute(await sample.prepare());
    expect(await execution.result).toBe(true);
    await execution.wait();
    const { next, recoverRetained } = sample.recovery();
    const port: CodexConductorRoleSidecarPort = { ...sample.actor.port,
      position: () => ({ threadId: next.threadId, epoch: next.epoch, cut: 23 }),
      reserve: (op, operationId, requestSha256) => ({ epoch: next.epoch, frame: { op, operationId, requestSha256, sequence: 1 } }),
    };
    const actor = { ...sample.actor, grant: vi.fn(() => false), port };
    const attach = createCodexConductorCompactionCoordinator({ ...sample.options, fresh: false, recoverRetained, actor: () => actor })!;
    await expect(attach.prepare(sample.initialProof, next)).resolves.toBeUndefined();
    const inline = { ...refresh, turnId: 'inline-after-attach' };
    expect(await attach.effects.restoration!(inline, { id: 10, kind: 'request', method: codexConductorRefreshRequest, params: inline }))
      .toEqual({ historicalContext: { kind: 'untrusted', value: checkpoint } });
    // observing a checkpoint does not dispatch a new compact or replace the actual subsequent idle read
    const reader = { ...sample.reader, source: { ...sample.reader.source, epoch: next.epoch, from: 20, cut: 23, olderHistoryOmitted: true as const,
      turns: [...Array.from({ length: 255 }, (_, index) => ({ id: `older-${index}`, status: 'completed', items: [] })),
        { id: turn.turnId, status: 'completed', items: [{ id: 'actual-compaction-item', type: 'contextCompaction' }] }] } };
    expect(await attach.effects.prepareCompact!(next, request, reader)).toBeUndefined();
    expect(actor.grant).toHaveBeenCalledOnce();
    const omitted = codexConductorHistoricalSource({ ...reader.source, previousCheckpoint: checkpoint, operatorFocus: request.instructions });
    expect((await sample.doc()).active).toMatchObject({ phase: 'held', before: { cursor: 23, lastTurnId: turn.turnId, historyDigest: omitted.historyDigest },
      holder: { controllerEpoch: next.epoch }, source: { previousCheckpointDigest: sha(checkpoint), inputDigest: omitted.inputDigest } });
    expect(sample.send).toHaveBeenCalledTimes(1);
  });

  // the exact signed file, holder and observing epoch must still match when the journal lock is released
  it('refuses a replaced native birth, changed observer or reordered signed journal despite the same parsed content', async () => {
    const sample = await fixture();
    const execution = sample.execute(await sample.prepare());
    expect(await execution.result).toBe(true);
    await execution.wait();
    const { next, recoverRetained } = sample.recovery();
    const positive = recoverRetained()!;
    const replaced = createCodexConductorCompactionCoordinator({ ...sample.options, fresh: false,
      recoverRetained: () => ({ ...positive, head: { ...positive.head, holder: { ...positive.head.holder!,
        native: { ...positive.head.holder!.native, pid: 22 } } } }) })!;
    await expect(replaced.prepare(sample.initialProof, next)).rejects.toThrow('Conductor compaction unavailable');
    const observes = vi.fn().mockReturnValueOnce(positive).mockReturnValue({ ...positive, head: { ...positive.head, revision: 13 } });
    const drifted = createCodexConductorCompactionCoordinator({ ...sample.options, fresh: false, recoverRetained: observes })!;
    await expect(drifted.prepare(sample.initialProof, next)).rejects.toThrow('Conductor compaction unavailable');
    expect(observes).toHaveBeenCalledTimes(2);
    const raw = await readFile(sample.journalPath, 'utf8');
    const { revision, ...suffix } = JSON.parse(raw);
    // equivalent decoded data is not the originally signed byte sequence
    await writeFile(sample.journalPath, JSON.stringify({ revision, ...suffix }));
    expect(recoverRetained()).toBeUndefined();
    const changed = createCodexConductorCompactionCoordinator({ ...sample.options, fresh: false, recoverRetained })!;
    await expect(changed.prepare(sample.initialProof, next)).rejects.toThrow('Conductor compaction unavailable');
  });

  // missing state after reconnect is not an empty historical baseline
  it('refuses unproved cold or missing-journal attach instead of reinitializing', async () => {
    const sample = await fixture();
    const missing = await directory(join(sample.directory.path, 'missing'));
    const attach = createCodexConductorCompactionCoordinator({ ...sample.options, directory: missing, fresh: false })!;
    await expect(attach.prepare(sample.initialProof, selected)).rejects.toThrow('Conductor compaction unavailable');
    expect(await readdir(missing.path)).toEqual([]);
    const cold = createCodexConductorCompactionCoordinator(sample.options)!;
    await expect(cold.effects.restoration!({ ...refresh, turnId: null, reason: 'resume' },
      { id: 10, kind: 'request', method: codexConductorRefreshRequest, params: refresh })).rejects.toThrow('Conductor compaction unavailable');
  });
});
