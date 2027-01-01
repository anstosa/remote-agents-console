import type { Agent } from './domain/models.js';

export type AgentConnectionNotification = { kind: 'disconnected'; title: string; body: string; tag: string; url: string };
export type AgentConnectionObservation = { agent: Agent; context: { projectName: string; worktreeName: string }; observedAt?: number };
type Outage = { since: number; notified: boolean };

// alert once per uninterrupted outage without confusing process exits with connection loss
export class AgentConnectionNotifications {
  private readonly outages = new Map<string, Outage>();

  // keep delivery independent of attention and completion notifications
  constructor(private readonly deliver: (message: AgentConnectionNotification, agent?: Agent) => Promise<void>) {}

  // reconcile explicit connection markers from one complete connection inventory
  observe(agents: AgentConnectionObservation[], observedAt = performance.now()): void {
    const disconnected = new Set<string>();
    const now = performance.now();
    // retain each outage across polling and failed reconnect attempts
    for (const { agent, context, observedAt: connectionObservedAt } of agents) {
      // ordinary exits, idle agents and starting processes are not lost connections
      if (agent.stale !== true && agent.structured?.nativeHolderReconnect !== true) continue;
      disconnected.add(agent.id);
      const outage = this.outages.get(agent.id) ?? { since: now, notified: false };
      this.outages.set(agent.id, outage);
      // stale panes require exact failed-probe evidence even if their socket changed during discovery
      if (agent.stale === true && connectionObservedAt === undefined) continue;
      const probeAt = agent.stale === true ? connectionObservedAt : observedAt;
      // require a fresh disconnected snapshot at the deadline rather than trusting a stale timer
      if (outage.notified || Math.min(observedAt, probeAt ?? observedAt) - outage.since < 120_000) continue;
      outage.notified = true;
      void Promise.resolve().then(async () => {
        // recovery or removal must retire this exact outage before delivery
        if (this.outages.get(agent.id) !== outage) return;
        await this.deliver({
          kind: 'disconnected',
          title: `Agent disconnected in ${context.projectName}`,
          body: `${context.worktreeName}: connection has not recovered for 2 minutes`,
          tag: `agent-disconnected-${agent.id}`,
          url: `/#agent=${encodeURIComponent(agent.id)}`
        }, agent);
      }).catch(() => undefined);
    }
    // recovery and explicit removal both retire the old deadline and dedupe state
    for (const id of this.outages.keys()) {
      // unchanged outages keep their original two-minute window
      if (disconnected.has(id)) continue;
      this.outages.delete(id);
    }
  }

  // release outage identities when the application shuts down
  stop(): void {
    this.outages.clear();
  }
}
