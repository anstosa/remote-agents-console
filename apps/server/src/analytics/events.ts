import { z } from 'zod';

export const analyticsMeasurementMetrics = [
  'prompts',
  'humanPrompts',
  'agentPrompts',
  'automationPrompts',
  'unknownPrompts',
  'queuedPrompts',
  'deliveredPrompts',
  'failedPrompts',
  'cancelledPrompts',
  'openedQuestions',
  'answeredQuestions',
  'dismissedQuestions',
  'cancelledQuestions',
  'unansweredQuestions',
  'turns',
  'completedTurns',
  'failedTurns',
  'cancelledTurns',
  'tools',
  'toolCompletions',
  'failedTools',
  'commits',
  'conversationsStarted',
  'workingMs',
  'waitingMs',
  'firstResponseMs',
  'humanResponseMs',
  'followUpMs',
  'queueMs',
  'toolMs',
  'inputTokens',
  'outputTokens',
  'costUsd',
  'turnDurationMs'
] as const;
export const analyticsMetrics = [
  ...analyticsMeasurementMetrics,
  'nativeUnavailable',
  'timingUnavailable'
] as const;
export type AnalyticsMetric = (typeof analyticsMetrics)[number];
// keep quality markers outside the public metric taxonomy
export const analyticsResultMetrics = [
  ...analyticsMeasurementMetrics,
  'activeConversations',
  'peakAgents',
  'pendingPrompts',
  'pendingQuestions'
] as const;
export type AnalyticsResultMetric = (typeof analyticsResultMetrics)[number];
export const analyticsCorrelationFamilies = [
  'prompt',
  'delivery',
  'turn',
  'question',
  'tool',
  'follow'
] as const;
export type AnalyticsCorrelationFamily = (typeof analyticsCorrelationFamilies)[number];
export const opaqueId = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
export const analyticsFact = z
  .object({
    id: opaqueId,
    metric: z.enum(analyticsMetrics),
    family: z.enum(analyticsCorrelationFamilies).optional(),
    value: z.number().finite().nonnegative().max(1e15),
    at: z.number().int().nonnegative(),
    agent: opaqueId.optional(),
    worktree: opaqueId.optional(),
    conversation: opaqueId.optional(),
    transport: z.enum(['structured', 'tmux']).optional(),
    kind: z.enum(['codex', 'omx', 'claude', 'pi', 'opencode', 'unknown']).optional(),
    tool: z.enum(['shell', 'file-change', 'mcp', 'search', 'agent', 'other']).optional(),
    startedAt: z.number().int().nonnegative().optional(),
    global: z.boolean().optional()
  })
  .strict();
export type AnalyticsFact = z.infer<typeof analyticsFact>;
export const gapReasons = [
  'startup',
  'unclean',
  'capacity',
  'write',
  'source',
  'inventory',
  'missed',
  'poll',
  'retired',
  'incarnation',
  'enumeration'
] as const;
export const analyticsGap = z
  .object({
    at: z.number().int().nonnegative(),
    until: z.number().int().nonnegative().optional(),
    reason: z.enum(gapReasons),
    family: z.enum(['all', 'commits']).default('all'),
    worktree: opaqueId.optional()
  })
  .strict();
export type AnalyticsGap = z.input<typeof analyticsGap>;
export type AnalyticsFilter = {
  from: number;
  to: number;
  group: 'global' | 'worktree' | 'agent';
  worktree?: string;
  agent?: string;
  kind?: string;
  tool?: string;
  offset?: number;
  sort?: AnalyticsResultMetric;
  direction?: 'asc' | 'desc';
};
export type AnalyticsQuality = 'observed' | 'partial' | 'unavailable';
export type AnalyticsValue = {
  value: number | null;
  quality: AnalyticsQuality;
  samples: number;
  p50?: number;
  p90?: number;
  approximate?: boolean;
};
export type AnalyticsRow = {
  id: string;
  metrics: Record<AnalyticsResultMetric, AnalyticsValue>;
};
export type AnalyticsSummary = {
  version: 1;
  collectionStartedAt: number;
  window: { from: number; to: number; detailFrom: number; summaryFrom: number; timezone: 'UTC' };
  status: 'ready' | 'partial' | 'unavailable';
  reasons: string[];
  retention: { detailDays: 90; summaryDays: 365 };
  totals: AnalyticsRow['metrics'];
  days: Array<{ day: string; metrics: Partial<AnalyticsRow['metrics']> }>;
  rows: AnalyticsRow[];
  nextCursor?: string;
  scopes: { worktrees: Array<{ id: string }>; agents: Array<{ id: string }> };
};
export type AnalyticsDetails = {
  version: 1;
  status: 'ready' | 'partial' | 'unavailable';
  events: AnalyticsFact[];
  nextCursor?: string;
  generation: number;
  reasons: string[];
};
