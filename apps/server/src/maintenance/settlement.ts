import { createHash } from 'node:crypto';
import type { MaintenanceCloseProof, MaintenanceQueueEntry } from './gate.js';

/** One actual liveness/identity observation from the owning discovery boundary. */
export type MaintenanceHolderObservation = Readonly<{
  agentId: string;
  kind: string;
  /** Exact PID/start/pane/socket/process proof hashed by the owning observer. */
  holderIdentity: string;
  processGeneration: number;
  conversationId: string;
  /** Durable native or terminal turn frontier, not a process-local counter. */
  turnIdentity: string;
  state: 'idle' | 'working' | 'question' | 'unknown';
  openQuestions: number;
  verified: boolean;
}>;

/** A complete inventory, with non-live queues distinguished rather than discarded. */
export type MaintenanceObservation = Readonly<{
  complete: boolean;
  holders: readonly MaintenanceHolderObservation[];
  liveQueue: readonly MaintenanceQueueEntry[];
  nonLiveQueue: readonly MaintenanceQueueEntry[];
  activeScopes: readonly string[];
  queueDigest: string;
  mutationGeneration: number;
}>;

const digestPattern = /^[a-f0-9]{64}$/u;
const promptIdPattern = /^[A-Za-z0-9_-]{12,64}$/u;

// accept bounded exact identities but never infer a missing frontier
const identity = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 4_096 && !value.includes('\0');

// separate the holder digest from the settled turn/queue digest
const digest = (domain: string, value: unknown): string => createHash('sha256').update(domain).update('\0').update(JSON.stringify(value)).digest('hex');

/** Canonicalize a complete settled proof; unavailable/ambiguous evidence is not idle. */
function canonical(observation: MaintenanceObservation) {
  // a complete known inventory and empty live queue are mandatory
  if (!observation.complete || !digestPattern.test(observation.queueDigest) || !Number.isSafeInteger(observation.mutationGeneration) || observation.mutationGeneration < 0 || observation.liveQueue.length !== 0 || observation.activeScopes.length !== 0) return undefined;
  const ids = new Set<string>();
  const holderIdentities = new Set<string>();
  // sort the exact holder set, rejecting duplicates and ambiguous shared ownership
  const holders = [...observation.holders].sort((left, right) => left.agentId.localeCompare(right.agentId));
  for (const holder of holders) {
    // no process or turn proof can be replaced by an idle dashboard label
    if (!holder.verified || holder.state !== 'idle' || holder.openQuestions !== 0 || !identity(holder.agentId) || !identity(holder.kind) || !digestPattern.test(holder.holderIdentity) || !Number.isSafeInteger(holder.processGeneration) || holder.processGeneration < 0 || !identity(holder.conversationId) || !identity(holder.turnIdentity) || ids.has(holder.agentId) || holderIdentities.has(holder.holderIdentity)) return undefined;
    ids.add(holder.agentId);
    holderIdentities.add(holder.holderIdentity);
  }
  const liveScopes = new Set([...ids].map(id => `agent:${id}`));
  const stale = [...observation.nonLiveQueue].sort((left, right) => left.scope.localeCompare(right.scope) || left.promptId.localeCompare(right.promptId));
  const keys = new Set<string>();
  // prove non-live queues were separately accounted for, never hide live work
  for (const entry of stale) {
    const key = JSON.stringify([entry.scope, entry.promptId]);
    if (!identity(entry.scope) || !promptIdPattern.test(entry.promptId) || liveScopes.has(entry.scope) || keys.has(key)) return undefined;
    keys.add(key);
  }
  // deliberately omit volatile observed counters from the restart-stable receipt
  const identities = holders.map(holder => [holder.agentId, holder.kind, holder.holderIdentity, holder.processGeneration, holder.conversationId]);
  const turns = holders.map(holder => [holder.agentId, holder.turnIdentity]);
  return {
    mutationGeneration: observation.mutationGeneration,
    queueDigest: observation.queueDigest,
    identities,
    turns,
    nonLiveQueue: stale.map(entry => [entry.scope, entry.promptId])
  };
}

/**
 * Mint a proof only from two complete stable observations made under the gate's
 * trusted transition callback. It does not itself verify operating-system liveness
 * or acquire a lease; those remain obligations of the actual holder/queue owner.
 */
export function proveMaintenanceSettlement(first: MaintenanceObservation, second: MaintenanceObservation): MaintenanceCloseProof | undefined {
  const before = canonical(first);
  const after = canonical(second);
  // any local mutation, holder, turn, or non-live queue drift requires a fresh proof
  if (before === undefined || after === undefined || JSON.stringify(before) !== JSON.stringify(after)) return undefined;
  return {
    holderProofDigest: digest('rac-maintenance-holders-v1', after.identities),
    settledProofDigest: digest('rac-maintenance-settled-v1', [after.identities, after.turns, after.nonLiveQueue, after.queueDigest])
  };
}
