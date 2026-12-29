import { isReviewRun, type Agent } from '../domain/models.js';
import type { LaunchCensus } from '../discovery/service.js';

// A launched agent can take up to a minute to appear on the dashboard, so every
// launch route (and the Run primitive) polls discovery for that long before giving up.
export const launchReadyTimeoutSeconds = 60;
export const launchPollIntervalMs = 250;
export const launchPollAttempts = launchReadyTimeoutSeconds * 1_000 / launchPollIntervalMs;

/**
 * The real inter-poll delay; tests inject a no-op to skip the wall-clock wait.
 */
export const launchPollDelay = async (): Promise<void> => await new Promise(resolve => setTimeout(resolve, launchPollIntervalMs));

/**
 * Poll discovery for a freshly launched agent — one whose id is not in `before` and which
 * `matches` (its Place, Worktree or modal label) — for up to sixty seconds.
 * Extracted from `buildApp` so the launch routes and the Run primitive share one
 * poll (Scheduled prompts). `pollDelay` is the injectable inter-attempt wait.
 */
export type AgentWaiter = (before: Set<string>, matches: (agent: Agent) => boolean, exact?: boolean) => Promise<Agent | undefined>;

// the waiter match for an Agent launched at a directory-Project or Scratch Place. Neither Place
// match takes a Review run's Agent, which its own run launched alongside (ADR 0010).
export const atPlace = (placeId: string) => (agent: Agent): boolean => agent.placeId === placeId && !isReviewRun(agent);
// the waiter match for an Agent launched in a Worktree: the same Place match (discovery sets
// `worktreeId` exactly when the Agent's Place is that Worktree), kept on the field every Worktree
// flow already reads
export const inWorktree = (worktreeId: string) => (agent: Agent): boolean => agent.worktreeId === worktreeId && !isReviewRun(agent);
// the waiter match for the Agent one interactive Review run launched, by its pane mark
export const reviewRunAgent = (runId: string) => (agent: Agent): boolean => agent.reviewRun === runId;

// require managed input admission as well as a visible screen before handing off first delivery
export function createAgentWaiter(discovery: { dashboard(force?: boolean): Promise<LaunchCensus>; launchAgents?(): Promise<LaunchCensus> }, pollDelay: () => Promise<void>): AgentWaiter {
  return async (before, matches, exact = false) => {
    // poll for up to sixty seconds
    for (let attempt = 0; attempt < launchPollAttempts; attempt += 1) {
      // observe fresh readiness independently of cached dashboard enrichment
      const dashboard = await (discovery.launchAgents?.() ?? discovery.dashboard());
      // exact receipts can use their independently healthy source during an unrelated outage
      const matchesLaunch = exact || dashboard.tmuxOutage === undefined ? dashboard.agents.filter(candidate => candidate.stale !== true && !before.has(candidate.id) && matches(candidate)) : [];
      const agent = matchesLaunch.length === 1 ? matchesLaunch[0] : undefined;
      // the exact agent must settle model and managed-input admission before handoff
      if (agent !== undefined && agent.manualInputOnly !== true && (agent.structured?.preparing !== true || agent.structured.lifecycle === 'failed')) return agent;
      // pause before retrying
      if (attempt + 1 < launchPollAttempts) await pollDelay();
    }
    return undefined;
  };
}
