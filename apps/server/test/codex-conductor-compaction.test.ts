import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodexConductorCompactionJournal, type CodexCompactionAppliedEvidence, type CodexCompactionAttempt, type CodexCompactionColdAppliedEvidence, type CodexCompactionColdBaseline,
  type CodexCompactionColdExpectation, type CodexCompactionCompletionEvidence,
  type CodexCompactionContextRequest, type CodexCompactionCurrent, type CodexCompactionDirectory, type CodexCompactionNoEffectEvidence,
  type CodexCompactionOperation, type CodexConductorCompactionOptions } from '../src/transports/codex-conductor-compaction.js';

const hooks = vi.hoisted(() => ({ publish: undefined as ((body: string) => void | Promise<void>) | undefined }));
// pause exclusively at the real private fsync publication boundary
vi.mock('../src/settings/files.js', async load => {
  const actual = await load<typeof import('../src/settings/files.js')>();
  return { ...actual,
    // run bounded injections before writing, with the genuine writer thereafter
    async writePrivate(path: string, body: string) { await hooks.publish?.(body); await actual.writePrivate(path, body); }
  };
});

const holder = { holderId: 'native-holder-fixture', generation: 'native-holder-birth', controllerEpoch: 1 };
const scope = { ownerAgentId: 'conductor-fixture', placeId: 'fixture:/work', threadId: 'thread-fixture', accountDigest: 'a'.repeat(64), model: 'fixture-model', effort: 'high' };
const before = { revision: 3, cursor: 10, historyDigest: 'b'.repeat(64), lastTurnId: 'turn-before' };
const source = { historyDigest: before.historyDigest, inputDigest: 'c'.repeat(64), focusDigest: 'd'.repeat(64), previousCheckpointDigest: null };
const after = { revision: 4, cursor: 23, historyDigest: 'e'.repeat(64), lastTurnId: 'manual-compact-turn' };
const checkpoint = JSON.stringify({ version: 1, standingDecisions: ['Keep prior decisions'], openQuestions: ['A historical unknown'],
  currentWork: ['Focused work'], nextSteps: ['Do not treat this as authorization'], promises: [], watchIds: ['watch-000000000001'], workerIds: ['11111111-aaaa-4aaa-baaa-111111111111'] });
const requestId = 'rac-conductor-1-11';
const unavailable = { phase: 'unavailable', held: true };
const effectRequest = { id: requestId, method: 'thread/compact/start', params: { threadId: scope.threadId } };
const rawRequest = Object.freeze({ observed: 'manual request' });
const rawApplied = Object.freeze({ observed: 'manual applied' });
const rawTerminal = Object.freeze({ observed: 'manual terminal' });
const rawNoEffect = Object.freeze({ observed: 'independent never released' });
let parent: string;
let directory: CodexCompactionDirectory;
let journalFile: string;

// provision one non-aliased private root using the fixture's independent inode observation
beforeEach(async () => {
  parent = await mkdtemp(join(tmpdir(), 'rac-compact-journal-'));
  const path = join(parent, 'owned');
  await mkdir(path, { mode: 0o700 });
  const details = await lstat(path, { bigint: true });
  directory = { path, device: String(details.dev), inode: String(details.ino), uid: Number(details.uid) };
  journalFile = join(path, 'compaction.json');
});

// retire only the fixture's complete private tree
afterEach(async () => { hooks.publish = undefined; await rm(parent, { force: true, recursive: true }); });

// freeze the fixture at one real persistence or evidence await without polling
function barrier() {
  let entered!: () => void;
  let leave!: () => void;
  const seen = new Promise<void>(resolve => { entered = resolve; });
  const pending = new Promise<void>(resolve => { leave = resolve; });
  return { seen, leave,
    // signal only when execution crossed the selected await
    async stop() { entered(); await pending; }
  };
}

// create trusted fixture-only projections for the modeled native replay
function fixture() {
  let current: CodexCompactionCurrent | undefined = { scope, holder, frontier: before, idle: true, activeTurnId: null };
  let freshness = true;
  let release = true;
  let contextDrift: Partial<CodexCompactionContextRequest> = {};
  let observedApplied: CodexCompactionAppliedEvidence | undefined;
  let terminalDrift: Partial<CodexCompactionCompletionEvidence> = {};
  let noEffectDrift: Partial<CodexCompactionNoEffectEvidence> = {};
  const write = vi.fn((_line: string): undefined => undefined);
  const verifier = {
    // return only associated observations, not truthy payload labels
    verifyContextRequest(attempt: CodexCompactionAttempt, observation: unknown): unknown {
      return observation !== rawRequest ? undefined : { operationId: attempt.operationId, holder, threadId: scope.threadId,
        requestDigest: attempt.requestDigest, compactTurnId: after.lastTurnId, windowId: 'manual-window', nativeRequestId: 4,
        sourceId: 'rac.console', ...contextDrift };
    },
    // correlate applied source with the independent pre-terminal fixture trace
    verifyApplied(_attempt: CodexCompactionAttempt, observation: unknown): unknown { return observation === rawApplied ? observedApplied : undefined; },
    // report only the actual known fixture terminal and item
    verifyCompletion(attempt: CodexCompactionAttempt, observation: unknown): unknown {
      return observation !== rawTerminal || observedApplied === undefined ? undefined : {
        operationId: attempt.operationId, holder, threadId: scope.threadId, requestDigest: attempt.requestDigest, before,
        after, compactionItemId: 'item-compaction', compactTurnId: after.lastTurnId, terminal: 'completed',
        qualifiedGeneration: observedApplied.generation, windowId: observedApplied.windowId, ...terminalDrift
      };
    },
    // non-release is proved independently of socket absence and the current disk phase
    verifyNoEffect(attempt: CodexCompactionAttempt, observation: unknown): unknown {
      return observation !== rawNoEffect ? undefined : { operationId: attempt.operationId, holder, threadId: scope.threadId,
        requestDigest: attempt.requestDigest, before, neverReleased: true, ...noEffectDrift };
    }
  };
  const options: CodexConductorCompactionOptions = { directory, scope, current: () => current,
    freshDirectory: () => freshness, verifyRelease: () => release, writeNativeCompact: write, ...verifier };
  const journal = new CodexConductorCompactionJournal(options);
  return { journal, options, write,
    // simulate a process restart with the same persisted bytes but no opaque operation token
    reopen: (override: Partial<CodexConductorCompactionOptions> = {}) => new CodexConductorCompactionJournal({ ...options, ...override }),
    change: (value: CodexCompactionCurrent | undefined) => { current = value; },
    freshness: (value: boolean) => { freshness = value; },
    release: (value: boolean) => { release = value; },
    contextDrift: (value: typeof contextDrift) => { contextDrift = value; },
    terminalDrift: (value: typeof terminalDrift) => { terminalDrift = value; },
    noEffectDrift: (value: typeof noEffectDrift) => { noEffectDrift = value; },
    // move the proved holder to its already-running native compact, not a second turn
    running: () => { current = { scope, holder, frontier: { ...before, cursor: 15 }, idle: false, activeTurnId: after.lastTurnId }; },
    // record the actual app source generation before the terminal item
    applied: (receipt: CodexCompactionAppliedEvidence) => { observedApplied = receipt; current = { scope, holder, frontier: receipt.frontier, idle: false, activeTurnId: after.lastTurnId, applied: receipt }; },
    // observe the exact successful terminal in the independent native stream
    terminal: (epoch = 1) => { current = { scope, holder: { ...holder, controllerEpoch: epoch }, frontier: after, idle: true, activeTurnId: null, applied: observedApplied }; }
  };
}

// read only the fixture's private bounded journal
function document() { return JSON.parse(readFileSync(journalFile, 'utf8')) as Record<string, any>; }

// produce only the fixture's already-observed native generation evidence
function appliedEvidence(restoration: NonNullable<Awaited<ReturnType<CodexConductorCompactionJournal['restoration']>>>): CodexCompactionAppliedEvidence {
  return { ...restoration.request, generation: restoration.generation, historicalDigest: restoration.historicalDigest,
    liveDigest: 'f'.repeat(64), frontier: { ...before, cursor: 17 } };
}

// initialize the new private scope and reach a server-owned manual reservation
async function reserve(sample: ReturnType<typeof fixture>): Promise<CodexCompactionOperation> {
  expect(await sample.journal.initialize()).toBe(true);
  sample.freshness(false);
  const token = await sample.journal.reserve(source);
  expect(token).toBeDefined();
  return token!;
}

// prepare and dispatch exactly one fixture compaction without a real app-server
async function dispatch(sample: ReturnType<typeof fixture>): Promise<CodexCompactionOperation> {
  const token = await reserve(sample);
  expect(await sample.journal.prepare(token, checkpoint, requestId)).toBe(true);
  expect(await sample.journal.dispatch(token)).toBe(true);
  return token;
}

describe('Codex Conductor compaction hold', () => {
  // a parent can bind the actual durable attempt id without transferring the process-local writer
  it('discloses prior history only while inactive and reserves attempt selectors to the live owner', async () => {
    const sample = fixture();
    expect(await sample.journal.priorHistory()).toBeUndefined();
    const token = await reserve(sample);
    expect(await sample.journal.priorHistory()).toBeUndefined();
    expect(await sample.journal.heldAttempt(token)).toMatchObject({ scope, holder, before, source, requestDigest: null,
      operationId: document().active.operationId });
    expect(await sample.reopen().heldAttempt(token)).toBeUndefined();
    expect(await sample.journal.heldAttempt({ ...token })).toBeUndefined();
    expect(await sample.journal.prepare(token, checkpoint, requestId)).toBe(true);
    expect(await sample.journal.heldAttempt(token)).toBeUndefined();
  });

  // storage absence and a forged disk phase must not restore queue authority
  it('requires explicit initialization and independently verified idle authority', async () => {
    const sample = fixture();
    const released = vi.fn(() => undefined);
    expect(await sample.journal.inspect()).toEqual(unavailable);
    expect(await sample.journal.withReleased(released)).toBe(false);
    await expect(lstat(join(directory.path, 'compaction.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await sample.journal.initialize()).toBe(true);
    expect(await sample.journal.inspect()).toEqual({ phase: 'idle', held: false });
    sample.release(false);
    expect(await sample.journal.inspect()).toEqual({ phase: 'idle', held: true });
    expect(await sample.journal.withReleased(released)).toBe(false);
    expect(released).not.toHaveBeenCalled();
    await unlink(journalFile);
    sample.freshness(false);
    expect(await sample.reopen().initialize()).toBe(false);
    expect(await sample.reopen().inspect()).toEqual(unavailable);
  });

  // no helper can obtain prior historical data before the exact durable reservation
  it('holds before helper handoff and rejects invalid checkpoint bytes and request identities', async () => {
    const sample = fixture();
    const token = await reserve(sample);
    expect(JSON.stringify(token)).toBe('{}');
    expect(await sample.journal.inspect()).toEqual({ phase: 'held', held: true });
    expect(await sample.journal.withReleased(() => undefined)).toBe(false);
    expect(await sample.journal.helperHistory({ ...token })).toBeUndefined();
    expect(await sample.journal.helperHistory(token)).toEqual({ previous: null });
    expect(await sample.journal.prepare(token, JSON.stringify({ ...JSON.parse(checkpoint), liveTools: ['fake'] }), requestId)).toBe(false);
    expect(await sample.journal.prepare(token, `${checkpoint}${' '.repeat(16 * 1024)}`, requestId)).toBe(false);
    expect(await sample.journal.prepare(token, checkpoint, 'rac-conductor-2-11')).toBe(false);
    expect(await sample.journal.prepare(token, checkpoint, 'rac-conductor-1-9999999999999999')).toBe(false);
    expect(await sample.journal.prepare({ ...token }, checkpoint, requestId)).toBe(false);
    expect(await sample.journal.prepare(token, checkpoint, requestId)).toBe(true);
    expect(await sample.journal.helperHistory(token)).toBeUndefined();
    expect(document().active.checkpoint).toBe(checkpoint);
    expect(document().active.source.focusDigest).toBe(source.focusDigest);
    expect(sample.write).not.toHaveBeenCalled();
  });

  // the only native write occurs after the durable exact-frame unknown boundary
  it('dispatches the fixed compact frame once under concurrent calls and no other request', async () => {
    const sample = fixture();
    const token = await reserve(sample);
    expect(await sample.journal.prepare(token, checkpoint, requestId)).toBe(true);
    sample.write.mockImplementation(line => {
      const active = document().active;
      expect(active.phase).toBe('dispatch-unknown');
      expect(active.request.digest).toBe(createHash('sha256').update(line).digest('hex'));
      expect(JSON.parse(line)).toEqual(effectRequest);
      return undefined;
    });
    expect(await Promise.all([sample.journal.dispatch(token), sample.journal.dispatch(token)])).toEqual([true, false]);
    expect(sample.write).toHaveBeenCalledTimes(1);
    expect(await sample.journal.inspect()).toEqual({ phase: 'dispatch-unknown', held: true });
    expect(await sample.reopen().dispatch(token)).toBe(false);
  });

  // a failed write-ahead publication blocks native effects and preserves the prior hold
  it('does not write when prepared or dispatch-unknown metadata fails to publish', async () => {
    const sample = fixture();
    const token = await reserve(sample);
    hooks.publish = () => { throw new Error('private metadata failure'); };
    expect(await sample.journal.prepare(token, checkpoint, requestId)).toBe(false);
    expect(await sample.journal.inspect()).toEqual({ phase: 'held', held: true });
    hooks.publish = undefined;
    expect(await sample.journal.prepare(token, checkpoint, requestId)).toBe(true);
    hooks.publish = () => { throw new Error('private metadata failure'); };
    expect(await sample.journal.dispatch(token)).toBe(false);
    expect(await sample.journal.inspect()).toEqual({ phase: 'prepared', held: true });
    expect(sample.write).not.toHaveBeenCalled();
  });

  // after publishing uncertainty the exact pre-effect holder is checked immediately before stdio
  it('does not cross stdio when the owner disconnects during dispatch publication', async () => {
    const sample = fixture();
    const token = await reserve(sample);
    expect(await sample.journal.prepare(token, checkpoint, requestId)).toBe(true);
    const wait = barrier();
    hooks.publish = async () => { await wait.stop(); };
    const pending = sample.journal.dispatch(token);
    await wait.seen;
    sample.change(undefined);
    wait.leave();
    expect(await pending).toBe(false);
    expect(sample.write).not.toHaveBeenCalled();
    expect(await sample.reopen().inspect()).toEqual({ phase: 'dispatch-unknown', held: true });
    expect(await sample.journal.dispatch(token)).toBe(false);
  });

  // a published file remains pinned to the original inode but no longer authorizes stdio
  it('refuses native write if the private directory is replaced during publication', async () => {
    const sample = fixture();
    const token = await reserve(sample);
    expect(await sample.journal.prepare(token, checkpoint, requestId)).toBe(true);
    const wait = barrier();
    hooks.publish = async () => { await wait.stop(); };
    const pending = sample.journal.dispatch(token);
    await wait.seen;
    const displaced = join(parent, 'replaced-owner');
    await rename(directory.path, displaced);
    await mkdir(directory.path, { mode: 0o700 });
    wait.leave();
    expect(await pending).toBe(false);
    expect(sample.write).not.toHaveBeenCalled();
    expect(await sample.reopen().inspect()).toEqual(unavailable);
    await expect(lstat(journalFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // an ambiguous stdio throw is never retried, even by the original process
  it('holds uncertain native writes until an independently adjudicated result', async () => {
    const sample = fixture();
    const token = await reserve(sample);
    expect(await sample.journal.prepare(token, checkpoint, requestId)).toBe(true);
    sample.write.mockImplementationOnce(() => { throw new Error('stream may have accepted bytes'); });
    expect(await sample.journal.dispatch(token)).toBe(false);
    expect(await sample.journal.dispatch(token)).toBe(false);
    expect(await sample.reopen().reconcile('never-released', { neverReleased: true })).toBe(false);
    expect(await sample.reopen().inspect()).toEqual({ phase: 'dispatch-unknown', held: true });
    expect(sample.write).toHaveBeenCalledTimes(1);
  });

  // prepared recovery can adopt a verified no-effect receipt but never replay a native write
  it('cannot infer safety from restart, a missing status or a wrong no-effect holder', async () => {
    const sample = fixture();
    const token = await reserve(sample);
    expect(await sample.journal.prepare(token, checkpoint, requestId)).toBe(true);
    const reopened = sample.reopen();
    expect(await reopened.inspect()).toEqual({ phase: 'prepared', held: true });
    expect(await reopened.dispatch(token)).toBe(false);
    expect(await reopened.reconcile('never-released', undefined)).toBe(false);
    sample.noEffectDrift({ holder: { ...holder, generation: 'wrong native generation' } });
    expect(await reopened.reconcile('never-released', rawNoEffect)).toBe(false);
    sample.noEffectDrift({});
    expect(await reopened.reconcile('never-released', rawNoEffect)).toBe(true);
    expect(await reopened.inspect()).toEqual({ phase: 'idle', held: false });
    expect(await reopened.dispatch(token)).toBe(false);
    expect(sample.write).not.toHaveBeenCalled();
  });

  // independent writer instances observe the same flock, not just an in-memory promise queue
  it('blocks a competing journal while a durable CAS is held', async () => {
    const sample = fixture();
    const token = await reserve(sample);
    const wait = barrier();
    hooks.publish = async () => { await wait.stop(); };
    const pending = sample.journal.prepare(token, checkpoint, requestId);
    await wait.seen;
    const other = sample.reopen();
    expect(await other.inspect()).toEqual(unavailable);
    expect(await other.reserve(source)).toBeUndefined();
    wait.leave();
    expect(await pending).toBe(true);
    expect(await other.inspect()).toEqual({ phase: 'prepared', held: true });
  });

  // never follow an alias, a new private inode, a shared mode, or a linked journal file
  it.each(['mode', 'rename', 'symlink', 'journal-symlink'])('fails closed on %s takeover', async kind => {
    const sample = fixture();
    await reserve(sample);
    // alter one filesystem identity without touching state outside the fixture
    if (kind === 'mode') await chmod(directory.path, 0o755);
    else if (kind === 'journal-symlink') {
      const displaced = join(parent, 'moved-journal.json');
      await rename(journalFile, displaced);
      await symlink(displaced, journalFile);
    } else {
      const displaced = join(parent, 'moved-directory');
      await rename(directory.path, displaced);
      // even an alias to the original inode is not an exact ownership path
      if (kind === 'rename') await mkdir(directory.path, { mode: 0o700 });
      else await symlink(displaced, directory.path);
    }
    expect(await sample.reopen().inspect()).toEqual(unavailable);
    expect(await sample.reopen().withReleased(() => undefined)).toBe(false);
    expect(sample.write).not.toHaveBeenCalled();
  });

  // corrupt or foreign durable scope is not a new idle baseline
  it('rejects a different persisted account even when the thread and holder appear unchanged', async () => {
    const sample = fixture();
    await reserve(sample);
    const state = document();
    state.scope.accountDigest = '0'.repeat(64);
    await writeFile(journalFile, JSON.stringify(state));
    expect(await sample.reopen().inspect()).toEqual(unavailable);
    expect(await sample.reopen().reconcile('never-released', rawNoEffect)).toBe(false);
  });
});

describe('manual native context lifecycle', () => {
  // the expected historical generation is prepared before native compact and applied before terminal
  it('holds through applied and terminal receipts, and only releases after durable applied commit', async () => {
    const sample = fixture();
    const token = await dispatch(sample);
    const generation = document().active.restoreGeneration;
    const release = vi.fn(() => undefined);
    expect(await sample.journal.restoration(token, rawRequest)).toBeUndefined();
    expect(await sample.journal.apply()).toBe(false);
    sample.running();
    expect(await sample.journal.restoration(token, { observed: rawRequest.observed })).toBeUndefined();
    const restoration = await sample.journal.restoration(token, rawRequest);
    expect(restoration).toMatchObject({ generation, historicalJson: checkpoint, request: { compactTurnId: after.lastTurnId, nativeRequestId: 4 } });
    expect(await sample.journal.restoration(token, rawRequest)).toBeUndefined();
    sample.applied(appliedEvidence(restoration!));
    expect(await sample.journal.observeApplied(rawApplied)).toBe(true);
    expect(await sample.journal.inspect()).toEqual({ phase: 'dispatch-unknown', held: true });
    expect(await sample.journal.withReleased(release)).toBe(false);
    sample.terminal();
    expect(await sample.journal.reconcile('completed', rawTerminal)).toBe(true);
    expect(await sample.journal.inspect()).toEqual({ phase: 'complete', held: true });
    expect(await sample.journal.withReleased(release)).toBe(false);
    expect(await sample.journal.apply()).toBe(true);
    expect(await sample.journal.inspect()).toEqual({ phase: 'applied', held: false });
    expect(await sample.journal.withReleased(release)).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
    expect(sample.write).toHaveBeenCalledExactlyOnceWith(JSON.stringify(effectRequest));
    expect(await sample.journal.apply()).toBe(false);
    expect(await sample.journal.restoration(token, rawRequest)).toBeUndefined();
  });

  // no payload may masquerade as a different compaction, callback, historical input or generation
  it('refuses wrong callback, applied and terminal evidence without extending native execution', async () => {
    const sample = fixture();
    const token = await dispatch(sample);
    sample.running();
    sample.contextDrift({ requestDigest: '1'.repeat(64) });
    expect(await sample.journal.restoration(token, rawRequest)).toBeUndefined();
    sample.contextDrift({ threadId: 'foreign thread' });
    expect(await sample.journal.restoration(token, rawRequest)).toBeUndefined();
    sample.contextDrift({});
    const restoration = (await sample.journal.restoration(token, rawRequest))!;
    const receipt = appliedEvidence(restoration);
    // mutate one exact runtime coordinate at a time
    for (const change of [{ generation: '11111111-aaaa-4aaa-baaa-111111111111' }, { historicalDigest: '2'.repeat(64) }, { liveDigest: receipt.historicalDigest }, { windowId: 'wrong window' }, { nativeRequestId: 9 }, { threadId: 'foreign' }, { holder: { ...holder, generation: 'foreign' } }]) {
      sample.applied({ ...receipt, ...change });
      expect(await sample.journal.observeApplied(rawApplied)).toBe(false);
    }
    sample.applied(receipt);
    sample.terminal();
    expect(await sample.journal.reconcile('completed', rawTerminal)).toBe(false);
    expect(await sample.journal.observeApplied(rawApplied)).toBe(true);
    // terminal facts cannot be interchanged across the native trace
    for (const change of [{ windowId: 'another window' }, { compactTurnId: 'other turn' }, { qualifiedGeneration: '11111111-aaaa-4aaa-baaa-111111111111' }, { threadId: 'other' }, { after: { ...after, cursor: before.cursor } }]) {
      sample.terminalDrift(change);
      expect(await sample.journal.reconcile('completed', rawTerminal)).toBe(false);
    }
    expect(await sample.journal.reconcile('completed', { observed: rawTerminal.observed })).toBe(false);
    expect(await sample.journal.reconcile('never-released', rawNoEffect)).toBe(false);
    expect(await sample.journal.inspect()).toEqual({ phase: 'dispatch-unknown', held: true });
    expect(sample.write).toHaveBeenCalledTimes(1);
  });

  // losing the current role during async evidence inspection does not complete the attempt
  it('holds a disconnect across awaited terminal evidence', async () => {
    const sample = fixture();
    const token = await dispatch(sample);
    sample.running();
    sample.applied(appliedEvidence((await sample.journal.restoration(token, rawRequest))!));
    expect(await sample.journal.observeApplied(rawApplied)).toBe(true);
    sample.terminal();
    const wait = barrier();
    const recovery = sample.reopen({ async verifyCompletion(attempt, observation) {
      await wait.stop();
      return sample.options.verifyCompletion(attempt, observation);
    } });
    const pending = recovery.reconcile('completed', rawTerminal);
    await wait.seen;
    sample.change(undefined);
    wait.leave();
    expect(await pending).toBe(false);
    expect(await recovery.inspect()).toEqual({ phase: 'dispatch-unknown', held: true });
  });

  // a fresh controller can observe and persist exact native receipts but not create another write
  it('recovers unknown and complete stages without re-sending compact or context after restart', async () => {
    const sample = fixture();
    const token = await dispatch(sample);
    sample.running();
    const restoration = (await sample.journal.restoration(token, rawRequest))!;
    const receipt = appliedEvidence(restoration);
    sample.applied(receipt);
    sample.terminal(2);
    const restarted = sample.reopen();
    expect(await restarted.inspect()).toEqual({ phase: 'dispatch-unknown', held: true });
    expect(await restarted.dispatch(token)).toBe(false);
    expect(await restarted.restoration(token, rawRequest)).toBeUndefined();
    expect(await restarted.observeApplied(rawApplied)).toBe(true);
    expect(await restarted.reconcile('completed', rawTerminal)).toBe(true);
    const complete = sample.reopen();
    expect(await complete.inspect()).toEqual({ phase: 'complete', held: true });
    hooks.publish = () => { throw new Error('applied metadata not stored'); };
    expect(await complete.apply()).toBe(false);
    expect(await complete.inspect()).toEqual({ phase: 'complete', held: true });
    hooks.publish = undefined;
    sample.change({ scope, holder: { ...holder, generation: 'not this native process', controllerEpoch: 2 }, frontier: after, idle: true, activeTurnId: null, applied: receipt });
    expect(await complete.apply()).toBe(false);
    sample.terminal(2);
    expect(await complete.apply()).toBe(true);
    expect(await complete.withReleased(() => undefined)).toBe(true);
    sample.change({ scope, holder: { ...holder, controllerEpoch: 2 }, frontier: receipt.frontier, idle: false, activeTurnId: after.lastTurnId, applied: receipt });
    expect(await sample.reopen().withReleased(() => undefined)).toBe(false);
    sample.change({ scope, holder: { ...holder, controllerEpoch: 2 }, frontier: after, idle: true, activeTurnId: null });
    expect(await sample.reopen().inspect()).toEqual({ phase: 'applied', held: true });
    expect(await sample.reopen().withReleased(() => undefined)).toBe(false);
    expect(sample.write).toHaveBeenCalledTimes(1);
  });

  // a committed applied label cannot release a controller that disappeared during fsync
  it('withholds release when applied metadata commits after the current holder disconnects', async () => {
    const sample = fixture();
    const token = await dispatch(sample);
    sample.running();
    sample.applied(appliedEvidence((await sample.journal.restoration(token, rawRequest))!));
    expect(await sample.journal.observeApplied(rawApplied)).toBe(true);
    sample.terminal();
    expect(await sample.journal.reconcile('completed', rawTerminal)).toBe(true);
    const wait = barrier();
    hooks.publish = async () => { await wait.stop(); };
    const pending = sample.journal.apply();
    await wait.seen;
    sample.change(undefined);
    wait.leave();
    expect(await pending).toBe(false);
    expect(await sample.reopen().inspect()).toEqual({ phase: 'applied', held: true });
    expect(await sample.reopen().withReleased(() => undefined)).toBe(false);
    expect(sample.write).toHaveBeenCalledTimes(1);
  });

  // subsequent helper capture can access only the newest verified historical handoff under its own hold
  it('retains exactly one applied checkpoint and binds it to the next reservation', async () => {
    const sample = fixture();
    const token = await dispatch(sample);
    sample.running();
    const restoration = (await sample.journal.restoration(token, rawRequest))!;
    sample.applied(appliedEvidence(restoration));
    expect(await sample.journal.observeApplied(rawApplied)).toBe(true);
    sample.terminal();
    expect(await sample.journal.reconcile('completed', rawTerminal)).toBe(true);
    expect(await sample.journal.apply()).toBe(true);
    expect(await sample.journal.reserve({ ...source, historyDigest: after.historyDigest })).toBeUndefined();
    const next = (await sample.journal.reserve({ ...source, historyDigest: after.historyDigest, previousCheckpointDigest: restoration.historicalDigest }))!;
    expect(await sample.journal.helperHistory(next)).toEqual({ previous: checkpoint });
    expect((await readFile(journalFile, 'utf8')).match(/"phase":"applied"/gu)).toHaveLength(1);
    expect(await sample.reopen().inspect()).toEqual({ phase: 'held', held: true });
  });
});

const actualCold = Object.freeze({ observed: 'independently verified cold application and prior physical retirement' });

// qualify one original retained operation before considering any replacement holder
async function retained(sample: ReturnType<typeof fixture>) {
  const token = await dispatch(sample);
  sample.running();
  const restoration = (await sample.journal.restoration(token, rawRequest))!;
  const receipt = appliedEvidence(restoration);
  sample.applied(receipt);
  expect(await sample.journal.observeApplied(rawApplied)).toBe(true);
  sample.terminal();
  expect(await sample.journal.reconcile('completed', rawTerminal)).toBe(true);
  expect(await sample.journal.apply()).toBe(true);
  return receipt;
}

// use a different physical process and intentionally reset both holder-local counters
function coldCandidate(receipt: { historicalDigest: string | null }, number: 1 | 2): CodexCompactionCurrent {
  const nextHolder = { holderId: 'cold-fixture-holder', generation: `cold-fixture-birth-${number}`, controllerEpoch: 1 };
  const coldApplied: CodexCompactionColdAppliedEvidence = { holder: nextHolder, threadId: scope.threadId, turnId: null, reason: 'resume',
    sourceId: 'rac.console', windowId: `cold-fixture-window-${number}`, nativeRequestId: number, generation: `22222222-0000-4000-8000-00000000000${number}`,
    historicalDigest: receipt.historicalDigest, liveDigest: '0'.repeat(64), sequence: 1 };
  return { scope, holder: nextHolder, frontier: { ...after, revision: number === 1 ? 1 : 0, cursor: number === 1 ? 2 : 1 },
    idle: true, activeTurnId: null, coldApplied };
}

// project only the independently verified synthetic source, retirement and selected profile/catalog receipt
function coldEvidence(expected: CodexCompactionColdExpectation): CodexCompactionColdBaseline {
  const applied = expected.candidate.coldApplied!;
  // keep the two fixture history modes distinct
  if (expected.retained === null && applied.historicalDigest === null) return { scope: expected.scope,
    retained: null, previous: expected.previous, applied: { ...applied, historicalDigest: null },
    frontier: expected.candidate.frontier, retirementDigest: '1'.repeat(64), selectionDigest: '2'.repeat(64),
    sourceJournalSha256: '3'.repeat(64), priorActivationSha256: '4'.repeat(64) };
  if (expected.retained === null || expected.previous.generation === null || applied.historicalDigest === null) throw new Error('fixture cold mode changed');
  return { scope: expected.scope, retained: expected.retained,
    previous: { ...expected.previous, generation: expected.previous.generation }, applied: { ...applied, historicalDigest: applied.historicalDigest },
    frontier: expected.candidate.frontier, retirementDigest: '1'.repeat(64), selectionDigest: '2'.repeat(64) };
}

// emulate an independent verifier that never confuses disk or echoed callback data with evidence
function coldVerifier(expected: CodexCompactionColdExpectation, observation: unknown) {
  return observation === actualCold ? coldEvidence(expected) : undefined;
}

describe('Codex Conductor qualified cold compaction baseline', () => {
  it('preserves the original applied checkpoint through low-cursor rebind, restart and a second cold owner', async () => {
    const sample = fixture();
    const receipt = await retained(sample);
    const original = document().retained;
    // read the existing version-one journal even if it predates the optional cold record
    const old = document();
    delete old.cold;
    await writeFile(journalFile, JSON.stringify(old));
    expect(await sample.reopen().inspect()).toEqual({ phase: 'applied', held: false });

    const first = coldCandidate(receipt, 1);
    const verifier = vi.fn(coldVerifier);
    const release = vi.fn<NonNullable<CodexConductorCompactionOptions['verifyRelease']>>(() => true);
    const firstJournal = sample.reopen({ verifyColdRestoration: verifier, verifyRelease: release });
    sample.change(first);
    const action = vi.fn(() => undefined);
    expect(await firstJournal.withReleased(action)).toBe(false);
    expect(await firstJournal.rebindCold(actualCold)).toBe(true);
    expect(verifier.mock.calls[0]?.[0]).toMatchObject({ scope, previous: { holder, frontier: after, baselineDigest: null }, candidate: first });
    expect(document().retained).toEqual(original);
    const firstCold = document().cold;
    expect(firstCold).toMatchObject({ scope, retained: { operationId: receipt.operationId, generation: receipt.generation, checkpointDigest: receipt.historicalDigest },
      applied: first.coldApplied, frontier: first.frontier });
    const restarted = sample.reopen({ verifyColdRestoration: verifier, verifyRelease: release });
    expect(await restarted.withReleased(action)).toBe(true);
    expect(release.mock.lastCall?.[1]).toMatchObject({ applied: receipt, cold: firstCold });
    expect(await restarted.rebindCold(actualCold)).toBe(false);
    // a replacement controller may read the same new physical proof after more frames
    sample.change({ ...first, holder: { ...first.holder, controllerEpoch: 8 }, frontier: { ...first.frontier, cursor: 4 } });
    expect(await restarted.withReleased(action)).toBe(true);
    // the old process cannot reacquire release by proving only its superseded compaction receipt
    sample.terminal();
    expect(await restarted.withReleased(action)).toBe(false);

    const second = coldCandidate(receipt, 2);
    sample.change(second);
    expect(await restarted.rebindCold(actualCold)).toBe(true);
    expect(verifier.mock.lastCall?.[0].previous).toMatchObject({ holder: first.holder, frontier: first.frontier,
      generation: first.coldApplied?.generation, baselineDigest: createHash('sha256').update(JSON.stringify(firstCold)).digest('hex') });
    expect(document().retained).toEqual(original);
    expect(document().cold).toMatchObject({ applied: second.coldApplied, frontier: second.frontier });
    expect(await sample.reopen({ verifyColdRestoration: verifier, verifyRelease: release }).withReleased(action)).toBe(true);
    expect(action).toHaveBeenCalledTimes(3);
    expect(sample.write).toHaveBeenCalledExactlyOnceWith(JSON.stringify(effectRequest));
    // the next real compaction, not cold rebind, gets a new opaque hold and the same historical bytes
    const next = await restarted.reserve({ ...source, historyDigest: second.frontier.historyDigest, previousCheckpointDigest: receipt.historicalDigest });
    expect(await restarted.helperHistory(next!)).toEqual({ previous: checkpoint });
  });

  it('requires actual prior retirement and selected catalog proof even with a matching live cold receipt', async () => {
    const sample = fixture();
    const receipt = await retained(sample);
    sample.change(coldCandidate(receipt, 1));
    let retired = false;
    let catalog = false;
    // a callback from the prover describes effects only after both independent checks are accepted
    const verify = vi.fn((expected: CodexCompactionColdExpectation, observation: unknown) =>
      retired && catalog ? coldVerifier(expected, observation) : undefined);
    const journal = sample.reopen({ verifyColdRestoration: verify });
    const old = await readFile(journalFile, 'utf8');
    expect(await journal.rebindCold(actualCold)).toBe(false);
    retired = true;
    expect(await journal.rebindCold(actualCold)).toBe(false);
    catalog = true;
    expect(await journal.rebindCold({ ...actualCold })).toBe(false);
    expect(await readFile(journalFile, 'utf8')).toBe(old);
    expect(await journal.rebindCold(actualCold)).toBe(true);
    expect(await sample.reopen({ verifyRelease: () => false }).withReleased(() => undefined)).toBe(false);
  });

  it('rejects malformed, cross-scope, wrong-holder, wrong-history and replayed receipts', async () => {
    const sample = fixture();
    const receipt = await retained(sample);
    const candidate = coldCandidate(receipt, 1);
    sample.change(candidate);
    const initial = await readFile(journalFile, 'utf8');
    let mutate = (value: CodexCompactionColdBaseline): unknown => value;
    const journal = sample.reopen({ verifyColdRestoration: expected => mutate(coldEvidence(expected)) });
    const changes: Array<(value: CodexCompactionColdBaseline) => unknown> = [
      value => ({ ...value, scope: { ...value.scope, accountDigest: 'e'.repeat(64), model: 'other', effort: 'low' } }),
      value => ({ ...value, retained: { ...value.retained, checkpointDigest: 'b'.repeat(64) } }),
      value => ({ ...value, previous: { ...value.previous, holder: { ...holder, generation: 'invented-predecessor' } } }),
      value => ({ ...value, applied: { ...value.applied, holder: { ...candidate.holder, generation: 'forged-new-holder' } } }),
      value => ({ ...value, applied: { ...value.applied, windowId: 'other-window', nativeRequestId: 50 } }),
      value => ({ ...value, applied: { ...value.applied, turnId: 'invented-turn' } }),
      value => ({ ...value, applied: { ...value.applied, generation: receipt.generation } }),
      value => ({ ...value, applied: { ...value.applied, historicalDigest: 'f'.repeat(64) } }),
      value => ({ ...value, frontier: { ...value.frontier, cursor: value.frontier.cursor - 1 } }),
    ];
    // each fault must stay held without replacing any durable evidence
    for (const change of changes) {
      mutate = change;
      expect(await journal.rebindCold(actualCold)).toBe(false);
      expect(await journal.withReleased(() => undefined)).toBe(false);
    }
    expect(await readFile(journalFile, 'utf8')).toBe(initial);
    expect(sample.write).toHaveBeenCalledTimes(1);
  });

  it('cannot replace active unknown work, invent a live applied receipt or initialize a missing baseline', async () => {
    const sample = fixture();
    const verify = vi.fn(coldVerifier);
    const journal = sample.reopen({ verifyColdRestoration: verify });
    const receipt = await retained(sample);
    const candidate = coldCandidate(receipt, 1);
    sample.change({ ...candidate, coldApplied: undefined });
    expect(await journal.rebindCold(actualCold)).toBe(false);
    expect(verify).not.toHaveBeenCalled();

    sample.terminal();
    const token = (await sample.journal.reserve({ ...source, historyDigest: after.historyDigest, previousCheckpointDigest: receipt.historicalDigest }))!;
    expect(await sample.journal.prepare(token, checkpoint, 'rac-conductor-1-12')).toBe(true);
    expect(await sample.journal.dispatch(token)).toBe(true);
    sample.change(candidate);
    expect(await journal.rebindCold(actualCold)).toBe(false);
    expect(verify).not.toHaveBeenCalled();
    expect(await journal.inspect()).toEqual({ phase: 'dispatch-unknown', held: true });
    expect(await journal.reconcile('completed', actualCold)).toBe(false);
    await unlink(journalFile);
    expect(await journal.rebindCold(actualCold)).toBe(false);
    expect(await journal.inspect()).toEqual(unavailable);
    expect(sample.write).toHaveBeenCalledTimes(2);
  });

  it('rebinds first and repeated empty cold owners before the first real compact', async () => {
    const sample = fixture();
    const verify = vi.fn(coldVerifier);
    expect(await sample.journal.initialize()).toBe(true);
    const first = { ...coldCandidate({ historicalDigest: null }, 1), frontier: { ...before, revision: 1, cursor: 2 } };
    const second = { ...coldCandidate({ historicalDigest: null }, 2), frontier: { ...before, revision: 1, cursor: 2 } };
    const book = sample.reopen({ verifyColdRestoration: verify,
      // correlate only the actual simulated second owner's manual dispatch and terminal
      verifyContextRequest: (attempt, observation) => {
        const found = sample.options.verifyContextRequest(attempt, observation) as CodexCompactionContextRequest | undefined;
        return found === undefined ? undefined : { ...found, holder: second.holder };
      },
      verifyCompletion: (attempt, observation) => {
        const found = sample.options.verifyCompletion(attempt, observation) as CodexCompactionCompletionEvidence | undefined;
        return found === undefined ? undefined : { ...found, holder: second.holder, before: second.frontier };
      },
    });
    sample.change(first);
    expect(await book.rebindCold(actualCold)).toBe(false);
    expect(verify).not.toHaveBeenCalled();
    expect(await book.rebindCold(actualCold, holder)).toBe(true);
    expect(document().cold.previous).toEqual({ holder, generation: null, frontier: null, baselineDigest: null });
    sample.change(second);
    expect(await book.withReleased(() => undefined)).toBe(false);
    expect(await book.rebindCold(actualCold, first.holder)).toBe(true);
    expect(document().cold.previous).toMatchObject({ holder: first.holder, generation: first.coldApplied!.generation });
    expect(document().retained).toBeNull();
    expect(sample.write).not.toHaveBeenCalled();
    const token = (await book.reserve({ ...source, historyDigest: second.frontier.historyDigest }))!;
    expect(await book.helperHistory(token)).toEqual({ previous: null });
    expect(await book.prepare(token, checkpoint, requestId)).toBe(true);
    expect(await book.dispatch(token)).toBe(true);
    const running = { scope, holder: second.holder, frontier: { ...second.frontier, cursor: 15 }, idle: false, activeTurnId: after.lastTurnId };
    sample.change(running);
    const application = { ...appliedEvidence((await book.restoration(token, rawRequest))!), frontier: { ...second.frontier, cursor: 17 } };
    sample.applied(application);
    sample.change({ ...running, frontier: application.frontier, applied: application });
    expect(await book.observeApplied(rawApplied)).toBe(true);
    sample.change({ ...running, frontier: after, applied: application, activeTurnId: null, idle: true });
    expect(await book.reconcile('completed', rawTerminal)).toBe(true);
    expect(await book.apply()).toBe(true);
    expect(document().cold).toBeNull();
    expect(document().retained.observedApplied).toEqual(application);
    expect(sample.write).toHaveBeenCalledExactlyOnceWith(JSON.stringify(effectRequest));
  });

  it('does not commit verification after the live frontier or owner changes during its await', async () => {
    const sample = fixture();
    const receipt = await retained(sample);
    const first = coldCandidate(receipt, 1);
    sample.change(first);
    const wait = barrier();
    const journal = sample.reopen({ async verifyColdRestoration(expected, observation) {
      await wait.stop();
      return coldVerifier(expected, observation);
    } });
    const before = await readFile(journalFile, 'utf8');
    const pending = journal.rebindCold(actualCold);
    await wait.seen;
    sample.change({ ...first, frontier: { ...first.frontier, cursor: first.frontier.cursor + 1 } });
    wait.leave();
    expect(await pending).toBe(false);
    expect(await readFile(journalFile, 'utf8')).toBe(before);
    expect(await journal.withReleased(() => undefined)).toBe(false);
    expect(sample.write).toHaveBeenCalledTimes(1);
  });

  it('withholds a persisted cold proof after fsync-time revocation and requires fresh release evidence on restart', async () => {
    const sample = fixture();
    const receipt = await retained(sample);
    const candidate = coldCandidate(receipt, 1);
    sample.change(candidate);
    const wait = barrier();
    // disconnect only once the authenticated replacement has reached the real writer boundary
    hooks.publish = async body => { if (JSON.parse(body).cold != null) await wait.stop(); };
    const journal = sample.reopen({ verifyColdRestoration: coldVerifier });
    const pending = journal.rebindCold(actualCold);
    await wait.seen;
    sample.change(undefined);
    wait.leave();
    expect(await pending).toBe(false);
    expect(document().cold.applied).toEqual(candidate.coldApplied);
    expect(await sample.reopen().withReleased(() => undefined)).toBe(false);
    sample.change(candidate);
    expect(await sample.reopen({ verifyRelease: () => false }).withReleased(() => undefined)).toBe(false);
    // changed native history at the same local revision cannot impersonate the committed source
    sample.change({ ...candidate, frontier: { ...candidate.frontier, historyDigest: '3'.repeat(64) } });
    expect(await sample.reopen().withReleased(() => undefined)).toBe(false);
    expect(sample.write).toHaveBeenCalledTimes(1);
  });
});
