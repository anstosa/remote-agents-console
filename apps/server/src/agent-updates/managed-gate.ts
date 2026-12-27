import { AsyncLocalStorage } from 'node:async_hooks';
import { agentKinds, type AgentKind } from '../adapters/types.js';

export type ManagedUpdateReservation = {
  release(): void;
  run<T>(operation: () => Promise<T>): Promise<T>;
};

type ObservedAgent = { id: string; kind: AgentKind; recoveryProcessKey?: string };
type Producer = { kind?: AgentKind; roots?: readonly string[]; disjointFrom?: readonly string[] };
type ReservationScope = { kinds: readonly AgentKind[]; roots?: readonly string[] };

// proved disjoint roots can stay live even when their kind matches the updater
function overlaps(producer: Producer, scope: ReservationScope): boolean {
  // an exclusion applies only to the exact proved mutation footprint
  if (scope.roots !== undefined && scope.roots.length > 0 && scope.roots.every(root => producer.disjointFrom?.includes(root))) return false;
  return producer.roots !== undefined && scope.roots !== undefined
    ? producer.roots.some(root => scope.roots!.includes(root))
    : producer.kind === undefined || scope.kinds.includes(producer.kind);
}

// coordinate only this rac instance's producers for an affected installation
export class AgentUpdateManagedGate {
  private readonly members = new Map<string, ObservedAgent & { roots?: readonly string[]; disjointFrom?: readonly string[] }>();
  private readonly active = new Map<symbol, Producer>();
  private readonly reserved = new Map<symbol, ReservationScope>();
  private readonly owner = new AsyncLocalStorage<{ token: symbol; active: boolean }>();

  // refresh identity lookup from the same complete inventory used for admission
  observe(agents: readonly ObservedAgent[]): void {
    // retain a proof only while the observer still identifies the same process
    for (const agent of agents) {
      const current = this.members.get(agent.id);
      // a missing or changed birth cannot borrow a known disjoint root
      if (current === undefined || agent.recoveryProcessKey === undefined
          || current.kind !== agent.kind || current.recoveryProcessKey !== agent.recoveryProcessKey) this.members.set(agent.id, agent);
    }
  }

  // bind only a verified holder birth and its observed package roots
  bind(agent: ObservedAgent, roots: readonly string[]): void {
    // ignore an unbound display projection
    if (agent.recoveryProcessKey === undefined) return;
    this.members.set(agent.id, { ...agent, roots: [...roots] });
  }

  // revoke scope when fresh evidence fails even for the same physical birth
  unbind(agent: ObservedAgent): void {
    this.members.set(agent.id, { id: agent.id, kind: agent.kind, recoveryProcessKey: agent.recoveryProcessKey });
  }

  // keep private scopes separate from npm package membership and restart permission
  exclude(agent: ObservedAgent, roots: readonly string[]): void {
    // unknown births cannot receive an installation exclusion
    if (agent.recoveryProcessKey === undefined || roots.length === 0) return;
    this.members.set(agent.id, { ...agent, disjointFrom: [...roots] });
  }

  // retain one synchronous producer lease throughout its asynchronous mutation
  enter(target?: string): (() => void) | undefined {
    const producer: Producer = target === undefined ? {} : (agentKinds as readonly string[]).includes(target)
      ? { kind: target as AgentKind } : this.members.get(target) ?? {};
    const bypass = this.owner.getStore();
    // unknown producers cannot enter a possibly overlapping fence
    if ([...this.reserved].some(([token, scope]) => overlaps(producer, scope)
        && !(bypass?.active === true && bypass.token === token))) return undefined;
    const lease = Symbol('managed-producer');
    this.active.set(lease, producer);
    // release only this captured producer scope even after its holder changes
    return () => { this.active.delete(lease); };
  }

  // freeze an overlapping group only when all admitted producers have settled
  reserve(kinds: readonly AgentKind[], roots?: readonly string[]): ManagedUpdateReservation | undefined {
    const scope = { kinds, roots };
    // unknown in-flight effects cannot be assumed disjoint
    if (kinds.length === 0 || [...this.active.values()].some(producer => overlaps(producer, scope))
        || [...this.reserved.values()].some(other => other.kinds.some(kind => overlaps({ kind, roots: other.roots }, scope)))) return undefined;
    const token = Symbol('managed-update');
    this.reserved.set(token, scope);
    return {
      // release only this exact reservation and leave newer owners untouched
      release: () => { this.reserved.delete(token); },
      // permit only the coordinator's exact replacement while ordinary input remains fenced
      run: async operation => {
        // released reservations cannot authorize later detached work
        if (!this.reserved.has(token)) throw new Error('reservation released');
        const scope = { token, active: true };
        try { return await this.owner.run(scope, operation); }
        finally { scope.active = false; }
      }
    };
  }
}
