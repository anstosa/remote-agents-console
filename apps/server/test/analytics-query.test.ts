import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { analyticsFact, type AnalyticsFact, type AnalyticsFilter } from '../src/analytics/events.js';
import { AnalyticsJournal, type AnalyticsCorrelation } from '../src/analytics/journal.js';
import { archiveFacts, dayMs, summarizeAnalytics, utcDay } from '../src/analytics/query.js';

const now = Date.UTC(2026, 5, 15, 14);
const day = utcDay(now);
const minute = 60_000;
const roots: string[] = [];
const journals: AnalyticsJournal[] = [];

// release only the fixture's descriptors and temporary roots
async function cleanup(): Promise<void> {
  // finish journal writes before removing fixture metadata
  for (const journal of journals.splice(0)) await journal.close();
  // remove only directories allocated by these tests
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
}
afterEach(cleanup);

// derive fixture identities without any prompt or display content
function key(id: string): string { return createHash('sha256').update(id).digest('base64url'); }

// open real scoped storage for details and coverage window checks
async function journal(clock = () => now): Promise<AnalyticsJournal> {
  const root = await mkdtemp(join(tmpdir(), 'rac-analytics-query-'));
  roots.push(root);
  const value = new AnalyticsJournal(root, clock);
  journals.push(value);
  await value.start();
  expect(value.available).toBe(true);
  return value;
}

// verify committed data instead of relying on the collector timer
async function persist(store: AnalyticsJournal, facts: AnalyticsFact[]): Promise<void> {
  const written = store.record({ facts });
  await store.flush();
  expect(await written).toBe(true);
}

// build an empty but ready reducer input for synthetic cohort tests
function summarize(facts: AnalyticsFact[], filter: AnalyticsFilter, extra: Partial<Parameters<typeof summarizeAnalytics>[0]> = {}) {
  return summarizeAnalytics({ facts, filter, archive: [], gaps: [], ready: true, startedAt: day - 364 * dayMs, now, ...extra });
}

describe('analytics scope and coverage windows', () => {
  // historical commit activity is not known zero before the first baseline
  it('keeps pre-baseline dates unavailable and the first measured day partial after restart', async () => {
    let clock = day - 2 * dayMs;
    const store = await journal(() => clock);
    const worktree = store.project('worktree', 'known')!;
    clock = now;
    expect(await store.recordGit({ type: 'observation', worktree, checkpoint: store.project('git-checkpoint', 'first-head')!, at: now, baseline: true, candidates: [] })).toBe(true);
    const before = { from: day - dayMs, to: day, group: 'global' as const, worktree };
    const today = { ...before, from: day, to: day + dayMs };
    expect(store.summary(before).totals.commits).toMatchObject({ value: null, quality: 'unavailable' });
    expect(store.summary(today).totals.commits).toMatchObject({ value: 0, quality: 'partial' });
    await store.close();
    const reopened = new AnalyticsJournal(store.directory, () => clock);
    journals.push(reopened);
    await reopened.start();
    expect(reopened.available).toBe(true);
    expect(reopened.summary(before).totals.commits).toMatchObject({ value: null, quality: 'unavailable' });
    expect(reopened.summary(today).totals.commits).toMatchObject({ value: 0, quality: 'partial' });
  });

  // a peer's baseline cannot grant commit coverage to a warming worktree
  it('keeps a newly admitted warming worktree null in grouped comparisons', () => {
    const tracked = key('tracked');
    const warming = key('warming');
    const filter = { from: day, to: day + dayMs, group: 'worktree' as const };
    const result = summarize([
      { id: key('tracked-prompt'), at: now, metric: 'prompts', value: 1, worktree: tracked },
      { id: key('warming-prompt'), at: now, metric: 'prompts', value: 1, worktree: warming }
    ], filter, {
      gitReady: true, gitScopes: [tracked], gitSince: new Map([[tracked, day]]),
      gitStatus: { inventoryAt: now, overflow: 0, worktrees: [{ id: tracked, status: 'fresh' }, { id: warming, status: 'warming' }] }
    });
    expect(result.totals.commits).toMatchObject({ value: 0, quality: 'partial' });
    expect(result.rows.find(row => row.id === warming)?.metrics.commits).toMatchObject({ value: null, quality: 'unavailable' });
    expect(result.rows.find(row => row.id === tracked)?.metrics.commits).toMatchObject({ value: 0, quality: 'observed' });
  });

  // each trend bucket has its own coverage boundary, not the whole query range
  it('keeps the day before Git qualification unavailable in a two-day trend', () => {
    const worktree = key('two-day-worktree');
    const previous = day - dayMs;
    const filter = { from: previous, to: day + dayMs, group: 'worktree' as const };
    const facts: AnalyticsFact[] = [
      { id: key('day-one-prompt'), at: previous + minute, worktree, metric: 'prompts', value: 1 },
      { id: key('day-two-prompt'), at: now + 1, worktree, metric: 'prompts', value: 1 }
    ];
    const result = summarize(facts, filter, { gitReady: true, gitScopes: [worktree], gitSince: new Map([[worktree, now]]) });
    expect(result.days).toHaveLength(2);
    expect(result.days[0]?.metrics.prompts).toMatchObject({ value: 1, quality: 'observed' });
    expect(result.days[0]?.metrics.commits).toMatchObject({ value: null, quality: 'unavailable' });
    expect(result.days[1]?.metrics.commits).toMatchObject({ value: 0, quality: 'partial' });
  });

  // a live outage does not retroactively reduce coverage of an older window
  it('keeps historical commit quality unchanged during an outage outside the filter', () => {
    const worktree = key('historical-worktree');
    const filter = { from: day - dayMs, to: day, group: 'worktree' as const };
    const facts: AnalyticsFact[] = [{ id: key('past-commit'), at: filter.from + minute, worktree, metric: 'commits', value: 1, global: true }];
    const baseline = { gitReady: true, gitScopes: [worktree], gitSince: new Map([[worktree, filter.from]]) };
    const healthy = summarize(facts, filter, baseline);
    const liveOutage = summarize(facts, filter, {
      ...baseline, gaps: [{ at: now, reason: 'inventory', family: 'commits' }],
      gitStatus: { overflow: 0, worktrees: [{ id: worktree, status: 'inventory' }] }
    });
    expect(healthy.totals.commits).toMatchObject({ value: 1, quality: 'observed' });
    expect(liveOutage.status).toBe(healthy.status);
    expect(liveOutage.reasons).toEqual(healthy.reasons);
    expect(liveOutage.totals.commits).toEqual(healthy.totals.commits);
    expect(liveOutage.days[0]?.metrics.commits).toEqual(healthy.days[0]?.metrics.commits);
  });

  // codex kind alone does not establish structured native coverage
  it('marks mixed codex transports partial but keeps the selected unsupported row unavailable', () => {
    const structured = key('structured');
    const tmux = key('tmux');
    const input: AnalyticsFact[] = [
      { id: key('tool'), at: now, metric: 'tools', value: 1, agent: structured, kind: 'codex', transport: 'structured', conversation: key('thread') },
      { id: key('prompt'), at: now, metric: 'prompts', value: 1, agent: tmux, kind: 'codex', transport: 'tmux' },
      { id: key('native-unavailable'), at: now, metric: 'nativeUnavailable', value: 1, agent: tmux, kind: 'codex', transport: 'tmux' }
    ];
    const filter = { from: day, to: day + dayMs, group: 'agent' as const };
    const global = summarize(input, filter);
    expect(global.totals.tools).toMatchObject({ value: 1, quality: 'partial' });
    expect(global.totals.turns).toMatchObject({ value: null, quality: 'unavailable' });
    expect(global.totals.peakAgents).toMatchObject({ value: null, quality: 'unavailable' });
    expect(global.rows.find(row => row.id === structured)?.metrics.tools).toMatchObject({ value: 1, quality: 'observed' });
    expect(global.rows.find(row => row.id === tmux)?.metrics.tools).toMatchObject({ value: null, quality: 'unavailable' });
    const selected = summarize(input, { ...filter, agent: tmux });
    expect(selected.totals.tools).toMatchObject({ value: null, quality: 'unavailable' });
    expect(selected.totals.activeConversations).toMatchObject({ value: null, quality: 'unavailable' });
    expect(selected.totals.prompts).toMatchObject({ value: 1, quality: 'observed' });
  });

  // archived capability evidence must survive expiration of native details
  it('marks measured tools and timing partial when an archived tmux omission overlaps', () => {
    const historical = day - 100 * dayMs;
    const worktree = key('archived-mixed-worktree');
    const archive = archiveFacts([
      { id: key('archived-codex-tool'), worktree, at: historical + minute, metric: 'tools', value: 1, kind: 'codex', transport: 'structured' },
      { id: key('archived-codex-response'), worktree, at: historical + minute, metric: 'firstResponseMs', value: 3 * minute, kind: 'codex', transport: 'structured' },
      { id: key('archived-tmux-omission'), worktree, at: historical + minute, metric: 'nativeUnavailable', value: 1, kind: 'codex', transport: 'tmux' }
    ]);
    const result = summarize([], { from: historical, to: historical + dayMs, group: 'worktree' }, { archive });
    expect(result.totals.tools).toMatchObject({ value: 1, quality: 'partial' });
    expect(result.totals.firstResponseMs).toMatchObject({ value: 3 * minute, samples: 1, quality: 'partial', approximate: true });
    expect(result.totals.turns).toMatchObject({ value: null, quality: 'unavailable' });
    expect(result.totals.workingMs).toMatchObject({ value: null, quality: 'unavailable' });
    expect(result.totals.peakAgents).toMatchObject({ value: null, quality: 'unavailable' });
    expect(result.rows[0]?.metrics.tools).toMatchObject({ value: 1, quality: 'partial' });
    expect(result.days[0]?.metrics.firstResponseMs).toMatchObject({ value: 3 * minute, quality: 'partial' });
  });
});

describe('independent analytics families', () => {
  const filter = { from: day, to: day + dayMs, group: 'global' as const };
  const unavailable = { value: null, quality: 'unavailable' };
  const familyMetrics = [
    'turns', 'completedTurns', 'failedTurns', 'cancelledTurns', 'workingMs', 'peakAgents', 'turnDurationMs',
    'firstResponseMs', 'tools', 'toolCompletions', 'failedTools', 'toolMs', 'conversationsStarted', 'activeConversations'
  ] as const;

  // each single receipt must leave unrelated proxy families unavailable
  it.each([
    { receipt: 'tools', observed: { tools: 1 } },
    { receipt: 'turns', observed: { turns: 1 } },
    { receipt: 'completedTurns', observed: { completedTurns: 1, failedTurns: 0, cancelledTurns: 0 } },
    { receipt: 'firstResponseMs', observed: { firstResponseMs: 1 } },
    { receipt: 'conversationsStarted', observed: { conversationsStarted: 1, activeConversations: 1 } },
    { receipt: 'toolCompletions', observed: { toolCompletions: 1 } },
    { receipt: 'failedTools', observed: { failedTools: 1 } },
    { receipt: 'toolMs', observed: { toolMs: 1 } }
  ] as const)('qualifies only the family of a $receipt receipt', ({ receipt, observed }) => {
    const conversation = receipt === 'tools' || receipt === 'conversationsStarted' ? key('native-thread') : undefined;
    const result = summarize([{ id: key(receipt), at: now, metric: receipt, value: 1, conversation }], filter);
    // assert all proxy families in totals and in the exact cohort
    for (const metric of familyMetrics) {
      const expected = (observed as Partial<Record<(typeof familyMetrics)[number], number>>)[metric];
      const reading = expected === undefined ? unavailable : { value: expected, quality: 'observed' };
      expect(result.totals[metric], metric).toMatchObject(reading);
      expect(result.rows[0]?.metrics[metric], metric).toMatchObject(reading);
    }
  });

  // only explicit tool terminal status can qualify an observed zero for failures
  it('counts a proven nonfailure without conflating it with a missing outcome', () => {
    const completion = { id: key('tool-ended'), at: now, metric: 'toolCompletions', value: 1 } as const;
    const known = { id: key('tool-ended-status'), at: now, metric: 'failedTools', value: 0 } as const;
    expect(summarize([completion], filter).totals.failedTools).toMatchObject(unavailable);
    expect(summarize([completion, known], filter).totals.failedTools).toMatchObject({ value: 0, quality: 'observed', samples: 1 });
  });

  // a mixed report cannot leak a receipt or marker across cohorts and dates
  it('scopes mixed transport and timing markers by group and UTC day', () => {
    const first = key('first-agent');
    const second = key('second-agent');
    const tool = { id: key('tool-other-day'), at: now - dayMs, metric: 'tools', value: 1, agent: first } as const;
    const response = { id: key('response'), at: now, metric: 'firstResponseMs', value: minute, agent: second } as const;
    const unrelated = { id: key('other-gap'), at: now, metric: 'timingUnavailable', value: 1, family: 'delivery', agent: first } as const;
    const omission = { id: key('other-tmux'), at: now, metric: 'prompts', value: 1, transport: 'tmux', agent: first } as const;
    const selected = { ...filter, from: day - dayMs, group: 'agent' as const };
    const result = summarize([tool, response, unrelated, omission], selected);
    expect(result.totals.tools).toMatchObject({ value: 1, quality: 'partial' });
    expect(result.totals.firstResponseMs).toMatchObject({ value: minute, quality: 'partial' });
    expect(result.rows.find(row => row.id === second)?.metrics.firstResponseMs).toMatchObject({ value: minute, quality: 'observed' });
    expect(result.rows.find(row => row.id === second)?.metrics.tools).toMatchObject(unavailable);
    expect(result.days[0]?.metrics.tools).toMatchObject({ value: 1, quality: 'observed' });
    expect(result.days[1]?.metrics.tools).toMatchObject(unavailable);
    expect(summarize([tool, response, unrelated, omission], { ...selected, agent: second }).reasons).toEqual([]);
    const clean = summarize([tool, response, unrelated], selected);
    expect(clean.totals.tools).toMatchObject({ value: 1, quality: 'observed' });
    expect(clean.days[1]?.metrics.firstResponseMs).toMatchObject({ value: minute, quality: 'partial' });
    expect(clean.totals).not.toHaveProperty('timingUnavailable');
  });

  // archived timing markers preserve their family and never act as a sample
  it('leaves terminal counts observed when only turn duration loses clock proof', () => {
    const historical = day - 100 * dayMs;
    const at = historical + minute;
    const archive = archiveFacts([
      { id: key('old-complete'), at, metric: 'completedTurns', value: 1 },
      { id: key('old-duration'), at, metric: 'turnDurationMs', value: minute },
      { id: key('old-marker'), at, metric: 'timingUnavailable', family: 'turn', value: 1 },
      { id: key('old-response'), at, metric: 'firstResponseMs', value: minute }
    ]);
    const result = summarize([], { ...filter, from: historical, to: historical + dayMs }, { archive });
    expect(archive.find(row => row.metric === 'timingUnavailable')?.family).toBe('turn');
    expect(result.reasons).toContain('timing-unavailable');
    expect(result.totals.completedTurns).toMatchObject({ value: 1, quality: 'observed' });
    expect(result.totals.turnDurationMs).toMatchObject({ value: minute, quality: 'partial', samples: 1 });
    expect(result.totals.firstResponseMs).toMatchObject({ value: minute, quality: 'observed' });
    expect(result.totals.workingMs).toMatchObject(unavailable);
    expect(result.totals.peakAgents).toMatchObject(unavailable);
  });

  // leave an unavailable peer last even when ascending by concurrency
  it('sorts exact work intervals ahead of unsupported cohorts', () => {
    const measured = key('working-agent');
    const unknown = key('tooling-agent');
    const result = summarize([
      { id: key('work-peak'), at: now, startedAt: now - minute, metric: 'workingMs', value: minute, agent: measured },
      { id: key('tool-peak'), at: now, metric: 'tools', value: 1, agent: unknown }
    ], { ...filter, group: 'agent', sort: 'peakAgents', direction: 'asc' });
    expect(result.rows.map(row => row.id)).toEqual([measured, unknown]);
    expect(result.rows[0]?.metrics.peakAgents).toMatchObject({ value: 1, samples: 1, quality: 'observed' });
    expect(result.rows[1]?.metrics.peakAgents).toMatchObject(unavailable);
  });
});

describe('analytics lifecycle measurements', () => {
  const filter = { from: day, to: day + dayMs, group: 'agent' as const };
  const first = key('pending-first');
  const second = key('pending-second');
  const scope = key('pending-worktree');
  const unavailable = { value: null, quality: 'unavailable' };

  // use opaque persisted metadata independently of dated scalar observations
  function correlation(family: AnalyticsCorrelation['family'], agent: string, extra: Partial<AnalyticsCorrelation> = {}): AnalyticsCorrelation {
    return {
      key: key(`${family}-${agent}`), family, agent, worktree: scope, kind: 'codex', transport: 'structured',
      clock: key('process-clock'), at: day - minute, monotonic: 400, deadline: now + minute, ...extra
    };
  }

  // gauge counts still see prior-day openings and do not subtract delivered or answered receipts
  it('reads scoped pending state only when the range contains now', () => {
    const correlations = [correlation('prompt', first), correlation('question', second), correlation('delivery', second)];
    const facts = [
      { id: key('prior-delivery'), at: now, metric: 'deliveredPrompts', value: 1, agent: second },
      { id: key('accepted-answer'), at: now, metric: 'answeredQuestions', value: 1, agent: second }
    ] as const;
    const result = summarize([...facts], { ...filter, sort: 'pendingPrompts' }, { correlations });
    expect(result.totals.pendingPrompts).toMatchObject({ value: 1, quality: 'observed' });
    expect(result.totals.pendingQuestions).toMatchObject({ value: 1, quality: 'observed' });
    expect(result.rows.map(row => row.id)).toEqual([first, second]);
    expect(result.rows[0]?.metrics.pendingQuestions).toMatchObject(unavailable);
    expect(result.rows[1]?.metrics.pendingPrompts).toMatchObject({ value: 0, quality: 'observed' });
    expect(result.days[0]?.metrics).not.toHaveProperty('pendingPrompts');
    expect(summarize([], { ...filter, agent: second, worktree: scope }, { correlations }).totals.pendingQuestions.value).toBe(1);
    expect(summarize([], { ...filter, kind: 'pi' }, { correlations }).totals.pendingQuestions).toMatchObject(unavailable);
    expect(summarize([], { ...filter, tool: 'shell' }, { correlations }).totals.pendingPrompts).toMatchObject(unavailable);
    expect(summarize([], { ...filter, from: day - dayMs, to: day }, { correlations }).totals.pendingPrompts).toMatchObject(unavailable);
    expect(summarize([], { ...filter, to: now }, { correlations }).totals.pendingQuestions).toMatchObject(unavailable);
  });

  // elapsed retention never invents cancellation, an answer or an exact zero
  it('degrades expired unresolved state without counting it as a terminal outcome', () => {
    const expired = { at: day - 94 * dayMs, deadline: day - 4 * dayMs };
    const correlations = [
      correlation('prompt', first, expired),
      correlation('question', first, { ...expired, expired: true, monotonic: 0 }),
      correlation('question', second)
    ];
    const result = summarize([], filter, { correlations });
    expect(result.reasons).toContain('pending-state-unavailable');
    expect(result.totals.pendingPrompts).toMatchObject(unavailable);
    expect(result.totals.pendingQuestions).toMatchObject({ value: 1, quality: 'partial' });
    expect(result.totals.cancelledPrompts).toMatchObject(unavailable);
    expect(result.totals.cancelledQuestions).toMatchObject(unavailable);
    expect(result.totals.unansweredQuestions).toMatchObject(unavailable);
    expect(summarize([], { ...filter, agent: second }, { correlations }).totals.pendingQuestions).toMatchObject({ value: 1, quality: 'observed' });
  });

  // logical terminal proof remains distinct from the availability of a clock pair
  it('keeps exact dismissals and failed prompts separate from answers and cancellations', () => {
    const result = summarize([
      { id: key('queued'), at: now, metric: 'queuedPrompts', value: 1 },
      { id: key('failed'), at: now, metric: 'failedPrompts', value: 1 },
      { id: key('dismissed'), at: now, metric: 'dismissedQuestions', value: 1 },
      { id: key('clock-gap'), at: now, metric: 'timingUnavailable', value: 1, family: 'question' }
    ], filter, { correlations: [] });
    expect(result.totals.queuedPrompts).toMatchObject({ value: 1, quality: 'observed' });
    expect(result.totals.failedPrompts).toMatchObject({ value: 1, quality: 'observed' });
    expect(result.totals.dismissedQuestions).toMatchObject({ value: 1, quality: 'observed' });
    expect(result.totals.answeredQuestions).toMatchObject(unavailable);
    expect(result.totals.humanResponseMs).toMatchObject(unavailable);
    expect(result.totals.pendingPrompts).toMatchObject({ value: 0, quality: 'observed' });
    expect(result.totals.pendingQuestions).toMatchObject({ value: 0, quality: 'observed' });
  });

  // private timing markers cannot persist arbitrary dimensions
  it('accepts only fixed timing families and strict metadata', () => {
    const marker = { id: key('marker'), at: now, metric: 'timingUnavailable', value: 1 };
    expect(analyticsFact.safeParse({ ...marker, family: 'question' }).success).toBe(true);
    expect(analyticsFact.safeParse({ ...marker, family: 'free-form sentinel' }).success).toBe(false);
    expect(analyticsFact.safeParse({ ...marker, family: 'question', model: 'raw provider model' }).success).toBe(false);
  });
});

describe('analytics details and distribution semantics', () => {
  // each daily drilldown exposes the same contribution as its summary
  it('clips a cross-midnight interval without dropping the earlier day', async () => {
    const store = await journal();
    const source: AnalyticsFact = { id: key('cross-midnight'), at: day + 20 * minute, startedAt: day - 10 * minute, metric: 'workingMs', value: 30 * minute, agent: key('actor'), conversation: key('cross-midnight-thread'), transport: 'structured', kind: 'codex' };
    await persist(store, [source]);
    const first = { from: day - dayMs, to: day, group: 'global' as const };
    const second = { from: day, to: day + dayMs, group: 'global' as const };
    expect(store.details(first).events).toEqual([{ ...source, at: day, value: 10 * minute }]);
    expect(store.details(second).events).toEqual([{ ...source, startedAt: day, value: 20 * minute }]);
    const earlier = store.summary(first);
    expect(earlier.totals.workingMs.value).toBe(10 * minute);
    expect(earlier.totals.peakAgents.value).toBe(1);
    expect(earlier.totals.activeConversations.value).toBe(1);
    expect(store.summary(second).totals.workingMs.value).toBe(20 * minute);
  });

  // globally repeated commits still count in their exact per-worktree views
  it('returns only globally first observations before a worktree is selected', async () => {
    const store = await journal();
    const worktree = key('first');
    const later = key('later');
    await persist(store, [
      { id: key('first-observation'), at: now, metric: 'commits', value: 1, worktree, global: true },
      { id: key('second-observation'), at: now, metric: 'commits', value: 1, worktree: later, global: false }
    ]);
    const filter = { from: day, to: day + dayMs, group: 'worktree' as const };
    expect(store.details(filter).events.map(row => row.id)).toEqual([key('first-observation')]);
    expect(store.details({ ...filter, worktree: later }).events.map(row => row.id)).toEqual([key('second-observation')]);
    expect(store.details({ ...filter, group: 'agent' }).events).toEqual([]);
  });

  // a detail-only timing distribution retains exact nearest-rank samples
  it('reports exact p50 and p90 from retained minute samples', () => {
    const samples = [1, 2, 5, 9, 20].map((value, index): AnalyticsFact => {
      // attach each measured latency to a distinct prompt receipt
      return { id: key(`latency-${index}`), at: now + index, metric: 'firstResponseMs', value: value * minute };
    });
    const result = summarize(samples, { from: day, to: day + dayMs, group: 'global' });
    expect(result.totals.firstResponseMs).toMatchObject({ samples: 5, p50: 5 * minute, p90: 20 * minute, approximate: false });
  });

  // archives cannot preserve every overlap between waiting intervals
  it('does not claim an exact waiting-time total for a window beyond detail retention', () => {
    const historical = day - 100 * dayMs;
    const wait: AnalyticsFact = { id: key('old-wait'), at: historical + 20 * minute, startedAt: historical + minute, metric: 'waitingMs', value: 19 * minute, agent: key('actor') };
    const result = summarize([], { from: historical, to: historical + dayMs, group: 'global' }, { archive: archiveFacts([wait]) });
    expect(result.totals.waitingMs).toMatchObject({ value: null, quality: 'unavailable' });
  });
});
