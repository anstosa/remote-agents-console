import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { fstatSync, fsyncSync, renameSync } from 'node:fs';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexConductorIntentIndex, type CodexConductorIntentEpoch } from '../src/integrations/mcp/codex-conductor-intents.js';
import { codexConductorActivationSlot, type CodexConductorAdmissionScope, type CodexConductorAdmissionSnapshot } from '../src/transports/codex-conductor-admission-head.js';
import { bindCodexConductorHostBootstrapDescriptor } from '../src/transports/codex-conductor-host-bootstrap.js';
import { codexConductorCatalogFingerprint } from '../src/transports/codex-conductor-holder.js';
import { codexConductorRuntimeNativeSnapshotDigest, codexConductorRuntimeScope, publishCodexConductorRuntimeActivation, publishCodexConductorRuntimeCandidate,
  publishCodexConductorRuntimeRetirement, readCodexConductorRuntimeAbandonedObserver, readCodexConductorRuntimeActivation, readCodexConductorRuntimeCandidate,
  readCodexConductorRuntimeCompactionDigest, readCodexConductorRuntimeRetirement, selectCodexConductorRuntimeRetirement,
  verifyCodexConductorRuntimeIntentEpoch, verifyCodexConductorRuntimeNativeSnapshot, type CodexConductorRuntimeActivation } from '../src/transports/codex-conductor-runtime-receipts.js';

// inject exact fsync faults while preserving all actual filesystem operations and kernel locks
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, fsyncSync: vi.fn(actual.fsyncSync) };
});

const removed: string[] = [];
const key = Buffer.alloc(32, 23);
const scope: CodexConductorAdmissionScope = { instanceId: 'instance', ownerAgentId: 'agent', projectId: 'project', placeId: 'fixture:/place',
  holderId: 'holder', generation: 'generation', descriptorSha256: '1'.repeat(64), evidenceSha256: '2'.repeat(64), policySha256: '3'.repeat(64),
  accountDigest: '4'.repeat(64), catalogSha256: '5'.repeat(64), selectionSha256: '6'.repeat(64), selection: { method: 'thread/start' } };
// hash only the bounded fixture's authored journal bytes
const sha = (value: string): string => createHash('sha256').update(value).digest('hex');
const bootId = '12345678-1234-1234-1234-123456789abc';
const rac = { pid: 20, startTime: '210', bootId };
const holder = { owner: { ...rac, pid: 21 }, native: { ...rac, pid: 22 }, endpoint: { device: '4', inode: '5' }, mountsSha256: 'a'.repeat(64) };
const candidate = { rac, namespaces: { pid: 'pid:[1]', user: 'user:[1]', net: 'net:[1]', mnt: 'mnt:[1]' }, executable: { device: '4', inode:'6' } };

// pin the actual fixture directory instead of inventing ownership
async function location(path: string) {
  const seen = await lstat(path, { bigint: true });
  return { path, device: String(seen.dev), inode: String(seen.ino), uid: Number(seen.uid) };
}

// use only a new isolated test-owned scope and in-memory secret
async function fixture() {
  const root = await mkdtemp('/tmp/rac-runtime-receipts-');
  removed.push(root);
  const owner = join(root, 'owner');
  const intents = join(root, 'intents');
  const compaction = join(root, 'compaction');
  // no receipt or journal path is borrowed from live role storage
  for (const child of [owner, intents, compaction]) await mkdir(child, { mode: 0o700 });
  return { options: { key, scope, directory: await location(owner) },
    intentOptions: { key, scope, directory: await location(intents) },
    compactionOptions: { key, scope, directory: await location(compaction) } };
}

// model a bounded activation projection without claiming it is actual native evidence
function activation(epoch = 1): CodexConductorRuntimeActivation {
  const binding = { ownerAgentId: scope.ownerAgentId, placeId: scope.placeId, projectId: scope.projectId, holderId: scope.holderId,
    holderGeneration: scope.generation, controllerEpoch: epoch, threadId: 'thread' };
  const nativeSnapshot = { schema: 'rac-codex-conductor-native-continuity/v1' as const, threadId: binding.threadId,
    profile: 'rac-conductor' as const, accountDigest: scope.accountDigest, policySha256: scope.policySha256, catalogSha256: scope.catalogSha256,
    configSha256: '7'.repeat(64), requirementsSha256: '8'.repeat(64), effectivePolicySha256: scope.policySha256, packagedPolicySha256: '9'.repeat(64), credentialGenerationSha256: 'a'.repeat(64),
    cloud: { kind: 'verified-empty' as const, accountDigest: scope.accountDigest, sourceSha256: 'a'.repeat(64) } };
  return { rac, holder, lease: { epoch, cut: epoch === 1 ? 0 : 2 }, headRevision: epoch + 3,
    originSelectionReceiptSha256: epoch === 1 ? null : 'b'.repeat(64),
    nativeSnapshotDigest: codexConductorRuntimeNativeSnapshotDigest(nativeSnapshot), nativeSnapshot,
    selectionReceiptSha256: (epoch === 1 ? 'b' : 'c').repeat(64), intentRevision: epoch,
    intentEpochDigest: createHash('sha256').update(JSON.stringify(binding)).digest('base64url'),
    answerCutDigest: 'd'.repeat(64), compactionBaselineDigest: null, policyExternal: 'verified' };
}

// provide one exact current head selector for terminal receipt tests
function terminalHead() {
  const head: CodexConductorAdmissionSnapshot = { rac, holder, scope, revision: 9, phase: 'retiring', lease: { epoch: 1, cut: 0 },
    controller: 'detached', selected: { threadId: 'thread', receiptSha256: 'a'.repeat(64) }, grants: [], requestGrantHigh: 0,
    nativeSettlementFrame: 1, settledCallbacks: null, sidecarGrants: [], sidecarRequestHigh: 0, activeAnchor: null, bootProposal: null };
  return { head, row: { rac, holder, headRevision: head.revision, nonce: 'a'.repeat(64) } };
}

// bind synthetic source fingerprints through the same strict bootstrap descriptor used in production
function nativeBinding() {
  const { ownerAgentId, projectId, placeId, holderId, generation, instanceId,
    evidenceSha256, policySha256, accountDigest } = scope;
  const directory = { device: '7', inode: '8', uid: process.getuid!() };
  const file = { device: '9', inode: '10', sha256: '0'.repeat(64) };
  return bindCodexConductorHostBootstrapDescriptor({
    schema: 'rac-codex-conductor-host-bootstrap/v1', scope: { ownerAgentId, projectId, placeId, holderId, generation, instanceId },
    holderDirectory: { ...directory, path: '/state/native' }, permitDirectory: { ...directory, path: '/state/answers' },
    containment: { program: { ...file, path: '/program' }, config: { ...file, sha256: '7'.repeat(64), path: '/state/inputs/config.toml' },
      requirements: { ...file, sha256: '8'.repeat(64), path: '/state/inputs/requirements.toml' },
      egress: { ...file, path: '/state/inputs/egress.json' }, cwd: { ...directory, path: '/work' },
      homeSource: { ...directory, path: '/state/home' }, tempSource: { ...directory, path: '/state/temp' },
      readOnlyPaths: [], hiddenPaths: [], network: 'host-managed-provider' },
    qualification: { evidenceSha256, policySha256, accountDigest, catalogSha256: codexConductorCatalogFingerprint([]),
      externalPolicySources: { packagedPolicySha256: '9'.repeat(64), cloud: { kind: 'verified-empty', sourceSha256: 'a'.repeat(64) } } },
    selection: { kind: 'start', model: 'fixture-model', modelProvider: 'fixture', developerInstructions: 'Synthetic proof only' }, approvedCatalog: [],
  });
}

// remove only directories created by this test file
afterEach(async () => {
  // preserve shared workspace state and unrelated tests' fixtures
  for (const root of removed.splice(0)) await rm(root, { recursive: true, force: true });
});

describe('Codex Conductor private host runtime receipts', () => {
  // abandon arbitrary provisional epochs without overwriting the actual committed predecessor
  it.each([true, false])('uses two purpose-bound slots across observer loss (genesis confirmed=%s)', async genesisConfirmed => {
    const { options } = await fixture();
    const first = activation();
    const boot = { ...terminalHead().head, phase: 'boot-selection' as const, controller: 'active' as const,
      revision: first.headRevision, selected: null };
    expect(publishCodexConductorRuntimeActivation({ ...options, row: first, proposal: boot })).toBe(true);
    const bootProposal = { rac: first.rac, lease: first.lease, headRevision: first.headRevision };
    const activeAnchor = genesisConfirmed ? { rac, lease: first.lease, slot: 0 as const } : null;
    const observer = (row: CodexConductorRuntimeActivation): CodexConductorAdmissionSnapshot => ({
      ...terminalHead().head, phase: 'effects-released', controller: 'observer',
      revision: row.headRevision, lease: row.lease, selected: { threadId: 'thread', receiptSha256: first.selectionReceiptSha256 },
      activeAnchor, bootProposal,
    });
    const second = activation(2);
    const secondHead = observer(second);
    expect(codexConductorActivationSlot(secondHead)).toBe(1);
    expect(publishCodexConductorRuntimeActivation({ ...options, row: second, slot: 0, proposal: secondHead })).toBe(false);
    expect(publishCodexConductorRuntimeActivation({ ...options, row: second, slot: 1, proposal: secondHead })).toBe(true);
    expect(readCodexConductorRuntimeActivation({ ...options, ...first, slot: 0 })).toEqual(first);
    expect(readCodexConductorRuntimeActivation({ ...options, ...first, slot: 1 })).toBeUndefined();

    const third = activation(3);
    expect(publishCodexConductorRuntimeActivation({ ...options, row: third, slot: 1, proposal: observer(third) })).toBe(true);
    expect(publishCodexConductorRuntimeActivation({ ...options, row: second, slot: 1, proposal: secondHead })).toBe(false);
    expect(readCodexConductorRuntimeActivation({ ...options, ...first, slot: 0 })).toEqual(first);
    expect(readCodexConductorRuntimeActivation({ ...options, ...third, slot: 1 })).toEqual(third);
    const copied = await readFile(join(options.directory.path, 'activation-alternate.json'));
    await writeFile(join(options.directory.path, 'activation.json'), copied);
    expect(readCodexConductorRuntimeActivation({ ...options, ...third, slot: 0 })).toBeUndefined();
  });

  // same-epoch account observations cannot silently replace the selected effect or restoration cut
  it('refreshes only cached continuity while preserving the original committed journals', async () => {
    const { options } = await fixture();
    const first = activation();
    expect(publishCodexConductorRuntimeActivation({ ...options, row: first })).toBe(true);
    const nativeSnapshot = { ...first.nativeSnapshot, credentialGenerationSha256: 'f'.repeat(64) };
    const next = { ...first, headRevision: first.headRevision + 1, nativeSnapshot,
      nativeSnapshotDigest: codexConductorRuntimeNativeSnapshotDigest(nativeSnapshot) };
    const head = { ...terminalHead().head, phase: 'effects-released' as const, controller: 'active' as const,
      revision: next.headRevision, selected: { threadId: 'thread', receiptSha256: first.selectionReceiptSha256 } };
    expect(publishCodexConductorRuntimeActivation({ ...options, row: next })).toBe(false);
    expect(publishCodexConductorRuntimeActivation({ ...options, row: { ...next, compactionBaselineDigest: 'e'.repeat(64) }, readbackRefresh: head })).toBe(false);
    expect(publishCodexConductorRuntimeActivation({ ...options, row: { ...next, answerCutDigest: 'e'.repeat(64) }, readbackRefresh: head })).toBe(false);
    expect(publishCodexConductorRuntimeActivation({ ...options, row: next, readbackRefresh: head })).toBe(true);
    expect(readCodexConductorRuntimeActivation({ ...options, ...next })).toEqual(next);
  });

  // the trusted producer separately checks its live opaque proof before this data-only publication boundary
  it('updates an exact no-effect baseline without changing account, lease or committed effect journals', async () => {
    const { options, compactionOptions } = await fixture();
    const first = activation();
    expect(publishCodexConductorRuntimeActivation({ ...options, row: first })).toBe(true);
    const operationId = '11111111-1111-4111-8111-111111111111';
    const retired = { operationId, holder: { holderId: scope.holderId, generation: scope.generation, controllerEpoch: 1 },
      before: { revision: 3, cursor: 9, historyDigest: '2'.repeat(64), lastTurnId: null }, threadId: 'thread', requestDigest: null, neverReleased: true };
    const document = { version: 1, revision: 2, scope: { ownerAgentId: scope.ownerAgentId, placeId: scope.placeId,
      threadId: 'thread', accountDigest: scope.accountDigest, model: 'gpt', effort: 'high' }, active: null, retained: null, retired };
    await writeFile(join(compactionOptions.directory.path, 'compaction.json'), JSON.stringify(document), { mode: 0o600 });
    const baseline = readCodexConductorRuntimeCompactionDigest({ ...compactionOptions, threadId: 'thread' })!;
    const next = { ...first, headRevision: first.headRevision + 1, compactionBaselineDigest: baseline };
    const head = { ...terminalHead().head, phase: 'effects-released' as const, controller: 'active' as const,
      revision: next.headRevision, selected: { threadId: 'thread', receiptSha256: first.selectionReceiptSha256 } };
    const compactionRefresh = { head, directory: compactionOptions.directory, operationId, phase: 'never-released' as const, checkpointDigest: null };
    expect(publishCodexConductorRuntimeActivation({ ...options, row: next, compactionRefresh: { ...compactionRefresh, operationId: 'foreign' } })).toBe(false);
    expect(publishCodexConductorRuntimeActivation({ ...options, row: { ...next, intentRevision: 2 }, compactionRefresh })).toBe(false);
    expect(publishCodexConductorRuntimeActivation({ ...options, row: next, readbackRefresh: head, compactionRefresh })).toBe(false);
    expect(publishCodexConductorRuntimeActivation({ ...options, row: next, compactionRefresh })).toBe(true);
    expect(readCodexConductorRuntimeActivation({ ...options, ...next })).toEqual(next);
  });

  // keyed candidate freshness does not make a claimed process a kernel-proof holder
  it('holds signed candidate selectors in their exact role and owner-private location', async () => {
    const { options } = await fixture();
    expect(readCodexConductorRuntimeCandidate(options)).toBeUndefined();
    expect(publishCodexConductorRuntimeCandidate({ ...options, row: candidate })).toBe(true);
    expect(readCodexConductorRuntimeCandidate(options)).toEqual(candidate);
    expect(readCodexConductorRuntimeCandidate({ ...options, key: Buffer.alloc(32, 29) })).toBeUndefined();
    expect(readCodexConductorRuntimeCandidate({ ...options, scope: { ...scope, instanceId: 'foreign' } })).toBeUndefined();
    const row = { ...candidate, rac: { ...rac, pid: 23 } };
    expect(publishCodexConductorRuntimeCandidate({ ...options, row })).toBe(true);
    expect(readCodexConductorRuntimeCandidate(options)).toEqual(row);
    const candidateFile = join(options.directory.path, 'candidate.json');
    const encoded = await readFile(candidateFile, 'utf8');
    expect(encoded).not.toContain(key.toString('hex'));
    await chmod(candidateFile, 0o644);
    expect(readCodexConductorRuntimeCandidate(options)).toBeUndefined();
    expect(publishCodexConductorRuntimeCandidate({ ...options, row })).toBe(false);
    expect(await readFile(candidateFile, 'utf8')).toBe(encoded);
    await chmod(candidateFile, 0o600);
    await link(candidateFile, candidateFile + '.hardlink');
    expect(readCodexConductorRuntimeCandidate(options)).toBeUndefined();
    await rm(candidateFile + '.hardlink');
    await rename(candidateFile, candidateFile + '.real');
    await symlink(candidateFile + '.real', candidateFile);
    expect(readCodexConductorRuntimeCandidate(options)).toBeUndefined();
    expect(publishCodexConductorRuntimeCandidate({ ...options, row })).toBe(false);
  });

  // a new observer cannot resurrect an absent, stale or differently observed activation
  it('requires the exact latest physical activation and rejects signed regressions and drift', async () => {
    const { options } = await fixture();
    const first = activation();
    const second = activation(2);
    expect(publishCodexConductorRuntimeActivation({ ...options, row: second })).toBe(false);
    expect(publishCodexConductorRuntimeActivation({ ...options, row: { ...first, nativeSnapshotDigest: 'e'.repeat(64) } })).toBe(false);
    expect(publishCodexConductorRuntimeActivation({ ...options, row: first })).toBe(true);
    expect(readCodexConductorRuntimeActivation({ ...options, ...first })).toEqual(first);
    expect(readCodexConductorRuntimeActivation({ ...options, ...first, headRevision: first.headRevision - 1 })).toBeUndefined();
    expect(readCodexConductorRuntimeActivation({ ...options, ...first, lease: { epoch: 1, cut: 1 } })).toBeUndefined();
    expect(readCodexConductorRuntimeActivation({ ...options, ...first, rac: { ...rac, pid: 19 } })).toBeUndefined();
    expect(readCodexConductorRuntimeActivation({ ...options, ...first, holder: { ...holder, mountsSha256: 'f'.repeat(64) } })).toBeUndefined();
    expect(publishCodexConductorRuntimeActivation({ ...options, row: { ...second, originSelectionReceiptSha256: 'e'.repeat(64) } })).toBe(false);
    const widened = { ...second.nativeSnapshot, cloud: { ...second.nativeSnapshot.cloud, sourceSha256: 'e'.repeat(64) } };
    expect(publishCodexConductorRuntimeActivation({ ...options, row: { ...second, nativeSnapshot: widened,
      nativeSnapshotDigest: codexConductorRuntimeNativeSnapshotDigest(widened) } })).toBe(false);
    expect(publishCodexConductorRuntimeActivation({ ...options, row: second })).toBe(true);
    expect(publishCodexConductorRuntimeActivation({ ...options, row: second })).toBe(true);
    expect(publishCodexConductorRuntimeActivation({ ...options, row: first })).toBe(false);
    expect(readCodexConductorRuntimeActivation({ ...options, ...second })).toEqual(second);
    expect(readCodexConductorRuntimeActivation({ ...options, ...first })).toBeUndefined();
    const name = join(options.directory.path, 'activation.json');
    await writeFile(name, (await readFile(name, 'utf8')).trimEnd() + ' \n');
    expect(readCodexConductorRuntimeActivation({ ...options, ...second })).toBeUndefined();
    expect(publishCodexConductorRuntimeActivation({ ...options, row: second })).toBe(false);
  });

  // retain the signed anchor when a cold resume loses its observer before publishing an intent epoch
  it('recovers a detached observer with the committed journal and its spent cold refresh', async () => {
    const { options, intentOptions } = await fixture();
    const resumeScope: CodexConductorAdmissionScope = { ...scope, selection: { method: 'thread/resume', threadId: 'thread' } };
    const resume = { ...options, scope: resumeScope };
    const boot = { ...activation(1), compactionBaselineDigest: 'e'.repeat(64) };
    const committed = { ...activation(4), rac: { ...rac, pid: 23 }, compactionBaselineDigest: 'e'.repeat(64) };
    const selected = { threadId: 'thread', receiptSha256: boot.selectionReceiptSha256 };
    const refresh = { threadId: selected.threadId, sourceId: 'rac.console', requestId: 0, windowId: 'window', generation: 'restore',
      checkpointSha256: null, decisionSha256: 'f'.repeat(64) };
    const grant = { method: null, id: refresh.requestId, lineCommitment: '3'.repeat(64), lease: boot.lease,
      decisionSha256: refresh.decisionSha256, status: 'spent' as const, refresh };
    const proposal: CodexConductorAdmissionSnapshot = { ...terminalHead().head, scope: resumeScope, revision: committed.headRevision,
      phase: 'effects-released', controller: 'observer', rac: committed.rac, lease: committed.lease, selected, grants: [grant],
      bootProposal: { rac, lease: boot.lease, headRevision: boot.headRevision }, activeAnchor: { rac, lease: boot.lease, slot: 0 } };
    expect(publishCodexConductorRuntimeActivation({ ...resume, row: boot })).toBe(true);
    expect(publishCodexConductorRuntimeActivation({ ...resume, slot: 1, proposal, row: committed })).toBe(true);
    const head: CodexConductorAdmissionSnapshot = { ...proposal, revision: committed.headRevision + 3, controller: 'detached',
      rac: { ...rac, pid: 24 }, lease: { ...committed.lease, epoch: 5 }, activeAnchor: { rac: committed.rac, lease: committed.lease, slot: 1 } };
    const attempt = { ...resume, intents: intentOptions.directory, head };
    const journal = { version: 1, revision: committed.intentRevision, head: { binding: { ownerAgentId: scope.ownerAgentId, placeId: scope.placeId,
      projectId: scope.projectId, holderId: scope.holderId, holderGeneration: scope.generation, controllerEpoch: committed.lease.epoch,
      threadId: selected.threadId }, digest: committed.intentEpochDigest, turn: null }, retiredEpochs: [boot.intentEpochDigest], records: [] };
    const intentFile = join(intentOptions.directory.path, 'intents.json');
    await writeFile(intentFile, JSON.stringify(journal), { mode: 0o600 });
    expect(readCodexConductorRuntimeAbandonedObserver(attempt)).toEqual(committed);

    // a detached observer cannot inherit unsettled grants or change the committed selection
    for (const changed of [
      { ...head, grants: [{ ...grant, refresh: null }] },
      { ...head, grants: [{ ...grant, status: 'dispatch-unknown' as const }] },
      { ...head, grants: [{ ...grant, lease: committed.lease }] },
      { ...head, grants: [{ ...grant, lease: head.lease! }] },
      { ...head, scope: { ...head.scope, placeId: 'foreign' } },
      { ...head, selected: { ...selected, threadId: 'foreign' } },
      { ...head, lease: { ...head.lease!, cut: committed.lease.cut - 1 } }
    ]) expect(readCodexConductorRuntimeAbandonedObserver({ ...attempt, head: changed })).toBeUndefined();

    // a later revision cannot impersonate the original empty cut
    await writeFile(intentFile, JSON.stringify({ ...journal, revision: journal.revision + 1 }));
    expect(readCodexConductorRuntimeAbandonedObserver(attempt)).toBeUndefined();

    // the genuine older signed slot verifies itself but cannot replace the selected anchor
    const older = { ...journal, revision: boot.intentRevision,
      head: { ...journal.head, binding: { ...journal.head.binding, controllerEpoch: boot.lease.epoch }, digest: boot.intentEpochDigest },
      retiredEpochs: [] };
    await writeFile(intentFile, JSON.stringify(older));
    expect(readCodexConductorRuntimeActivation({ ...resume, ...boot, slot: 0 })).toEqual(boot);
    expect(verifyCodexConductorRuntimeIntentEpoch({ ...intentOptions, scope: resumeScope, activation: boot })).toBe(true);
    expect(readCodexConductorRuntimeAbandonedObserver({ ...attempt,
      head: { ...head, activeAnchor: { rac: boot.rac, lease: boot.lease, slot: 0 } } })).toEqual(boot);
    expect(readCodexConductorRuntimeAbandonedObserver(attempt)).toBeUndefined();

    // construct a canonical unresolved journal through the production writer
    await rm(intentFile);
    const epochProof = Symbol('fixture native epoch');
    const index = new CodexConductorIntentIndex({ directory: intentOptions.directory, freshDirectory: () => true,
      verifyEpoch: (_candidate, _prior, proof) => proof === epochProof, verifyResolution: () => undefined });
    expect(await index.initialize()).toBe(true);
    expect(await index.inspect()).toMatchObject({ revision: 0, epoch: null, unresolved: false });
    let epoch: CodexConductorIntentEpoch | undefined;
    // preserve the committed revision and digest before reserving the unfinished call
    for (const controllerEpoch of [1, 2, 3, 4]) {
      epoch = await index.activate({ ...journal.head.binding, controllerEpoch }, epochProof);
      expect(epoch).toBeDefined();
    }
    expect(verifyCodexConductorRuntimeIntentEpoch({ ...intentOptions, scope: resumeScope, activation: committed })).toBe(true);
    // require the writer's actual opaque epoch rather than a copied binding
    if (epoch === undefined) throw new Error('fixture native epoch unavailable');
    const digest = createHash('sha256').update('fixture call').digest('base64url');
    const reserved = await index.reserve(epoch, { binding: { ...journal.head.binding, turnId: 'unfinished', turnSequence: 1,
      callId: 'unfinished-call', tool: 'report', nativeRequestId: 7 }, scopeDigest: digest, definitionDigest: digest,
      argumentsDigest: digest, correlationId: 'fixture_audit_01' }, () => true);
    expect(reserved.kind).toBe('reserved');
    // arm only a genuine reservation emitted by the production index
    if (reserved.kind !== 'reserved') throw new Error('fixture call unavailable');
    expect(await index.arm(reserved.intent)).toBe(true);
    expect(await index.inspect()).toMatchObject({ unresolved: true, records: [{ record: { state: 'dispatch-unknown' } }] });
    expect(readCodexConductorRuntimeAbandonedObserver(attempt)).toBeUndefined();
    index.close(reserved.intent);
  });

  // an abandoned observer authenticates an empty journal without becoming the lineage source
  it('retains the committed epoch-one anchor after detached epoch six advanced only its proposed cut', async () => {
    const { options, intentOptions } = await fixture();
    const baseline = 'e'.repeat(64);
    const original = { ...activation(1), headRevision: 3, compactionBaselineDigest: baseline };
    const draft = { ...activation(6), lease: { epoch: 6, cut: 121 }, headRevision: 21, intentRevision: 17, compactionBaselineDigest: baseline };
    const observer: CodexConductorAdmissionSnapshot = { ...terminalHead().head, revision: 21, phase: 'effects-released', controller: 'observer',
      selected: { threadId: original.nativeSnapshot.threadId, receiptSha256: original.selectionReceiptSha256 },
      activeAnchor: { rac, lease: original.lease, slot: 0 }, lease: { epoch: 6, cut: 118 } };
    const head = { ...observer, revision: 22, controller: 'detached' as const };
    const attempt = { ...options, intents: intentOptions.directory, head };
    const journal = { version: 1, revision: draft.intentRevision, head: { binding: { ownerAgentId: scope.ownerAgentId, placeId: scope.placeId,
      projectId: scope.projectId, holderId: scope.holderId, holderGeneration: scope.generation, controllerEpoch: draft.lease.epoch,
      threadId: draft.nativeSnapshot.threadId }, digest: draft.intentEpochDigest, turn: null }, retiredEpochs: [original.intentEpochDigest], records: [] };
    const intentFile = join(intentOptions.directory.path, 'intents.json');
    expect(publishCodexConductorRuntimeActivation({ ...options, row: original })).toBe(true);
    await writeFile(intentFile, JSON.stringify(journal), { mode: 0o600 });
    expect(readCodexConductorRuntimeAbandonedObserver(attempt)).toBeUndefined();
    expect(publishCodexConductorRuntimeActivation({ ...options, slot: 1, proposal: observer, row: draft })).toBe(true);
    expect(readCodexConductorRuntimeAbandonedObserver(attempt)).toEqual(original);
    expect(readCodexConductorRuntimeAbandonedObserver({ ...attempt, head: { ...head, controller: 'observer' } })).toBeUndefined();
    expect(readCodexConductorRuntimeAbandonedObserver({ ...attempt, head: { ...head, lease: { ...head.lease!, cut: 122 } } })).toBeUndefined();
    expect(readCodexConductorRuntimeAbandonedObserver({ ...attempt, head: { ...head, lease: { ...head.lease!, epoch: 7 } } })).toBeUndefined();
    expect(readCodexConductorRuntimeAbandonedObserver({ ...attempt, head: { ...head, rac: { ...rac, pid: 27 } } })).toBeUndefined();
    expect(readCodexConductorRuntimeAbandonedObserver({ ...attempt, head: { ...head, requestGrantHigh: 1 } })).toBeUndefined();
    // an unissued terminal label cannot replace an authenticated retirement request
    const terminal = { ...head, phase: 'retiring' as const, revision: 23 };
    expect(readCodexConductorRuntimeAbandonedObserver({ ...attempt, head: terminal })).toBeUndefined();
    expect(publishCodexConductorRuntimeRetirement({ ...options, row: { rac, holder, headRevision: terminal.revision, nonce: baseline } })).toBe(true);
    expect(readCodexConductorRuntimeAbandonedObserver({ ...attempt, head: terminal })).toEqual(original);
    // no prospective receipt clears a nonempty or unrelated intent ledger
    await writeFile(intentFile, JSON.stringify({ ...journal, records: [{ state: 'dispatch-unknown' }] }));
    expect(readCodexConductorRuntimeAbandonedObserver(attempt)).toBeUndefined();
    await writeFile(intentFile, JSON.stringify({ ...journal, retiredEpochs: [] }));
    expect(readCodexConductorRuntimeAbandonedObserver(attempt)).toBeUndefined();
    await writeFile(intentFile, JSON.stringify(journal));
    // reject a genuinely signed proposal that selected a different baseline
    await rm(join(options.directory.path, 'activation-alternate.json'));
    expect(publishCodexConductorRuntimeActivation({ ...options, slot: 1, proposal: observer,
      row: { ...draft, compactionBaselineDigest: 'f'.repeat(64) } })).toBe(true);
    expect(readCodexConductorRuntimeAbandonedObserver(attempt)).toBeUndefined();
  });

  // a signed terminal request is neither a head transition nor evidence of process exit
  it('returns the selector only for the exact current terminal head', async () => {
    const { options } = await fixture();
    const active: CodexConductorAdmissionSnapshot = { rac, holder, scope, revision: 9, phase: 'effects-released', lease: { epoch: 1, cut: 0 },
      controller: 'active', selected: { threadId: 'thread', receiptSha256: 'a'.repeat(64) }, grants: [], requestGrantHigh: 0,
      nativeSettlementFrame: 1, settledCallbacks: null };
    const head = { ...active, phase: 'retiring' as const };
    const row = { rac, holder, headRevision: head.revision, nonce: 'a'.repeat(64) };
    expect(selectCodexConductorRuntimeRetirement({ ...options, head })).toBeUndefined();
    expect(publishCodexConductorRuntimeRetirement({ ...options, row })).toBe(true);
    expect(publishCodexConductorRuntimeRetirement({ ...options, row: { ...row, nonce: 'b'.repeat(64) } })).toBe(false);
    expect(selectCodexConductorRuntimeRetirement({ ...options, head: active })).toBeUndefined();
    expect(selectCodexConductorRuntimeRetirement({ ...options, head })).toEqual({ nonce: row.nonce });
    expect(readCodexConductorRuntimeRetirement({ ...options, head, observation: { nonce: row.nonce, acknowledged: true } })).toBe(false);
    expect(readCodexConductorRuntimeRetirement({ ...options, head, observation: { nonce: row.nonce } })).toBe(true);
    expect(readCodexConductorRuntimeRetirement({ ...options, head: { ...head, revision: 10 }, observation: { nonce: row.nonce } })).toBe(false);
  });

  // the host compares signed revisions to independent exact role journal files
  it('holds when the actual intent or compaction attestation is missing, stale or active', async () => {
    const { intentOptions, compactionOptions } = await fixture();
    const row = activation(2);
    const intentFile = join(intentOptions.directory.path, 'intents.json');
    const compactionFile = join(compactionOptions.directory.path, 'compaction.json');
    const epoch = { ownerAgentId: scope.ownerAgentId, placeId: scope.placeId, projectId: scope.projectId, holderId: scope.holderId,
      holderGeneration: scope.generation, controllerEpoch: row.lease.epoch, threadId: row.nativeSnapshot.threadId };
    const intentions = { version: 1, revision: row.intentRevision, head: { binding: epoch, digest: row.intentEpochDigest, turn: null },
      retiredEpochs: [], records: [] };
    expect(verifyCodexConductorRuntimeIntentEpoch({ ...intentOptions, activation: row })).toBe(false);
    await writeFile(intentFile, JSON.stringify(intentions), { mode: 0o600 });
    expect(verifyCodexConductorRuntimeIntentEpoch({ ...intentOptions, activation: row })).toBe(true);
    await writeFile(intentFile, JSON.stringify({ ...intentions, revision: row.intentRevision + 1 }));
    expect(verifyCodexConductorRuntimeIntentEpoch({ ...intentOptions, activation: row })).toBe(false);
    const compaction = { version: 1, revision: 1, scope: { ownerAgentId: scope.ownerAgentId, placeId: scope.placeId, threadId: epoch.threadId,
      accountDigest: scope.accountDigest, model: 'gpt', effort: 'high' }, active: null, retained: null, retired: null };
    expect(readCodexConductorRuntimeCompactionDigest({ ...compactionOptions, threadId: epoch.threadId })).toBeUndefined();
    await writeFile(compactionFile, JSON.stringify(compaction), { mode: 0o600 });
    expect(readCodexConductorRuntimeCompactionDigest({ ...compactionOptions, threadId: epoch.threadId })).toBe(sha(JSON.stringify(compaction)));
    await writeFile(compactionFile, JSON.stringify({ ...compaction, active: { phase: 'dispatch-unknown' } }));
    expect(readCodexConductorRuntimeCompactionDigest({ ...compactionOptions, threadId: epoch.threadId })).toBeUndefined();
  });

  // a visible signed rename or equal retry is not positive until its inode and directory are flushed
  it('withholds an inactive journal boundary until its exact file and directory are durable', async () => {
    const { compactionOptions } = await fixture();
    const document = { version: 1, revision: 1, scope: { ownerAgentId: scope.ownerAgentId, placeId: scope.placeId,
      threadId: 'thread', accountDigest: scope.accountDigest, model: 'gpt', effort: 'high' }, active: null, retained: null, retired: null };
    const path = join(compactionOptions.directory.path, 'compaction.json');
    const raw = JSON.stringify(document);
    await writeFile(path, raw, { mode: 0o600 });
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
    let fault = true;
    let files = 0;
    let directories = 0;
    vi.mocked(fsyncSync).mockImplementation(fd => {
      // inject a failed directory barrier after the exact file was positively flushed
      if (fstatSync(fd).isDirectory()) { directories++; if (fault) throw new Error('fixture journal fsync failure'); }
      else files++;
      return actual.fsyncSync(fd);
    });
    try {
      expect(readCodexConductorRuntimeCompactionDigest({ ...compactionOptions, threadId: 'thread' })).toBeUndefined();
      expect(await readFile(path, 'utf8')).toBe(raw);
      fault = false;
      expect(readCodexConductorRuntimeCompactionDigest({ ...compactionOptions, threadId: 'thread' })).toBe(sha(raw));
      expect(files).toBeGreaterThanOrEqual(2);
      expect(directories).toBeGreaterThanOrEqual(2);
    } finally { vi.mocked(fsyncSync).mockImplementation(actual.fsyncSync); }
  });

  // a visible signed rename or equal retry is not positive until its inode and directory are flushed
  it('withholds receipts after a failed directory fsync and retries durability instead of inferring it', async () => {
    const { options } = await fixture();
    const row = activation();
    const done = terminalHead();
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
    let fault = true;
    let flushes = 0;
    vi.mocked(fsyncSync).mockImplementation(fd => {
      // leave the actual file write intact and fail exactly at the directory barrier
      if (fstatSync(fd).isDirectory()) {
        flushes++;
        // simulate a failed durability operation after a visible rename
        if (fault) throw new Error('fixture fsync failure');
      }
      return actual.fsyncSync(fd);
    });
    try {
      expect(publishCodexConductorRuntimeActivation({ ...options, row })).toBe(false);
      expect((await lstat(join(options.directory.path, 'activation.json'))).isFile()).toBe(true);
      expect(readCodexConductorRuntimeActivation({ ...options, ...row })).toBeUndefined();
      expect(publishCodexConductorRuntimeActivation({ ...options, row })).toBe(false);
      expect(publishCodexConductorRuntimeRetirement({ ...options, row: done.row })).toBe(false);
      expect((await lstat(join(options.directory.path, 'retirement.json'))).isFile()).toBe(true);
      expect(selectCodexConductorRuntimeRetirement({ ...options, head: done.head })).toBeUndefined();
      expect(readCodexConductorRuntimeRetirement({ ...options, head: done.head, observation: { nonce: done.row.nonce } })).toBe(false);
      const attempts = flushes;
      fault = false;
      expect(publishCodexConductorRuntimeActivation({ ...options, row })).toBe(true);
      expect(selectCodexConductorRuntimeRetirement({ ...options, head: done.head })).toEqual({ nonce: done.row.nonce });
      expect(flushes).toBeGreaterThanOrEqual(attempts + 2);
    } finally { vi.mocked(fsyncSync).mockImplementation(actual.fsyncSync); }
  });

  // detect an otherwise signed identical name replacement during the durability syscall
  it('revalidates the authenticated file inode after fsync before releasing a positive read', async () => {
    const { options } = await fixture();
    const row = activation();
    expect(publishCodexConductorRuntimeActivation({ ...options, row })).toBe(true);
    const path = join(options.directory.path, 'activation.json');
    const replacement = join(options.directory.path, 'replacement.json');
    await writeFile(replacement, await readFile(path), { mode: 0o600, flag: 'wx' });
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
    let exchanged = false;
    vi.mocked(fsyncSync).mockImplementation(fd => {
      // exchange only the fixture's verified name at the directory flush
      if (fstatSync(fd).isDirectory() && !exchanged) {
        exchanged = true;
        renameSync(replacement, path);
      }
      return actual.fsyncSync(fd);
    });
    try {
      expect(readCodexConductorRuntimeActivation({ ...options, ...row })).toBeUndefined();
      expect(exchanged).toBe(true);
    } finally { vi.mocked(fsyncSync).mockImplementation(actual.fsyncSync); }
  });

  // a signed projection alone cannot qualify foreign packaged or cloud policy source digests
  it('binds both external policy projections to the actual sealed qualification', () => {
    const binding = nativeBinding();
    const expected = codexConductorRuntimeScope(binding, scope.instanceId);
    const snapshot = { ...activation().nativeSnapshot, catalogSha256: expected.catalogSha256 };
    expect(expected).not.toHaveProperty('externalPolicySources');
    expect(verifyCodexConductorRuntimeNativeSnapshot(snapshot, { binding, scope: expected })).toBe(true);
    expect(verifyCodexConductorRuntimeNativeSnapshot(snapshot, { binding, scope: { ...expected, descriptorSha256: 'b'.repeat(64) } })).toBe(false);
    expect(verifyCodexConductorRuntimeNativeSnapshot({ ...snapshot, packagedPolicySha256: 'b'.repeat(64) }, { binding, scope: expected })).toBe(false);
    expect(verifyCodexConductorRuntimeNativeSnapshot({ ...snapshot, cloud: { ...snapshot.cloud, kind: 'verified-pinned' } }, { binding, scope: expected })).toBe(false);
    expect(verifyCodexConductorRuntimeNativeSnapshot({ ...snapshot, cloud: { ...snapshot.cloud, sourceSha256: 'b'.repeat(64) } }, { binding, scope: expected })).toBe(false);
    const { externalPolicySources: _external, ...legacy } = binding.descriptor.qualification;
    const incomplete = bindCodexConductorHostBootstrapDescriptor({ ...binding.descriptor, qualification: legacy });
    expect(verifyCodexConductorRuntimeNativeSnapshot(snapshot, { binding: incomplete, scope: codexConductorRuntimeScope(incomplete, scope.instanceId) })).toBe(false);
  });

  // the producer never publishes through an actual concurrent owner flock
  it('does not treat a competing process lock as a new authorized publication', async () => {
    const { options } = await fixture();
    const row = activation();
    const done = terminalHead();
    expect(publishCodexConductorRuntimeActivation({ ...options, row })).toBe(true);
    expect(publishCodexConductorRuntimeRetirement({ ...options, row: done.row })).toBe(true);
    const child = spawn('/usr/bin/flock', ['--exclusive', '--no-fork', options.directory.path, process.execPath,
      '-e', 'console.log("locked"); setTimeout(() => {}, 5000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
    const exited = once(child, 'exit');
    try {
      const [read] = await Promise.race([once(child.stdout!, 'data'), exited]);
      expect(String(read).trim()).toBe('locked');
      expect(publishCodexConductorRuntimeCandidate({ ...options, row: candidate })).toBe(false);
      expect(readCodexConductorRuntimeCandidate(options)).toBeUndefined();
      expect(readCodexConductorRuntimeActivation({ ...options, ...row })).toBeUndefined();
      expect(selectCodexConductorRuntimeRetirement({ ...options, head: done.head })).toBeUndefined();
    } finally { child.kill('SIGTERM'); await exited; }
    expect(readCodexConductorRuntimeActivation({ ...options, ...row })).toEqual(row);
    expect(selectCodexConductorRuntimeRetirement({ ...options, head: done.head })).toEqual({ nonce: done.row.nonce });
    expect(publishCodexConductorRuntimeCandidate({ ...options, row: candidate })).toBe(true);
  });
});
