import { performance } from 'node:perf_hooks';
import {
  analyticsMeasurementMetrics,
  type AnalyticsCorrelationFamily,
  type AnalyticsFact,
  type AnalyticsFilter,
  type AnalyticsGap,
  type AnalyticsMetric,
  type AnalyticsResultMetric,
  type AnalyticsRow,
  type AnalyticsSummary,
  type AnalyticsValue
} from './events.js';
import type { AnalyticsCorrelation } from './journal.js';

export class AnalyticsQueryCapacity extends Error {
  // return a coarse overload signal without exposing source identifiers
  constructor() {
    super('analytics query capacity exceeded');
  }
}

export const dayMs = 86_400_000;
const timingMetrics = new Set<AnalyticsMetric>([
  'firstResponseMs',
  'humanResponseMs',
  'followUpMs',
  'queueMs',
  'toolMs',
  'turnDurationMs'
]);
const usageMetrics = new Set<AnalyticsMetric>(['inputTokens', 'outputTokens', 'costUsd']);
const turnOutcomes = ['completedTurns', 'failedTurns', 'cancelledTurns'] as const;
const toolEnds = ['toolCompletions', 'failedTools'] as const;
const questionCounts = [
  'openedQuestions',
  'answeredQuestions',
  'dismissedQuestions',
  'cancelledQuestions',
  'unansweredQuestions'
] as const;
// qualify optional counters only from their own receipt family
const ownProof = new Set<AnalyticsMetric>([
  'queuedPrompts',
  'failedPrompts',
  'cancelledPrompts',
  ...questionCounts,
  'turns',
  ...turnOutcomes,
  'tools',
  ...toolEnds,
  'workingMs',
  'conversationsStarted',
  'waitingMs'
]);
// apply broad transport omissions only to native provider observations
const nativeMetrics = new Set<AnalyticsMetric>([
  'turns',
  ...turnOutcomes,
  'tools',
  ...toolEnds,
  'workingMs',
  'conversationsStarted',
  'firstResponseMs',
  'turnDurationMs',
  'toolMs',
  'followUpMs'
]);
// known conversation identity is independent from tool activity and prompt delivery
const activeConversationProof = new Set<AnalyticsMetric>([
  'conversationsStarted',
  'turns',
  ...turnOutcomes,
  'workingMs',
  'firstResponseMs',
  'turnDurationMs'
]);
const timingFamily: Partial<Record<AnalyticsMetric, AnalyticsCorrelationFamily>> = {
  queueMs: 'prompt',
  firstResponseMs: 'delivery',
  workingMs: 'turn',
  turnDurationMs: 'turn',
  waitingMs: 'question',
  humanResponseMs: 'question',
  toolMs: 'tool',
  followUpMs: 'follow'
};
export const histogramEdges = [
  0,
  1,
  10,
  100,
  1_000,
  5_000,
  15_000,
  30_000,
  60_000,
  300_000,
  900_000,
  3_600_000,
  14_400_000,
  86_400_000,
  604_800_000,
  Number.MAX_SAFE_INTEGER
];
export type AnalyticsCell = { sum: number; samples: number; histogram: number[]; values?: number[] };
export type AnalyticsArchive = {
  day: number;
  agent?: string;
  worktree?: string;
  transport?: AnalyticsFact['transport'];
  kind?: AnalyticsFact['kind'];
  tool?: AnalyticsFact['tool'];
  global?: boolean;
  metric: AnalyticsMetric;
  family?: AnalyticsFact['family'];
  cell: AnalyticsCell;
};

type Coverage = { mixed: boolean; timing: Set<AnalyticsCorrelationFamily> };
type Pending = { count: number; expired: boolean };
type Cells = Map<AnalyticsMetric, AnalyticsCell>;
type PendingMetric = 'pendingPrompts' | 'pendingQuestions';

// floor an observation to its labelled utc calendar day
export function utcDay(at: number): number {
  return Math.floor(at / dayMs) * dayMs;
}

// select immutable fact dimensions without a current dashboard lookup
export function matches(
  fact: Pick<AnalyticsFact, 'agent' | 'worktree' | 'kind' | 'tool'>,
  filter: AnalyticsFilter
): boolean {
  return (
    (filter.agent === undefined || fact.agent === filter.agent) &&
    (filter.worktree === undefined || fact.worktree === filter.worktree) &&
    (filter.kind === undefined || fact.kind === filter.kind) &&
    (filter.tool === undefined || fact.tool === filter.tool)
  );
}

// construct one bounded mergeable timing distribution
function cell(exact = true): AnalyticsCell {
  return { sum: 0, samples: 0, histogram: histogramEdges.map(() => 0), ...(exact ? { values: [] } : {}) };
}

// retain a scalar and distribution instead of averaging daily percentiles
function add(target: AnalyticsCell, value: number, samples = 1): void {
  target.values?.push(value);
  target.sum += value;
  target.samples += samples;
  const index = histogramEdges.findIndex((edge) => value <= edge);
  target.histogram[Math.max(0, index)]! += samples;
}

// combine independently materialized partitions at one frontier
function merge(target: AnalyticsCell, source: AnalyticsCell): void {
  // exact details retain samples only until they merge an older histogram
  if (target.values && source.values) target.values.push(...source.values);
  else target.values = undefined;
  target.sum += source.sum;
  target.samples += source.samples;
  // merge fixed distribution bins
  for (let index = 0; index < histogramEdges.length; index += 1)
    target.histogram[index]! += source.histogram[index] ?? 0;
}

// reconstruct a conservative histogram percentile
function percentile(target: AnalyticsCell, fraction: number): number | undefined {
  // absent measurements are not zero latency
  if (target.samples === 0) return undefined;
  // exact retained detail uses nearest-rank percentiles
  if (target.values?.length)
    return [...target.values].sort((left, right) => left - right)[
      Math.ceil(target.values.length * fraction) - 1
    ];
  let remaining = Math.ceil(target.samples * fraction);
  // locate the containing upper-bound bucket
  for (let index = 0; index < target.histogram.length; index += 1) {
    remaining -= target.histogram[index]!;
    // preserve the overflow bound explicitly
    if (remaining <= 0) return histogramEdges[index];
  }
  return undefined;
}

// union concurrent intervals for one actor before summing waits
function unionDuration(intervals: Array<[number, number]>): number {
  intervals.sort((left, right) => left[0] - right[0]);
  let total = 0;
  let end = -1;
  // count only the not-yet-covered portion
  for (const interval of intervals) {
    total += Math.max(0, interval[1] - Math.max(end, interval[0]));
    end = Math.max(end, interval[1]);
  }
  return total;
}

// split intervals without treating settle-day as all working time
function portions(
  fact: AnalyticsFact,
  from: number,
  to: number
): Array<{ day: number; value: number; start: number; end: number }> {
  // scalar facts belong to one observation day
  if (fact.startedAt === undefined || !['workingMs', 'waitingMs'].includes(fact.metric))
    return fact.at >= from && fact.at < to
      ? [{ day: utcDay(fact.at), value: fact.value, start: fact.at, end: fact.at }]
      : [];
  const result: Array<{ day: number; value: number; start: number; end: number }> = [];
  // bound detail interval splitting by retained days
  for (let start = Math.max(from, fact.startedAt); start < Math.min(to, fact.at);) {
    const end = Math.min(to, fact.at, utcDay(start) + dayMs);
    result.push({ day: utcDay(start), value: end - start, start, end });
    start = end;
  }
  return result;
}

// materialize expiring details into immutable dimensional daily cells
export function archiveFacts(facts: readonly AnalyticsFact[]): AnalyticsArchive[] {
  const rows = new Map<string, AnalyticsArchive>();
  const waits = new Map<string, Array<[number, number]>>();
  // preserve each observed dimensional cohort independently
  for (const fact of facts) {
    // intervals never predate the supported join horizon
    for (const part of portions(fact, fact.startedAt ?? fact.at, fact.at + 1)) {
      const dimensions = {
        day: part.day,
        agent: fact.agent,
        worktree: fact.worktree,
        transport: fact.transport,
        kind: fact.kind,
        tool: fact.tool,
        global: fact.global,
        metric: fact.metric,
        family: fact.family
      };
      const key = JSON.stringify(dimensions);
      const row = rows.get(key) ?? { ...dimensions, cell: cell(false) };
      rows.set(key, row);
      // union overlapping question waits before publication
      if (fact.metric === 'waitingMs') {
        const list = waits.get(key) ?? [];
        list.push([part.start, part.end]);
        waits.set(key, list);
      } else add(row.cell, part.value);
    }
  }
  // publish unioned waits for each exact actor cohort
  for (const [key, intervals] of waits) add(rows.get(key)!.cell, unionDuration(intervals));
  return [...rows.values()];
}

// aggregate bounded retained detail and older daily partitions
export function summarizeAnalytics(options: {
  facts: readonly AnalyticsFact[];
  archive: readonly AnalyticsArchive[];
  gaps: readonly AnalyticsGap[];
  filter: AnalyticsFilter;
  now: number;
  startedAt: number;
  ready: boolean;
  reason?: string;
  gitReady?: boolean;
  gitScopes?: readonly string[];
  gitSince?: ReadonlyMap<string, number>;
  gitStatus?: { inventoryAt?: number; overflow: number; worktrees: Array<{ id: string; status: string }> };
  correlations?: readonly AnalyticsCorrelation[];
}): AnalyticsSummary & { nextOffset?: number } {
  const deadline = performance.now() + 2_000;
  let steps = 0;
  // bound synchronous aggregation work before any response is published
  const budget = () => {
    if ((steps++ & 1023) === 0 && performance.now() > deadline) throw new AnalyticsQueryCapacity();
  };
  const { filter, now, startedAt } = options;
  const detailFrom = utcDay(now) - 89 * dayMs;
  const summaryFrom = utcDay(now) - 364 * dayMs;
  const overlappingGaps = options.gaps.filter(
    (gap) =>
      gap.at < filter.to &&
      (gap.until ?? now) > filter.from &&
      (gap.worktree === undefined || filter.worktree === undefined || gap.worktree === filter.worktree)
  );
  const partial =
    overlappingGaps.some((gap) => gap.family !== 'commits') ||
    filter.from < startedAt ||
    options.reason !== undefined;
  const commitPartial = partial || overlappingGaps.some((gap) => gap.family === 'commits');
  const reasons = [
    ...new Set([
      ...(options.reason ? [options.reason] : []),
      ...(filter.from < startedAt ? ['collection-start'] : []),
      ...(partial ? ['coverage-gap'] : []),
      ...(commitPartial && !partial ? ['commit-coverage-gap'] : [])
    ])
  ];
  const coverageByGroup = new Map<string, Coverage>();
  const coverageByDay = new Map<number, Coverage>();
  const overall: Coverage = { mixed: false, timing: new Set() };
  let timingUnavailable = false;
  // select the immutable reporting cohort without inspecting current labels
  const groupOf = (fact: { worktree?: string; agent?: string }) =>
    filter.group === 'worktree'
      ? (fact.worktree ?? 'unknown')
      : filter.group === 'agent'
        ? (fact.agent ?? 'unknown')
        : 'global';
  // preserve omission evidence independently of metric counts
  const evidence = (
    fact: Pick<AnalyticsFact, 'metric' | 'family' | 'kind' | 'transport'>,
    group: string,
    day: number
  ) => {
    const marker = fact.metric === 'timingUnavailable';
    const mixed =
      fact.metric === 'nativeUnavailable' ||
      (!marker &&
        (fact.transport === 'tmux' || (fact.kind !== undefined && !['codex', 'omx'].includes(fact.kind))));
    // ordinary qualified facts need no additional coverage state
    if (!marker && !mixed) return;
    const grouped: Coverage = coverageByGroup.get(group) ?? { mixed: false, timing: new Set() };
    const daily: Coverage = coverageByDay.get(day) ?? { mixed: false, timing: new Set() };
    coverageByGroup.set(group, grouped);
    coverageByDay.set(day, daily);
    timingUnavailable ||= marker;
    // retain exact timing gaps and broad transport omissions independently
    for (const selected of [overall, grouped, daily]) {
      selected.mixed ||= mixed;
      // a missing family cannot implicate an unrelated timing family
      if (marker && fact.family !== undefined) selected.timing.add(fact.family);
    }
  };
  const groups = new Map<string, Cells>();
  const days = new Map<number, Cells>();
  const total: Cells = new Map();
  const conversations = new Map<string, Set<string>>();
  const waitIntervals = new Map<string, Array<[number, number]>>();
  const working: Array<{ id: string; start: number; end: number; group: string }> = [];
  const worktrees = new Set<string>();
  const agents = new Set<string>();
  // collect scoped metadata without inspecting source labels
  const collectScopes = ({ worktree, agent }: Pick<AnalyticsFact, 'worktree' | 'agent'>) => {
    // preserve the opaque worktree choice
    if (worktree) worktrees.add(worktree);
    // preserve the independent agent choice
    if (agent) agents.add(agent);
  };
  // merge one already-scoped measurement into the selected row and series
  const accumulate = (
    metric: AnalyticsMetric,
    value: AnalyticsCell,
    group: string,
    day: number,
    global?: boolean
  ) => {
    budget();
    const row = groups.get(group) ?? new Map();
    groups.set(group, row);
    const dayRow = days.get(day) ?? new Map();
    days.set(day, dayRow);
    // worktree observations need not be globally new commits
    if (metric !== 'commits' || filter.worktree !== undefined || global !== false) {
      const target = total.get(metric) ?? cell();
      merge(target, value);
      total.set(metric, target);
      const daily = dayRow.get(metric) ?? cell();
      merge(daily, value);
      dayRow.set(metric, daily);
    }
    // agent attribution for commits remains unavailable
    if (
      metric !== 'commits' ||
      filter.worktree !== undefined ||
      filter.group === 'worktree' ||
      global !== false
    ) {
      const target = row.get(metric) ?? cell();
      merge(target, value);
      row.set(metric, target);
    }
  };
  // read existing summaries without loading any raw disk event on request
  for (const archived of options.archive) {
    budget();
    // archived queries use complete utc days only
    if (archived.day < filter.from || archived.day >= filter.to || !matches(archived, filter)) continue;
    const group = groupOf(archived);
    evidence(archived, group, archived.day);
    // internal markers are never activity counts
    if (archived.metric === 'timingUnavailable' || archived.metric === 'nativeUnavailable') continue;
    accumulate(archived.metric, archived.cell, group, archived.day, archived.global);
    collectScopes(archived);
  }
  // reduce retained details for the exact immutable scope
  for (const fact of options.facts) {
    budget();
    // avoid current-state identity joins
    if (!matches(fact, filter)) continue;
    const parts = portions(fact, filter.from, filter.to);
    // only facts inside the requested cohort contribute filter choices
    if (parts.length === 0) continue;
    const group = groupOf(fact);
    // record overlapping coverage without inferring activity from a marker
    for (const part of parts) evidence(fact, group, part.day);
    // internal markers do not qualify metric or conversation activity
    if (fact.metric === 'timingUnavailable' || fact.metric === 'nativeUnavailable') continue;
    collectScopes(fact);
    // range distinct counts require exact native conversation activity
    if (fact.conversation && activeConversationProof.has(fact.metric)) {
      const ids = conversations.get(group) ?? new Set<string>();
      ids.add(fact.conversation);
      conversations.set(group, ids);
      const all = conversations.get('__all') ?? new Set<string>();
      all.add(fact.conversation);
      conversations.set('__all', all);
    }
    // retain intervals for distinct-agent concurrency
    if (fact.metric === 'workingMs' && fact.startedAt !== undefined && fact.agent)
      working.push({
        id: fact.agent,
        start: Math.max(filter.from, fact.startedAt),
        end: Math.min(filter.to, fact.at),
        group
      });
    // split cross-day time while preserving scalar sample distributions
    for (const part of parts) {
      // defer overlapping human waits to an interval union
      if (fact.metric === 'waitingMs') {
        const key = JSON.stringify([group, part.day, fact.agent ?? fact.id]);
        const intervals = waitIntervals.get(key) ?? [];
        intervals.push([part.start, part.end]);
        waitIntervals.set(key, intervals);
        continue;
      }
      const value = cell();
      add(value, part.value);
      accumulate(fact.metric, value, group, part.day, fact.global);
    }
  }
  // count overlapping questions once per agent and calendar day
  for (const [key, intervals] of waitIntervals) {
    const [group, day] = JSON.parse(key) as [string, number];
    const value = cell();
    add(value, unionDuration(intervals));
    accumulate('waitingMs', value, group, day);
  }
  // find distinct concurrent actors instead of counting overlapping turns twice
  const workingByGroup = new Map<string, typeof working>();
  // index intervals so selected comparison rows never rescan every actor
  for (const interval of working) {
    const list = workingByGroup.get(interval.group) ?? [];
    list.push(interval);
    workingByGroup.set(interval.group, list);
  }
  const peakCache = new Map<string, number>();
  // sweep only the selected cohort's exact intervals
  const peak = (group?: string): number => {
    const key = group ?? '__all';
    const cached = peakCache.get(key);
    // repeated sort and display requests reuse the same bounded sweep
    if (cached !== undefined) return cached;
    const edges = (group === undefined ? working : (workingByGroup.get(group) ?? []))
      .flatMap((interval) => [
        { at: interval.start, delta: 1, id: interval.id },
        { at: interval.end, delta: -1, id: interval.id }
      ])
      .sort((left, right) => left.at - right.at || left.delta - right.delta);
    const counts = new Map<string, number>();
    let maximum = 0;
    // settle ended work before admitting starts at the same instant
    for (const edge of edges) {
      budget();
      const count = (counts.get(edge.id) ?? 0) + edge.delta;
      /* keep the bounded state consistent */ if (count <= 0) counts.delete(edge.id);
      else counts.set(edge.id, count);
      maximum = Math.max(maximum, counts.size);
    }
    peakCache.set(key, maximum);
    return maximum;
  };
  const current = filter.from <= now && now < filter.to && filter.tool === undefined;
  const liveGapScopes = new Set<string | undefined>();
  // index live coverage once instead of rescanning gap history per sort row
  if (current) {
    // historical gaps cannot change the current gauge
    for (const gap of overlappingGaps) {
      // commit coverage never affects queue or question state
      if (gap.family !== 'commits' && gap.at <= now && (gap.until === undefined || gap.until > now))
        liveGapScopes.add(gap.worktree);
    }
  }
  const pending = new Map<string, Partial<Record<PendingMetric, Pending>>>();
  // count exact unresolved state rather than subtracting range activity
  if (current && options.correlations) {
    // retain only explicitly scoped queue and question correlations
    for (const item of options.correlations) {
      budget();
      // pending gauges never attribute state to an unrelated dimension
      if ((item.family !== 'prompt' && item.family !== 'question') || item.at > now || !matches(item, filter))
        continue;
      const group = groupOf(item);
      const metric = item.family === 'prompt' ? 'pendingPrompts' : 'pendingQuestions';
      // include current cohorts even if their only opening predates the range
      if (!groups.has(group)) groups.set(group, new Map());
      collectScopes(item);
      // count one receipt in its cohort and in the selected total
      for (const id of [group, '__all']) {
        const row = pending.get(id) ?? {};
        const value = row[metric] ?? { count: 0, expired: false };
        // expiry does not prove that the underlying work ended
        if (item.expired || now >= item.deadline) value.expired = true;
        else value.count += 1;
        row[metric] = value;
        pending.set(id, row);
      }
    }
  }
  // keep unsupported terminal categories unavailable without an exact receipt
  const qualifiedCount = (metric: AnalyticsMetric, values: Cells): boolean => {
    // one turn outcome qualifies its mutually exclusive terminal family
    if (turnOutcomes.some((outcome) => outcome === metric))
      return turnOutcomes.some((outcome) => values.has(outcome));
    return !ownProof.has(metric) || values.has(metric);
  };
  // resolve only current state with authoritative scope and expiry information
  const pendingValue = (
    metric: PendingMetric,
    values: Cells,
    cohort?: string,
    dailyAt?: number
  ): Pending | undefined => {
    // neither old days nor tool attribution supports this gauge
    if (!options.ready || !current || dailyAt !== undefined || options.correlations === undefined)
      return undefined;
    const state = pending.get(cohort ?? '__all')?.[metric];
    // an unsupported question source cannot advertise a qualified zero
    if (!state && metric === 'pendingQuestions' && !questionCounts.some((count) => values.has(count)))
      return undefined;
    return state ?? { count: 0, expired: false };
  };
  // preserve exact detail limitations for range and sort use
  const detailValue = (metric: 'activeConversations' | 'peakAgents', group?: string): AnalyticsValue => {
    const coverage = group === undefined ? overall : coverageByGroup.get(group);
    const actors = group === undefined ? working : workingByGroup.get(group);
    const active = conversations.get(group ?? '__all')?.size;
    const samples = metric === 'peakAgents' ? (actors?.length ?? 0) : 0;
    // archives cannot restore the exact identity sets or interval sweep
    if (
      !options.ready ||
      filter.from < detailFrom ||
      (metric === 'activeConversations' ? active === undefined : samples === 0)
    ) {
      return { value: null, samples, quality: 'unavailable' };
    }
    const incomplete = coverage?.mixed || (metric === 'peakAgents' && coverage?.timing.has('turn'));
    return {
      value: metric === 'activeConversations' ? active! : peak(group),
      samples,
      quality: incomplete ? 'partial' : 'observed'
    };
  };
  // resolve whether a current observation gap also compromises pending state
  const pendingReading = (
    metric: PendingMetric,
    values: Cells,
    group?: string,
    dailyAt?: number
  ): AnalyticsValue => {
    const state = pendingValue(metric, values, group, dailyAt);
    const scope = filter.worktree ?? (group !== undefined && filter.group === 'worktree' ? group : undefined);
    const incomplete =
      state?.expired ||
      options.reason !== undefined ||
      liveGapScopes.has(undefined) ||
      (scope === undefined ? liveGapScopes.size > 0 : liveGapScopes.has(scope));
    // unresolved expiry or a live gap must not look like exact zero
    if (!state || (incomplete && state.count === 0))
      return { value: null, samples: 0, quality: 'unavailable' };
    return { value: state.count, samples: state.count, quality: incomplete ? 'partial' : 'observed' };
  };
  // expose measurement support separately from empty samples
  const metrics = (values: Cells, group?: string, dailyAt?: number): AnalyticsRow['metrics'] => {
    const result = {} as AnalyticsRow['metrics'];
    const rangeFrom = dailyAt ?? filter.from;
    const rangeTo = dailyAt === undefined ? filter.to : dailyAt + dayMs;
    const coverage =
      dailyAt !== undefined
        ? coverageByDay.get(dailyAt)
        : group === undefined
          ? overall
          : coverageByGroup.get(group);
    const localGaps = overlappingGaps.filter((gap) => gap.at < rangeTo && (gap.until ?? now) > rangeFrom);
    const localPartial =
      rangeFrom < startedAt ||
      options.reason !== undefined ||
      localGaps.some((gap) => gap.family !== 'commits');
    const gitScope =
      filter.worktree ?? (group !== undefined && filter.group === 'worktree' ? group : undefined);
    const since = gitScope
      ? options.gitSince?.get(gitScope)
      : options.gitSince?.size
        ? Math.min(...options.gitSince.values())
        : undefined;
    const gitLive = gitScope ? options.gitStatus?.worktrees.find((row) => row.id === gitScope) : undefined;
    const qualifiedGit =
      (gitScope ? (options.gitScopes?.includes(gitScope) ?? options.gitReady) : options.gitReady) &&
      (since === undefined || rangeTo > since);
    const incompleteGit =
      localPartial ||
      localGaps.some((gap) => gap.family === 'commits') ||
      (since !== undefined && rangeFrom < since) ||
      (rangeFrom <= now &&
        now < rangeTo &&
        (gitScope
          ? gitLive !== undefined && gitLive.status !== 'fresh'
          : options.gitStatus !== undefined &&
            (options.gitStatus.inventoryAt === undefined ||
              options.gitStatus.overflow > 0 ||
              options.gitStatus.worktrees.some((row) => row.status !== 'fresh'))));
    // unsupported provider usage never appears as measured zero
    for (const metric of analyticsMeasurementMetrics) {
      const measured = values.get(metric);
      const unavailable =
        !options.ready ||
        usageMetrics.has(metric) ||
        !qualifiedCount(metric, values) ||
        (metric === 'waitingMs' && rangeFrom < detailFrom) ||
        (metric === 'commits' && !qualifiedGit && !measured) ||
        (metric === 'commits' &&
          (filter.group === 'agent' ||
            filter.agent !== undefined ||
            filter.kind !== undefined ||
            filter.tool !== undefined)) ||
        (timingMetrics.has(metric) && !measured);
      const family = timingFamily[metric];
      const incomplete =
        localPartial ||
        (metric === 'commits' && incompleteGit) ||
        (nativeMetrics.has(metric) && coverage?.mixed) ||
        (family !== undefined && coverage?.timing.has(family));
      result[metric] = {
        value: unavailable
          ? null
          : timingMetrics.has(metric)
            ? measured!.sum / measured!.samples
            : (measured?.sum ?? 0),
        samples: measured?.samples ?? 0,
        quality: unavailable ? 'unavailable' : incomplete ? 'partial' : 'observed',
        ...(timingMetrics.has(metric) && measured
          ? {
              p50: percentile(measured, 0.5),
              p90: percentile(measured, 0.9),
              approximate: measured.values === undefined
            }
          : {})
      };
    }
    // exact distinct and peak are retained range measurements only
    for (const metric of ['activeConversations', 'peakAgents'] as const) {
      const reading =
        dailyAt === undefined
          ? detailValue(metric, group)
          : { value: null, samples: 0, quality: 'unavailable' as const };
      result[metric] = localPartial && reading.value !== null ? { ...reading, quality: 'partial' } : reading;
    }
    result.pendingPrompts = pendingReading('pendingPrompts', values, group, dailyAt);
    result.pendingQuestions = pendingReading('pendingQuestions', values, group, dailyAt);
    return result;
  };
  const sortField: AnalyticsResultMetric = filter.sort ?? 'prompts';
  // evaluate only the requested scalar before constructing fifty metric rows
  const sortValue = (id: string, values: Cells): number | null => {
    // exact distinct and concurrency values obey the same retention boundary as display
    if (sortField === 'activeConversations' || sortField === 'peakAgents')
      return detailValue(sortField, id).value;
    // current gauges sort only by qualified state
    if (sortField === 'pendingPrompts' || sortField === 'pendingQuestions')
      return pendingReading(sortField, values, id).value;
    const measured = values.get(sortField);
    // unavailable cohorts sort last instead of pretending to have measured zeros
    if (
      !options.ready ||
      usageMetrics.has(sortField) ||
      !qualifiedCount(sortField, values) ||
      (timingMetrics.has(sortField) && !measured) ||
      (sortField === 'waitingMs' && filter.from < detailFrom) ||
      (sortField === 'commits' && filter.group === 'agent')
    )
      return null;
    return timingMetrics.has(sortField) ? measured!.sum / measured!.samples : (measured?.sum ?? 0);
  };
  const ordered = [...groups].map(([id, values]) => ({ id, values, value: sortValue(id, values) }));
  // apply global stable sorting before bounded response construction
  ordered.sort((left, right) =>
    left.value === null
      ? right.value === null
        ? left.id.localeCompare(right.id)
        : 1
      : right.value === null
        ? -1
        : (filter.direction === 'asc' ? left.value - right.value : right.value - left.value) ||
          left.id.localeCompare(right.id)
  );
  const offset = filter.offset ?? 0;
  const rows = ordered.slice(offset, offset + 50).map(({ id, values }) => ({
    id,
    metrics: metrics(values, id)
  }));
  // reject a completed over-budget calculation instead of returning a stalled response
  if (performance.now() > deadline) throw new AnalyticsQueryCapacity();
  const pendingTotal = pending.get('__all');
  const pendingUnavailable = pendingTotal?.pendingPrompts?.expired || pendingTotal?.pendingQuestions?.expired;
  return {
    version: 1,
    collectionStartedAt: startedAt,
    window: { from: filter.from, to: filter.to, detailFrom, summaryFrom, timezone: 'UTC' },
    status: !options.ready
      ? 'unavailable'
      : partial || commitPartial || timingUnavailable || pendingUnavailable
        ? 'partial'
        : 'ready',
    reasons: [
      ...reasons,
      ...(timingUnavailable ? ['timing-unavailable'] : []),
      ...(pendingUnavailable ? ['pending-state-unavailable'] : [])
    ],
    retention: { detailDays: 90, summaryDays: 365 },
    totals: metrics(total),
    days: [...days]
      .sort(([left], [right]) => left - right)
      .map(([day, values]) => ({
        day: new Date(day).toISOString().slice(0, 10),
        metrics: Object.fromEntries(
          Object.entries(metrics(values, undefined, day)).filter(([metric]) =>
            [
              'prompts',
              'tools',
              'commits',
              'workingMs',
              'humanResponseMs',
              'firstResponseMs',
              'followUpMs'
            ].includes(metric)
          )
        )
      })),
    rows,
    ...(ordered.length > offset + 50 ? { nextOffset: offset + 50 } : {}),
    scopes: {
      worktrees: [...worktrees]
        .sort()
        .slice(0, 200)
        .map((id) => ({ id })),
      agents: [...agents]
        .sort()
        .slice(0, 200)
        .map((id) => ({ id }))
    }
  };
}
