import { chmod, lstat, mkdtemp, readFile, rename, rm, symlink, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodexConductorIntentIndex, type CodexConductorIntentInput, type CodexConductorIntentIndexOptions, type CodexConductorIntentObservation } from '../src/integrations/mcp/codex-conductor-intents.js';
import { digest } from '../src/integrations/policy/service.js';

const hooks = vi.hoisted(() => ({ publish: undefined as ((body: string) => void | Promise<void>) | undefined }));
// inject failures before the actual private fsync publication
vi.mock('../src/settings/files.js', async load => {
  const actual = await load<typeof import('../src/settings/files.js')>();
  return { ...actual,
    // run the real settings writer after the optional fixture pause
    async writePrivate(path: string, value: string) { await hooks.publish?.(value); await actual.writePrivate(path, value); }
  };
});

const base = { ownerAgentId: 'fixture-owner', projectId: 'fixture-project', placeId: 'fixture-place', holderId: 'fixture-holder',
  holderGeneration: 'actual-fixture-holder-birth', controllerEpoch: 1, threadId: 'fixture-thread' };
const first: CodexConductorIntentInput = { binding: { ...base, tool: 'queue_prompt', turnId: 'turn-a', turnSequence: 1, callId: 'one', nativeRequestId: 'no raw native request text' },
  scopeDigest: digest('scope'), definitionDigest: digest('schema'), argumentsDigest: digest('private argument bytes'), correlationId: 'fixture_audit_01' };
const activation = Symbol('trusted native epoch handoff');
const resolution = Symbol('trusted native and business proof');
let root: string;
let store: string;

// create an independently pinned owner-private fixture directory
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'rac-codex-intents-')); store = await mkdtemp(join(root, 'owned-')); });

// remove only this suite's bounded synthetic index
afterEach(async () => { hooks.publish = undefined; await rm(root, { recursive: true, force: true }); });

// pause exactly when a fixture CAS attempts private publication
function barrier() {
  let enter!: () => void;
  let depart!: () => void;
  const seen = new Promise<void>(resolve => { enter = resolve; });
  const done = new Promise<void>(resolve => { depart = resolve; });
  return { seen, depart,
    // signal before awaiting the test's revocation or takeover
    async pause() { enter(); await done; }
  };
}

// establish proof callbacks independent of the native request and persisted phase labels
async function fixture() {
  const stat = await lstat(store, { bigint: true });
  let fresh = true;
  let drift: Record<string, unknown> = {};
  let resolutionKind: 'not-dispatched' | 'settled' | 'retired' = 'settled';
  const options: CodexConductorIntentIndexOptions = {
    directory: { path: store, device: String(stat.dev), inode: String(stat.ino), uid: Number(stat.uid) },
    freshDirectory: () => fresh,
    // the fixture issues independent explicit handoff and reconciliation proofs
    verifyEpoch: (_candidate, _prior, observation) => observation === activation,
    verifyResolution: (observed: CodexConductorIntentObservation, observation: unknown) => observation !== resolution ? undefined : {
      key: observed.record.key, epochDigest: observed.epochDigest, recordDigest: observed.recordDigest,
      disposition: resolutionKind, proofDigest: digest('independent fixture outcome'), ...drift }
  };
  const index = new CodexConductorIntentIndex(options);
  return { index, reopen: () => new CodexConductorIntentIndex(options),
    fresh: (value: boolean) => { fresh = value; },
    drift: (value: Record<string, unknown>) => { drift = value; },
    resolutionKind: (value: typeof resolutionKind) => { resolutionKind = value; }
  };
}

// initialize the exact new owner and activate a separately proved controller epoch
async function active() {
  const sample = await fixture();
  expect(await sample.index.initialize()).toBe(true);
  sample.fresh(false);
  const epoch = await sample.index.activate(base, activation);
  expect(epoch).toBeDefined();
  return { ...sample, epoch: epoch! };
}

// reserve a single exact native callback using a current fixture proof
async function reserved(sample: Awaited<ReturnType<typeof active>>, input = first) {
  const reservation = await sample.index.reserve(sample.epoch, input, () => true);
  expect(reservation.kind).toBe('reserved');
  if (reservation.kind !== 'reserved') throw new Error('fixture intent was not reserved');
  return reservation.intent;
}

describe('Codex Conductor native call intent index', () => {
  // absence and role aliases cannot establish a new escrow of effects
  it('never initializes on observation or on a missing used index', async () => {
    const sample = await fixture();
    expect(await sample.index.inspect()).toBeUndefined();
    await expect(lstat(join(store, 'intents.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await sample.index.activate(base, activation)).toBeUndefined();
    expect(await sample.index.initialize()).toBe(true);
    expect(await sample.index.activate(base, { activation: true })).toBeUndefined();
    expect(await sample.index.activate(base, activation)).toBeDefined();
    sample.fresh(false);
    await unlink(join(store, 'intents.json'));
    expect(await sample.reopen().initialize()).toBe(false);
    expect(await sample.reopen().inspect()).toBeUndefined();
  });

  // a different request id or tool name does not move the exact native call key
  it('denies duplicate, foreign-generation, stale-authority and copied-token reservations', async () => {
    const sample = await active();
    expect(await sample.index.reserve({ ...sample.epoch }, first, () => true)).toEqual({ kind: 'refused' });
    expect(await sample.index.reserve(sample.epoch, first, () => false)).toEqual({ kind: 'refused' });
    const token = await reserved(sample);
    const altered = { ...first, binding: { ...first.binding, nativeRequestId: 9, tool: 'list_worktrees' } };
    expect(await sample.index.reserve(sample.epoch, altered, () => true)).toEqual({ kind: 'refused' });
    expect(await sample.index.reserve(sample.epoch, { ...first, binding: { ...first.binding, callId: 'two', holderGeneration: 'other' } }, () => true)).toEqual({ kind: 'refused' });
    expect(await sample.index.arm({ ...token })).toBe(false);
    expect(await sample.index.arm(token)).toBe(true);
    expect(await sample.index.arm(token)).toBe(false);
    expect(await sample.index.finish(token, 'not-dispatched')).toBe(true);
    expect(await sample.index.finish(token, 'settled')).toBe(false);
    sample.index.close(token);
  });

  // encode private identifiers and business coordinates without arguments or result payloads
  it('stores hashed authority and RPC correlation, linking the business record before settlement', async () => {
    const sample = await active();
    const token = await reserved(sample);
    expect(await sample.index.arm(token)).toBe(true);
    const business = { kind: 'generic' as const, requestDigest: digest('raw caller id'), canonicalArgumentsDigest: digest('private actual input'), recordId: 'existing-business-record' };
    expect(await sample.index.link(token, business)).toBe(true);
    const linked = (await sample.index.inspect())?.records[0]?.record;
    expect(linked).toMatchObject({ state: 'dispatch-unknown', business, nativeRequestDigest: digest(JSON.stringify(first.binding.nativeRequestId)),
      scopeDigest: first.scopeDigest, definitionDigest: first.definitionDigest, argumentsDigest: first.argumentsDigest });
    expect(await sample.index.finish(token, 'unknown')).toBe(true);
    sample.index.close(token);
    const saved = await readFile(join(store, 'intents.json'), 'utf8');
    expect(saved).not.toMatch(/private argument bytes|private actual input|raw caller id|no raw native request text/u);
  });

  // process restart never resurrects the earlier epoch or its in-flight dispatch permit
  it.each(['reserved', 'dispatch-unknown', 'unknown'])('holds restart over %s until exact independent reconciliation', async state => {
    const sample = await active();
    const token = await reserved(sample);
    // preserve the chosen crashed state without manufacturing a terminal result
    if (state !== 'reserved') expect(await sample.index.arm(token)).toBe(true);
    if (state === 'unknown') expect(await sample.index.finish(token, 'unknown')).toBe(true);
    const restarted = sample.reopen();
    expect(await restarted.activate(base, activation)).toBeUndefined();
    expect(await restarted.activate({ ...base, controllerEpoch: 2 }, activation)).toBeUndefined();
    expect(await restarted.arm(token)).toBe(false);
    const inspected = await restarted.inspect();
    expect(inspected).toMatchObject({ unresolved: true, records: [{ record: { state } }] });
    const key = inspected!.records[0]!.record.key;
    expect(await restarted.reconcile(key, { disposition: 'settled' })).toBe(false);
    sample.drift({ recordDigest: digest('not this record') });
    expect(await restarted.reconcile(key, resolution)).toBe(false);
    sample.drift({});
    sample.resolutionKind(state === 'reserved' ? 'not-dispatched' : state === 'unknown' ? 'retired' : 'settled');
    expect(await restarted.reconcile(key, resolution)).toBe(true);
    const next = await restarted.activate({ ...base, controllerEpoch: 2 }, activation);
    expect(next).toBeDefined();
    expect(restarted.matchesEpoch(next!, { ...base, controllerEpoch: 2 }, base)).toBe(true);
    expect(await restarted.activate(base, activation)).toBeUndefined();
    expect(await restarted.finish(token, 'settled')).toBe(false);
  });

  // terminal current-turn rows are tombstones until the verified turn advances
  it('compacts only terminal older-turn rows and refuses all older-native-turn effects', async () => {
    const sample = await active();
    const firstToken = await reserved(sample);
    const next = { ...first, binding: { ...first.binding, turnId: 'turn-b', turnSequence: 2 } };
    expect(await sample.index.reserve(sample.epoch, next, () => true)).toEqual({ kind: 'refused' });
    expect(await sample.index.finish(firstToken, 'not-dispatched')).toBe(true);
    sample.index.close(firstToken);
    expect(await sample.index.reserve(sample.epoch, first, () => true)).toEqual({ kind: 'refused' });
    const newToken = await reserved(sample, next);
    expect((await sample.index.inspect())?.records.map(row => row.record.turnId)).toEqual(['turn-b']);
    expect(await sample.index.reserve(sample.epoch, first, () => true)).toEqual({ kind: 'refused' });
    expect(await sample.index.finish(newToken, 'not-dispatched')).toBe(true);
  });

  // separate process-local indexes still contend on the one physical private CAS lock
  it('cannot observe or replace a new intent during its durable publication', async () => {
    const sample = await active();
    const wait = barrier();
    hooks.publish = async () => await wait.pause();
    const pending = sample.index.reserve(sample.epoch, first, () => true);
    await wait.seen;
    const contender = sample.reopen();
    expect(await contender.inspect()).toBeUndefined();
    expect(await contender.activate({ ...base, controllerEpoch: 2 }, activation)).toBeUndefined();
    wait.depart();
    expect(await pending).toMatchObject({ kind: 'reserved' });
    expect(await contender.inspect()).toMatchObject({ unresolved: true });
  });

  // unsuccessful publication does not grant an index token or a new writer
  it('fails closed across write failure, journal aliases and private directory replacement', async () => {
    const sample = await active();
    hooks.publish = () => { throw new Error('fixture private publication failed'); };
    expect(await sample.index.reserve(sample.epoch, first, () => true)).toEqual({ kind: 'unavailable' });
    hooks.publish = undefined;
    await chmod(store, 0o755);
    expect(await sample.reopen().inspect()).toBeUndefined();
    await chmod(store, 0o700);
    const moved = join(root, 'moved');
    await rename(store, moved);
    await symlink(moved, store);
    expect(await sample.reopen().inspect()).toBeUndefined();
    expect(await sample.index.reserve(sample.epoch, first, () => true)).toEqual({ kind: 'unavailable' });
  });
});
