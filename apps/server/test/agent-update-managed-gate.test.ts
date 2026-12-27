import { describe, expect, it } from 'vitest';
import { AgentUpdateManagedGate } from '../src/agent-updates/managed-gate.js';

// verify scoped admissions without invoking any host commands
describe('managed agent update gate', () => {
  // keep unrelated installations available while one shared group is reserved
  it('fences aliases and agent input but not disjoint groups', () => {
    const gate = new AgentUpdateManagedGate();
    gate.observe([{ id: 'one', kind: 'codex' }, { id: 'two', kind: 'claude' }]);
    const reservation = gate.reserve(['codex', 'omx'])!;
    expect(gate.enter('one')).toBeUndefined();
    expect(gate.enter('omx')).toBeUndefined();
    const release = gate.enter('two');
    expect(release).toBeTypeOf('function');
    release?.();
    reservation.release();
    expect(gate.reserve(['codex'])).toBeDefined();
  });

  // retain input into a known disjoint holder without opening the configured launch route
  it('fences launch kinds and unknown births but not an exact disjoint holder', () => {
    const gate = new AgentUpdateManagedGate();
    gate.bind({ id: 'a', kind: 'codex', recoveryProcessKey: 'birth-a' }, ['a']);
    gate.bind({ id: 'b', kind: 'codex', recoveryProcessKey: 'birth-b' }, ['b']);
    const reservation = gate.reserve(['codex'], ['a'])!;
    expect(gate.enter('a')).toBeUndefined();
    expect(gate.enter('codex')).toBeUndefined();
    const release = gate.enter('b');
    expect(release).toBeDefined();
    release?.();
    gate.observe([{ id: 'b', kind: 'codex', recoveryProcessKey: 'new-birth' }]);
    expect(gate.enter('b')).toBeUndefined();
    reservation.release();
  });

  // scope exclusions never grant restart or survive failed fresh evidence
  it('revokes a same-birth disjoint proof without releasing its reservation', () => {
    const gate = new AgentUpdateManagedGate();
    const agent = { id: 'protected', kind: 'codex' as const, recoveryProcessKey: 'same-birth' };
    gate.exclude(agent, ['host-package']);
    const lease = gate.reserve(['codex', 'omx'], ['host-package'])!;
    const release = gate.enter(agent.id);
    expect(release).toBeDefined();
    release?.();
    expect(gate.enter('codex')).toBeUndefined();
    gate.unbind(agent);
    expect(gate.enter(agent.id)).toBeUndefined();
    lease.release();
  });

  // reserve only after preexisting asynchronous producers finish
  it('cannot reserve an active producer or reuse a released bypass', async () => {
    const gate = new AgentUpdateManagedGate();
    const release = gate.enter('codex')!;
    expect(gate.reserve(['codex'])).toBeUndefined();
    release();
    const reservation = gate.reserve(['codex'])!;
    await reservation.run(async () => {
      const nested = gate.enter('codex');
      expect(nested).toBeTypeOf('function');
      nested?.();
    });
    expect(gate.enter('codex')).toBeUndefined();
    reservation.release();
    await expect(reservation.run(async () => true)).rejects.toThrow('reservation released');
  });

  // unobserved agents cannot enter a locked installation through an unknown id
  it('blocks unknown targets during reservations and makes release idempotent', () => {
    const gate = new AgentUpdateManagedGate();
    const reservation = gate.reserve(['codex'])!;
    expect(gate.enter('not-observed')).toBeUndefined();
    reservation.release();
    reservation.release();
    gate.enter('not-observed')?.();
    const active = gate.enter('codex')!;
    active();
    active();
    expect(gate.reserve(['codex'])).toBeDefined();
  });
});
