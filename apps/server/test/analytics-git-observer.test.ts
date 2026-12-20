import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitAnalyticsObserver, gitPollFreshness, probeGitWorktree, type GitObservation, type GitObservationOptions } from '../src/analytics/git-observer.js';
import { AnalyticsJournal } from '../src/analytics/journal.js';
import { DiscoveryService, type WorktreeInventoryEvent } from '../src/discovery/service.js';
import type { WorktreeEntry } from '../src/git/worktrees.js';
import { testProject } from './helpers/config.js';

const directories: string[] = [];
const observers: GitAnalyticsObserver[] = [];
const period = 60_000;
const day = 24 * 60 * period;

// isolate git writes and timers from the local installation
async function cleanup(): Promise<void> {
  // close test observers before restoring the real clock
  for (const observer of observers.splice(0)) observer.close();
  vi.useRealTimers();
  // remove only owned temporary trees
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
}

afterEach(cleanup);

// use a synthetic key projector and recorder without touching durable analytics
function capture(options: Partial<GitObservationOptions> = {}) {
  const frames: GitObservation[] = [];
  const record = vi.fn(async (row: GitObservation) => { frames.push(row); return true; });
  const observer = new GitAnalyticsObserver({ project, record, refresh: async () => undefined, ...options });
  observers.push(observer);
  // return settled rows only
  const samples = () => frames.filter(row => row.type === 'observation');
  // expose coverage transitions independent from worktree labels
  const gaps = () => frames.filter(row => row.type === 'gap');
  return { frames, observer, record, samples, gaps };
}

// make stable fixture keys without retaining their source values
function project(domain: string, ...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify([domain, ...parts])).digest('hex');
}

// construct a private discovery publication without any user text
function publication(revision: number, paths: readonly string[], at = Date.now(), complete = true, repository = '/synthetic/.git'): WorktreeInventoryEvent {
  return { type: 'published', inventory: { revision, at, projects: [{ id: 'proj', repository, complete, worktrees: paths.map(path => { /* project the synthetic wire id */ return { id: `proj:${path}`, path }; }) }] } };
}

// execute only fixture git writes in a fresh temporary repository
function git(cwd: string, ...args: string[]): string {
  return execFileSync('/usr/bin/git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

// build an exact linked worktree fixture rather than provider history
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-analytics-git-')));
  directories.push(root);
  const checkout = join(root, 'main');
  const linked = join(root, 'linked');
  await mkdir(checkout);
  git(checkout, 'init', '-q', '-b', 'main');
  git(checkout, 'config', 'user.email', 'test@example.com');
  git(checkout, 'config', 'user.name', 'Git Test');
  git(checkout, 'config', 'commit.gpgsign', 'false');
  git(checkout, 'commit', '-q', '--allow-empty', '-m', 'fixture baseline');
  git(checkout, 'worktree', 'add', '-q', '-b', 'linked', linked);
  return { checkout, linked, repository: join(checkout, '.git') };
}

describe('Git analytics observation', () => {
  // prove both managed worktrees see the same hash without making authorship claims
  it('baselines two real worktrees and projects separate global and scoped candidate keys', async () => {
    const { checkout, linked, repository } = await fixture();
    const { observer, frames, samples } = capture();
    observer.inventory(publication(1, [checkout, linked], Date.now(), true, repository));
    observer.tick();
    await vi.waitFor(() => expect(samples()).toHaveLength(2));
    expect(samples().every(row => row.baseline && row.candidates.length === 0)).toBe(true);

    git(checkout, 'commit', '-q', '--allow-empty', '-m', 'fixture private commit message');
    const head = git(checkout, 'rev-parse', 'HEAD');
    git(linked, 'merge', '-q', '--ff-only', 'main');
    observer.tick();
    await vi.waitFor(() => expect(samples()).toHaveLength(4));
    const candidates = samples().slice(2).flatMap(row => row.candidates);
    expect(candidates).toHaveLength(2);
    expect(candidates[0]!.global).toBe(candidates[1]!.global);
    expect(candidates[0]!.worktree).not.toBe(candidates[1]!.worktree);
    expect(new Set(samples().slice(2).map(row => row.worktree))).toEqual(new Set([project('worktree', `proj:${checkout}`), project('worktree', `proj:${linked}`)]));
    expect(JSON.stringify(frames)).not.toContain(head);
    expect(JSON.stringify(frames)).not.toContain(checkout);
    expect(JSON.stringify(frames)).not.toContain('fixture private commit message');

    // restarting observation establishes a baseline without counting current history
    observer.close();
    const restarted = capture();
    restarted.observer.inventory(publication(1, [checkout, linked], Date.now(), true, repository));
    restarted.observer.tick();
    await vi.waitFor(() => expect(restarted.samples()).toHaveLength(2));
    expect(restarted.samples().every(row => row.baseline && row.candidates.length === 0)).toBe(true);
  });

  // show an over-cap range as a discontinuity rather than a truncated count
  it('rebaselines capped traversal and rejects a mismatched repository', async () => {
    const { checkout, repository } = await fixture();
    const target = { id: `proj:${checkout}`, path: checkout, project: 'proj', repository };
    const baseline = await probeGitWorktree(target);
    expect(baseline?.baseline).toBe(true);
    const first = git(checkout, 'rev-parse', 'HEAD');
    const stream = Array.from({ length: 201 }, (_, index) => {
      // use a tiny deterministic fast import history with no authored content
      return `commit refs/heads/main\ncommitter Test <test@example.com> ${1_700_000_000 + index} +0000\ndata 0\n${index === 0 ? `from ${first}\n` : ''}\n`;
    }).join('');
    execFileSync('/usr/bin/git', ['-C', checkout, 'fast-import', '--quiet', '--force'], { input: stream, stdio: ['pipe', 'pipe', 'pipe'] });
    const rejected = await probeGitWorktree({ ...target, repository: '/wrong/.git' }, baseline?.cursor);
    expect(rejected).toBeUndefined();
    const capped = await probeGitWorktree(target, baseline?.cursor);
    expect(capped).toMatchObject({ baseline: true, candidates: [], gap: 'enumeration' });
    expect(capped?.cursor.baseline).toBe(capped?.cursor.head);
  });

  // confirm filesystem incarnation instead of trusting a reused wire id
  it('requires a new baseline when the same linked path is recreated', async () => {
    const { checkout, linked, repository } = await fixture();
    const target = { id: `proj:${linked}`, path: linked, project: 'proj', repository };
    const before = await probeGitWorktree(target);
    expect(before).toBeDefined();
    git(checkout, 'worktree', 'remove', linked);
    git(checkout, 'worktree', 'add', '-q', linked, 'linked');
    const after = await probeGitWorktree(target, before?.cursor);
    expect(after).toMatchObject({ baseline: true, candidates: [], gap: 'incarnation' });
    expect(after?.cursor.incarnation).not.toBe(before?.cursor.incarnation);
  });

  // the observer cannot advance after a rejected candidate frame
  it('retries the same unacknowledged frame without losing the previous cursor', async () => {
    vi.useFakeTimers();
    const cursors: Array<string | undefined> = [];
    const rows: GitObservation[] = [];
    const probe: GitObservationOptions['probe'] = async (target, cursor) => {
      cursors.push(cursor?.head);
      return { ...synthetic(target.path, cursor?.head === undefined ? 'baseline' : 'second'), baseline: cursor === undefined, candidates: cursor === undefined ? [] : ['second'] };
    };
    const { observer } = capture({ probe, record: async row => {
      // refuse one candidate transaction without acknowledging it
      rows.push(row);
      return rows.filter(candidate => candidate.type === 'observation' && candidate.candidates.length > 0).length !== 1 || row.type !== 'observation';
    } });
    observer.inventory(publication(1, ['/fixture']));
    // each tick processes one observation at the same synthetic wall clock
    for (let index = 0; index < 3; index += 1) {
      observer.tick();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(cursors).toEqual([undefined, 'baseline', 'baseline']);
    const attempts = rows.filter(row => row.type === 'observation' && row.candidates.length > 0);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toEqual(attempts[1]);
  });

  // reject frames invalidated after projection but before journal linearization
  it.each([true, false])('does not append or advance a queued stale frame with invalidation=%s', async invalidate => {
    vi.useFakeTimers();
    const cursors: Array<string | undefined> = [];
    const durable: GitObservation[] = [];
    let complete!: () => void;
    let entered!: () => void;
    const queued = new Promise<void>(resolve => { entered = resolve; });
    const stalled = new Promise<void>(resolve => { complete = resolve; });
    let candidateFrames = 0;
    const { observer } = capture({
      probe: async (target, cursor) => {
        cursors.push(cursor?.head);
        // only a previously acknowledged baseline can introduce a candidate
        const result = synthetic(target.path, cursor === undefined ? 'baseline' : 'new-head');
        return { ...result, baseline: cursor === undefined, candidates: cursor === undefined ? [] : ['new-commit'] };
      },
      record: async (row, authorized) => {
        // suspend the first candidate after the observer handed it to the sink
        if (row.type === 'observation' && row.candidates.length && ++candidateFrames === 1) { entered(); await stalled; }
        // consult the captured authority at the simulated append point
        if (authorized !== undefined && !authorized()) return false;
        durable.push(row);
        return true;
      }
    });
    observer.inventory(publication(1, ['/fixture']));
    observer.tick();
    await vi.advanceTimersByTimeAsync(0);
    expect(durable).toHaveLength(1);
    observer.tick();
    await queued;
    // test both explicit revocation and a superseding complete publication
    if (invalidate) observer.inventory({ type: 'invalidated' });
    observer.inventory(publication(2, ['/fixture']));
    complete();
    await vi.advanceTimersByTimeAsync(0);
    expect(durable).toHaveLength(1);
    observer.tick();
    await vi.advanceTimersByTimeAsync(0);
    expect(cursors).toEqual([undefined, 'baseline', 'baseline']);
    expect(durable).toHaveLength(2);
    expect(durable[1]).toMatchObject({ type: 'observation', candidates: [{ global: expect.any(String), worktree: expect.any(String) }] });
  });

  // exercise the production journal's renewal and expiry rather than a fixture ledger
  it('renews commit deduplication through the advertised window and expires it safely', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-git-observation-ledger-'));
    directories.push(root);
    const start = Date.UTC(2026, 0, 1, 12);
    let now = start;
    const store = new AnalyticsJournal(root, () => now);
    try {
      await store.start();
      expect(store.available).toBe(true);
      const worktree = store.project('worktree', 'ledger-fixture')!;
      const global = store.project('git-commit', 'fixture-repo', 'fixture-commit')!;
      const scoped = store.project('git-worktree-commit', 'fixture-repo', 'ledger-fixture', 'fixture-commit')!;
      // repeat the same projected commit without inventing a new commit identity
      const frame = (at: number): GitObservation => ({
        type: 'observation', worktree, at, checkpoint: store.project('git-checkpoint', 'ledger-fixture', String(at))!, candidates: [{ global, worktree: scoped }], baseline: false
      });
      expect(await store.recordGit(frame(now))).toBe(true);
      const first = store.details({ from: now - 1000, to: now + 1000, group: 'global' }).events[0];
      expect(first).toMatchObject({ metric: 'commits', global: true, worktree });

      now = start + 364 * day;
      await store.checkpoint();
      expect(await store.recordGit(frame(now))).toBe(true);
      expect(store.details({ from: now - 1000, to: now + 1000, group: 'global' }).events).toEqual([]);
      expect(store.summary({ from: Date.UTC(2026, 0, 1), to: now + 1000, group: 'global' }).totals.commits.value).toBe(1);

      // only a non-overlapping horizon can count the resurfaced commit again
      now = start + 729 * day;
      await store.checkpoint();
      expect(await store.recordGit(frame(now))).toBe(true);
      const resurfaced = store.details({ from: now - 1000, to: now + 1000, group: 'global' }).events;
      expect(resurfaced).toHaveLength(1);
      expect(resurfaced[0]).toMatchObject({ metric: 'commits', global: true, worktree });
      expect(resurfaced[0]?.id).not.toBe(first?.id);
    } finally { await store.close(); }
  });
});

// generate metadata-only synthetic results for scheduler fixtures
function synthetic(path: string, head = 'one') {
  return { cursor: { repository: '/synthetic/.git', incarnation: path, baseline: 'one', head }, candidates: [], baseline: true };
}

// produce stable lexical identities for a fake inventory
function numbered(count: number): string[] {
  return Array.from({ length: count }, (_, index) => { return `/checkout-${String(index).padStart(3, '0')}`; });
}

describe('Git analytics coverage and authority', () => {
  // prove full rotations with slow jobs and no timestamp churn causing false gaps
  it.each([40, 64])('polls %i slow worktrees fairly within the supported freshness bound', async count => {
    vi.useFakeTimers();
    const paths = numbered(count);
    const starts = new Map<string, number[]>();
    let concurrent = 0;
    let peak = 0;
    const probe: GitObservationOptions['probe'] = async target => {
      concurrent += 1;
      peak = Math.max(peak, concurrent);
      const seen = starts.get(target.path) ?? [];
      seen.push(Date.now());
      starts.set(target.path, seen);
      // run close to the real per-job service budget
      await new Promise(resolve => { setTimeout(resolve, 4900); });
      concurrent -= 1;
      return synthetic(target.path);
    };
    const { observer, gaps } = capture({ probe });
    const rotation = Math.ceil(count / 16);
    const admitted = count === 64 ? [...paths, '/overflow'] : paths;
    const origin = Date.now();
    // run three complete inventory rotations
    for (let tick = 0; tick < rotation * 3; tick += 1) {
      observer.inventory(publication(tick + 1, admitted));
      observer.tick();
      await vi.advanceTimersByTimeAsync(period);
    }
    expect(peak).toBe(2);
    expect([...starts.keys()].sort()).toEqual(paths);
    const startsPerTick = new Map<number, number>();
    // each interval satisfies the contract including in-tick service lag
    for (const observations of starts.values()) {
      expect(observations.length).toBeGreaterThanOrEqual(3);
      expect(observations.length).toBeLessThanOrEqual(4);
      // a remainder may consume part of the next fair rotation
      for (const [index, observed] of observations.entries()) {
        const tick = Math.floor((observed - origin) / period);
        startsPerTick.set(tick, (startsPerTick.get(tick) ?? 0) + 1);
        // compare every successive pair after warm-up
        if (index > 0) expect(observed - observations[index - 1]!).toBeLessThanOrEqual(gitPollFreshness(count));
      }
    }
    expect(Math.max(...startsPerTick.values())).toBeLessThanOrEqual(16);
    expect(gitPollFreshness(count)).toBe(count === 40 ? 240_000 : 300_000);
    expect(observer.diagnostics().overflow).toBe(count === 64 ? 1 : 0);
    expect(observer.diagnostics().worktrees.filter(row => row.status === 'fresh')).toHaveLength(count);
    expect(observer.diagnostics().worktrees.filter(row => row.status === 'capacity')).toHaveLength(count === 64 ? 1 : 0);
    expect(gaps().map(row => row.reason)).toEqual(count === 64 ? ['capacity'] : []);
  });

  // an invalidation during a blocked scan cannot revive the same poll under new authority
  it('rejects stale results, treats failed lists as incomplete and retires only on complete omission', async () => {
    vi.useFakeTimers();
    let complete!: (check: ReturnType<typeof synthetic>) => void;
    const probe = vi.fn<NonNullable<GitObservationOptions['probe']>>();
    probe.mockImplementationOnce(async () => await new Promise(resolve => { complete = resolve; }));
    probe.mockImplementation(async target => synthetic(target.path));
    const { observer, samples, gaps } = capture({ probe });
    observer.inventory(publication(1, ['/fixture']));
    observer.tick();
    observer.inventory({ type: 'invalidated' });
    observer.inventory(publication(2, ['/fixture']));
    complete(synthetic('/fixture'));
    await vi.advanceTimersByTimeAsync(0);
    expect(samples()).toEqual([]);

    observer.tick();
    await vi.advanceTimersByTimeAsync(0);
    expect(samples()).toHaveLength(1);
    observer.inventory(publication(3, [], Date.now(), false));
    expect(gaps().filter(row => row.reason === 'retired')).toHaveLength(0);
    expect(observer.diagnostics().worktrees[0]?.status).toBe('inventory');
    observer.tick();
    await vi.advanceTimersByTimeAsync(0);
    expect(probe).toHaveBeenCalledTimes(2);
    observer.inventory(publication(2, []));
    expect(gaps().filter(row => row.reason === 'retired')).toHaveLength(0);
    observer.inventory(publication(4, []));
    expect(gaps().filter(row => row.reason === 'retired')).toHaveLength(1);
    expect(observer.diagnostics().worktrees).toEqual([]);
  });

  // a lingering child occupies its own slot but cannot allocate a third
  it('keeps poll misses independent of discovery freshness and holds lingering slots', async () => {
    vi.useFakeTimers();
    const paths = ['/held', '/other', '/peer'];
    const started: string[] = [];
    let finishHeld!: () => void;
    const probe: GitObservationOptions['probe'] = async target => {
      started.push(target.path);
      // hold a simulated timed-out child until the test reaps it
      if (target.path === '/held') {
        await new Promise<void>(resolve => { finishHeld = resolve; });
        return undefined;
      }
      await new Promise(resolve => { setTimeout(resolve, 4900); });
      return synthetic(target.path);
    };
    const { observer, gaps } = capture({ probe });
    // repeatedly publish valid inventory while one checkout misses its own deadline
    for (let tick = 0; tick < 4; tick += 1) {
      observer.inventory(publication(tick + 1, paths));
      observer.tick();
      await vi.advanceTimersByTimeAsync(period);
    }
    expect(started.filter(path => path === '/held')).toHaveLength(1);
    expect(started.filter(path => path !== '/held')).toHaveLength(8);
    expect(observer.diagnostics().worktrees.find(row => row.id === project('worktree', 'proj:/held'))?.status).toBe('missed');
    expect(gaps().some(row => row.reason === 'inventory')).toBe(false);
    finishHeld();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(day);
    observer.tick();
    expect(observer.diagnostics().worktrees.every(row => row.status === 'inventory')).toBe(true);
    expect(gaps().some(row => row.reason === 'inventory')).toBe(true);
  });

  // close global gaps only on evidence instead of assuming startup or stale state
  it('opens no startup gap and closes inventory and overflow after a complete recovery', async () => {
    vi.useFakeTimers();
    const paths = numbered(65);
    const { observer, frames, gaps } = capture({ probe: async target => {
      // successful probe establishes a baseline on a ready checkout
      return synthetic(target.path);
    } });
    observer.tick();
    await vi.advanceTimersByTimeAsync(0);
    expect(gaps()).toEqual([]);
    observer.inventory(publication(1, paths));
    expect(gaps().filter(row => row.worktree === undefined).map(row => row.reason)).toEqual(['capacity']);
    observer.inventory(publication(2, [], Date.now(), false));
    expect(gaps().filter(row => row.worktree === undefined).map(row => row.reason)).toEqual(['capacity', 'inventory']);
    expect(frames.filter(row => row.type === 'recovered')).toHaveLength(0);
    observer.inventory(publication(3, paths.slice(0, 64)));
    await vi.advanceTimersByTimeAsync(0);
    expect(frames.filter(row => row.type === 'recovered').map(row => row.reason)).toEqual(['inventory', 'capacity']);
    observer.inventory(publication(4, paths.slice(0, 64)));
    expect(frames.filter(row => row.type === 'recovered')).toHaveLength(2);
  });

  // an unchanged poll after rebaseline still publishes proven coverage recovery
  it('checkpoints the first healthy poll after an enumeration gap', async () => {
    vi.useFakeTimers();
    const probe = vi.fn<NonNullable<GitObservationOptions['probe']>>();
    probe.mockResolvedValueOnce(synthetic('/fixture'));
    probe.mockResolvedValueOnce({ ...synthetic('/fixture', 'new-head'), gap: 'enumeration' });
    probe.mockResolvedValue({ ...synthetic('/fixture', 'new-head'), baseline: false });
    const { observer, samples } = capture({ probe });
    observer.inventory(publication(1, ['/fixture']));
    // the fourth unchanged observation is redundant after recovery was acknowledged
    for (let tick = 0; tick < 4; tick += 1) {
      observer.tick();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(samples()).toHaveLength(3);
    expect(samples()[1]?.gap).toBe('enumeration');
    expect(samples()[2]).toMatchObject({ baseline: false, checkpoint: samples()[1]?.checkpoint });
    expect(samples()[2]?.gap).toBeUndefined();
  });

  // exercise actual discovery publication rather than just observer input fixtures
  it('publishes only accepted worktree scans and projects no custom labels', async () => {
    const { checkout, linked, repository } = await fixture();
    let complete!: (entries: WorktreeEntry[] | undefined) => void;
    let resumeFirst!: () => void;
    const firstStarted = new Promise<void>(resolve => { resumeFirst = resolve; });
    const entry = (path: string): WorktreeEntry => {
      // name only the identity that discovery needs
      return { path, detached: false, bare: false, locked: false, prunable: false };
    };
    const list = vi.fn<() => Promise<WorktreeEntry[] | undefined>>();
    list.mockImplementationOnce(async () => await new Promise(resolve => { complete = resolve; resumeFirst(); }));
    list.mockResolvedValueOnce([entry(checkout), entry(linked)]);
    list.mockResolvedValue(undefined);
    const discovery = new DiscoveryService(undefined, undefined, undefined, undefined, {}, [testProject({ path: checkout, identity: repository })], {
      // seed an otherwise valid label containing private synthetic text
      pins: async () => ({}), labels: async () => ({ [`proj:${checkout}`]: 'secret fixture label' })
    }, list);
    const events: WorktreeInventoryEvent[] = [];
    const detach = discovery.onWorktreeInventory(event => { events.push(event); });
    const blocked = discovery.worktrees();
    await firstStarted;
    discovery.invalidateWorktrees();
    await discovery.worktrees();
    complete([]);
    await blocked;
    expect(events.map(row => row.type)).toEqual(['invalidated', 'published']);
    expect(events[1]).toMatchObject({ type: 'published', inventory: { revision: 1, projects: [{ complete: true, worktrees: [{ path: checkout }, { path: linked }] }] } });
    expect(discovery.worktreesNow()[0]?.label).toBe('secret fixture label');
    expect(JSON.stringify(events)).not.toContain('secret fixture label');
    await discovery.worktrees(true);
    expect(events[2]).toMatchObject({ type: 'published', inventory: { revision: 2, projects: [{ complete: false, worktrees: [] }] } });
    detach();
    discovery.invalidateWorktrees();
    expect(events).toHaveLength(3);
  });
});

// reconcile exact projected durable scopes through the real conditional sink
it.each(['clean', 'dirty'] as const)('reconciles retained and omitted git outages after %s restart', async (stop) => {
  const root = await mkdtemp(join(tmpdir(), 'rac-analytics-git-coverage-'));
  directories.push(root);
  const origin = Date.UTC(2026, 5, 15);
  let now = origin;
  const writer = new AnalyticsJournal(root, () => now);
  await writer.start();
  const retained = writer.project('worktree', 'proj:/retained')!;
  const omitted = writer.project('worktree', 'proj:/omitted')!;
  const record = writer.recordGit.bind(writer);
  try {
    // record both exact global reasons and exact scoped outage families
    for (const reason of ['inventory', 'capacity'] as const) {
      expect(await record({ type: 'gap', reason, at: now })).toBe(true);
    }
    expect(await record({ type: 'gap', reason: 'poll', at: now, worktree: retained })).toBe(true);
    expect(await record({ type: 'gap', reason: 'missed', at: now, worktree: omitted })).toBe(true);
    // simulate a lost final checkpoint while preserving the acknowledged suffix
    if (stop === 'dirty') {
      const owner = writer as unknown as { fenced: () => Promise<void> };
      vi.spyOn(owner, 'fenced').mockRejectedValueOnce(new Error('synthetic dirty close'));
    }
  } finally {
    await writer.close();
  }
  now += period;
  const reader = new AnalyticsJournal(root, () => now);
  await reader.start();
  const observer = new GitAnalyticsObserver({
    now: () => now,
    project: reader.project.bind(reader),
    record: reader.recordGit.bind(reader),
    coverage: reader.openGitGaps.bind(reader),
    refresh: async () => undefined,
    probe: async (target) => synthetic(target.path)
  });
  observers.push(observer);
  try {
    expect(reader.openGitGaps()).toHaveLength(4);
    observer.inventory(publication(1, [], now - 5 * period));
    const incomplete = publication(2, ['/retained'], now);
    // a failed second project prevents an authoritative omission
    if (incomplete.type === 'published') {
      incomplete.inventory = { ...incomplete.inventory, projects: [
        ...incomplete.inventory.projects, { id: 'other', repository: '/opaque', complete: false, worktrees: [] }
      ] };
    }
    observer.inventory(incomplete);
    observer.tick();
    await vi.waitFor(() => {
      // a successful retained poll under partial inventory cannot heal durable coverage
      expect(observer.diagnostics().worktrees[0]?.status).toBe('fresh');
    });
    expect(reader.openGitGaps().some(gap => gap.worktree === retained)).toBe(true);
    expect(reader.openGitGaps().some(gap => gap.worktree === omitted)).toBe(true);
    expect(reader.openGitGaps().some(gap => gap.reason === 'capacity')).toBe(true);
    now += period;
    observer.inventory(publication(3, ['/retained'], now));
    await vi.waitFor(() => {
      expect(reader.openGitGaps()).toMatchObject([{ worktree: retained, reason: 'poll' }]);
    });
    observer.tick();
    await vi.waitFor(() => {
      expect(reader.openGitGaps()).toEqual([]);
      expect(observer.diagnostics().worktrees[0]?.status).toBe('fresh');
    });
    const history = reader.summary({ from: origin + period, to: now + 1, group: 'global' });
    expect(history.reasons).toContain('commit-coverage-gap');
    const latest = reader.summary({ from: now + 1, to: now + period, group: 'global' });
    expect(latest.reasons).not.toContain('commit-coverage-gap');
  } finally {
    observer.close();
    await reader.close();
  }
});
