// define all displayable metadata without importing server runtime
export const metrics = {
  prompts: 'Prompts', humanPrompts: 'Human prompts', agentPrompts: 'Agent prompts',
  automationPrompts: 'Automated prompts', unknownPrompts: 'Unknown sender',
  queuedPrompts: 'Queued prompts', pendingPrompts: 'Pending prompts', deliveredPrompts: 'Delivered prompts',
  failedPrompts: 'Failed prompts', cancelledPrompts: 'Cancelled prompts',
  openedQuestions: 'Opened questions', pendingQuestions: 'Pending questions', answeredQuestions: 'Answered questions',
  dismissedQuestions: 'Dismissed questions', cancelledQuestions: 'Cancelled questions', unansweredQuestions: 'Unanswered questions',
  turns: 'Turns started', completedTurns: 'Completed turns', failedTurns: 'Failed turns', cancelledTurns: 'Cancelled turns',
  tools: 'Tool calls', toolCompletions: 'Tool completions', failedTools: 'Failed tools', commits: 'Observed commits',
  conversationsStarted: 'Conversations started', activeConversations: 'Active conversations', peakAgents: 'Peak concurrent agents',
  workingMs: 'Agent work', waitingMs: 'Waiting for human', firstResponseMs: 'Agent first response', turnDurationMs: 'Agent turn duration', humanResponseMs: 'Human response',
  followUpMs: 'Follow-up gap', queueMs: 'Queue delay', toolMs: 'Tool duration',
  inputTokens: 'Input tokens', outputTokens: 'Output tokens', costUsd: 'RAC cost',
} as const;
export type Metric = keyof typeof metrics;
export type AnalyticsValue = { value: number | null; quality: 'observed' | 'partial' | 'unavailable'; samples: number; p50?: number; p90?: number; approximate?: boolean };
export type MetricValues = Partial<Record<Metric, AnalyticsValue>>;
export type Scope = { kind: 'worktree' | 'agent'; id: string };
export type AnalyticsTarget = Scope | 'global' | 'unavailable';
export type Group = 'global' | Scope['kind'];
export type Filters = { worktree: string; agent: string; kind: string; tool: string };
export type DateRange = { start: string; end: string };
export type Sort = { key: Metric; direction: 'asc' | 'desc' };
export type Row = { id: string; metrics: MetricValues };
type Option = { id: string };
type Status = 'ready' | 'partial' | 'unavailable';
export type Summary = {
  version: 1;
  collectionStartedAt: number;
  window: { from: number; to: number; detailFrom: number; summaryFrom: number; timezone: 'UTC' };
  status: Status;
  reasons: string[];
  retention: { detailDays: number; summaryDays: number };
  totals: MetricValues;
  days: { day: string; metrics: MetricValues }[];
  rows: Row[];
  scopes: { worktrees: Option[]; agents: Option[] };
  nextCursor?: string;
};
export type Event = { id: string; metric: Metric; value: number; at: number; agent?: string; worktree?: string; tool?: string };
export type Details = { version: 1; status: Status; events: Event[]; reasons: string[]; generation: number; nextCursor?: string };

export const kinds = { codex: 'Codex', omx: 'OMX', claude: 'Claude', pi: 'Pi', opencode: 'OpenCode', unknown: 'Unknown' } as const;
export const tools = { shell: 'Shell', 'file-change': 'File change', mcp: 'MCP', search: 'Search', agent: 'Agent', other: 'Other' } as const;
const dayMs = 86_400_000;
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const dollars = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 4 });

// recognize a server-issued scope only
export const isAnalyticsScope = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(id);

// render only opaque cohort aliases
export function alias(kind: Scope['kind'], id: string): string {
  // keep unclassified rows distinguishable
  if (!isAnalyticsScope(id)) return kind === 'worktree' ? 'No worktree / unknown' : 'Unknown agent';
  return `${kind === 'worktree' ? 'Worktree' : 'Agent'} ${id.slice(0, 10)}`;
}

// recognize values from the fixed taxonomy
export const hasKey = <T extends object>(values: T, key: string): key is Extract<keyof T, string> => Object.hasOwn(values, key);

// describe the inclusive utc date currently shown
export const utcDate = (time: number): string => new Date(time).toISOString().slice(0, 10);

// calculate inclusive utc presets independent of browser timezone
export function datePreset(days: number, now = Date.now()): DateRange {
  return { start: utcDate(now - (days - 1) * dayMs), end: utcDate(now) };
}

// convert calendar inputs to a bounded inclusive display range
export function validDateRange(range: DateRange): boolean {
  const from = Date.parse(range.start);
  const to = Date.parse(range.end);
  return Number.isFinite(from) && Number.isFinite(to) && utcDate(from) === range.start && utcDate(to) === range.end && to >= from && range.start >= datePreset(365).start && range.end <= utcDate(Date.now());
}

// send only bounded filters and server-issued opaque scopes
export function query(range: DateRange, group: Group, filter: Filters, sort?: Sort, cursor?: string): string {
  const params = new URLSearchParams({ from: range.start, to: utcDate(Date.parse(range.end) + dayMs), group });
  // omit unselected dimensions
  for (const field of ['worktree', 'agent', 'kind', 'tool'] as const) {
    // restrict each filter to its declared domain
    if (filter[field] !== '' && (field === 'worktree' || field === 'agent' ? isAnalyticsScope(filter[field]) : hasKey(field === 'kind' ? kinds : tools, filter[field]))) params.set(field, filter[field]);
  }
  // request ordering before page slicing
  if (sort !== undefined) {
    params.set('sort', sort.key);
    params.set('direction', sort.direction);
  }
  // continue only from a server-issued cursor
  if (cursor !== undefined) params.set('cursor', cursor);
  return params.toString();
}

// format durations without implying active human effort
function formatDuration(value: number): string {
  // use the most readable unit
  if (value < 1_000) return `${number.format(value)} ms`;
  // preserve sub-minute precision
  if (value < 60_000) return `${number.format(value / 1_000)} s`;
  // show minutes for shorter intervals
  if (value < 3_600_000) return `${number.format(value / 60_000)} min`;
  return `${number.format(value / 3_600_000)} h`;
}

// treat absent measurements as separate from measured zero
export function formatValue(metric: Metric, value: number | null | undefined): string {
  // unsupported metrics never use a zero fallback
  if (value == null || !Number.isFinite(value)) return 'Unavailable';
  return metric.endsWith('Ms') ? formatDuration(value) : metric === 'costUsd' ? dollars.format(value) : number.format(value);
}

// reject incompatible response envelopes before opening a view
export function isSummary(value: unknown): value is Summary {
  const item = value as Partial<Summary> | null;
  return item?.version === 1 && Array.isArray(item.rows) && Array.isArray(item.days) && Array.isArray(item.reasons) && item.totals != null && item.window?.timezone === 'UTC' && item.retention != null && Array.isArray(item.scopes?.worktrees) && Array.isArray(item.scopes?.agents) && ['ready', 'partial', 'unavailable'].includes(item.status ?? '');
}

// restrict the detail surface to a supported envelope
export function isDetails(value: unknown): value is Details {
  const item = value as Partial<Details> | null;
  return item?.version === 1 && Array.isArray(item.events) && Array.isArray(item.reasons) && Number.isSafeInteger(item.generation) && ['ready', 'partial', 'unavailable'].includes(item.status ?? '');
}
