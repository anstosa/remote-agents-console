import { describe, expect, it } from 'vitest';
import { proveMaintenanceSettlement, type MaintenanceObservation } from '../src/maintenance/settlement.js';

// use fabricated identity evidence only within deterministic proof tests
function observation(): MaintenanceObservation {
  return {
    complete: true,
    holders: [
      { agentId: 'one', kind: 'codex', holderIdentity: 'a'.repeat(64), processGeneration: 3, conversationId: 'thread-one', turnIdentity: 'turn-1-settled', state: 'idle', openQuestions: 0, verified: true },
      { agentId: 'two', kind: 'omx', holderIdentity: 'b'.repeat(64), processGeneration: 5, conversationId: 'thread-two', turnIdentity: 'turn-2-settled', state: 'idle', openQuestions: 0, verified: true }
    ],
    liveQueue: [],
    nonLiveQueue: [{ scope: 'agent:departed', promptId: 'abcd1234efgh5678' }],
    activeScopes: [],
    queueDigest: 'd'.repeat(64),
    mutationGeneration: 6
  };
}

describe('maintenance settlement evidence', () => {
  // stable durable holder/turn/queue proof survives service-local counter reset
  it('proves the same exact settled inventory independently of order and local restart counters', () => {
    const first = observation();
    const current = { ...first, holders: [...first.holders].reverse() };
    const proof = proveMaintenanceSettlement(first, current);
    expect(proof).toEqual({ holderProofDigest: expect.stringMatching(/^[a-f0-9]{64}$/), settledProofDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const rebooted = { ...current, mutationGeneration: 0 };
    expect(proveMaintenanceSettlement(rebooted, rebooted)).toEqual(proof);
  });

  // refuse unknown state, stale/duplicated ownership, a pending answer or queued activity
  it('rejects incomplete, active, ambiguous or changed evidence', () => {
    const first = observation();
    const holder = first.holders[0]!;
    for (const modified of [
      { ...first, complete: false },
      { ...first, holders: [{ ...holder, verified: false }, first.holders[1]!] },
      { ...first, holders: [{ ...holder, state: 'unknown' as const }, first.holders[1]!] },
      { ...first, holders: [{ ...holder, openQuestions: 1 }, first.holders[1]!] },
      { ...first, holders: [{ ...holder, state: 'working' as const }, first.holders[1]!] },
      { ...first, holders: [holder, holder] },
      { ...first, holders: [{ ...holder, holderIdentity: 'c'.repeat(64) }, first.holders[1]!] },
      { ...first, holders: [{ ...holder, turnIdentity: 'different-turn' }, first.holders[1]!] },
      { ...first, liveQueue: [{ scope: 'agent:one', promptId: 'abcd1234efgh5678' }] },
      { ...first, nonLiveQueue: [{ scope: 'agent:one', promptId: 'abcd1234efgh5678' }] },
      { ...first, activeScopes: ['agent:one'] },
      { ...first, mutationGeneration: 7 },
      { ...first, queueDigest: 'e'.repeat(64) }
    ]) expect(proveMaintenanceSettlement(first, modified)).toBeUndefined();
  });
});
