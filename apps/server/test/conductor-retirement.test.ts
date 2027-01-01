import { describe, expect, it, vi } from 'vitest';
import { Conductor } from '../src/conductor/service.js';
import type { AgentLifecycle } from '../src/domain/models.js';

// model an unresolved prior holder without granting a successor any launch authority
function fixture(retained = false, target: 'claude' | 'codex' = 'claude', current: 'pi' | 'claude' | 'codex' = 'pi', qualified = true) {
  const prior = { id: 'prior', placeId: 'old-place', kind: current, structured: { role: 'conductor', lifecycle: 'live' } };
  const kept = { id: 'kept', placeId: 'place', kind: target, sandboxed: true, structured: { role: 'conductor', lifecycle: 'exited' } };
  let records = retained ? [prior, kept] : [prior];
  let retired = false;
  let changed: (() => void) | undefined;
  const order: string[] = [];
  const close = vi.fn(async () => {
    order.push('retire');
    // only a confirmed physical retirement removes the predecessor from this view
    if (retired) records = records.filter(value => value.id !== prior.id);
    return retired;
  });
  const launch = vi.fn(async () => { order.push('launch'); return 'successor'; });
  const restart = vi.fn(async () => { order.push('restart'); return true; });
  // retry the actual registered lifecycle subscription rather than starting the service twice
  const onChange = vi.fn((listener: () => void) => { changed = listener; });
  const compact = vi.fn(async () => 'ok');
  const notify = vi.fn();
  const canReplace = vi.fn(() => qualified);
  const agents = { onChange, agents: async () => records, close, launch, restart, compact, contextTokens: () => 0 };
  const conductor = new Conductor({ kind: target, projectId: 'project' } as never, agents as never, 'place',
    async () => ({ id: 'place', kind: 'directory', projectId: 'project', label: 'Fixture', home: '/fixture' }) as never,
    notify, async () => '', undefined, undefined, canReplace);
  return { conductor, close, launch, restart, compact, notify, canReplace, order,
    // explicit observed retirement, not elapsed time, permits the later retry
    confirmRetirement() { retired = true; changed?.(); }
  };
}

// model notifications and holder recovery through the lifecycle subscription
function recoveryFixture() {
  const state: { lifecycle: AgentLifecycle; disconnected: boolean } = { lifecycle: 'live', disconnected: false };
  let onChange: (() => void) | undefined;
  const unsubscribe = vi.fn();
  const notify = vi.fn();
  const restart = vi.fn(async () => false);
  const recover = vi.fn<(id: string, options: { signal?: AbortSignal; sandboxed?: boolean }) => Promise<boolean>>(async () => false);
  const agents = {
    // capture the listener and return its shutdown callback
    onChange: (listener: () => void) => { onChange = listener; return unsubscribe; },
    // keep the same agent across disconnection and reconciliation
    agents: async () => [{ id: 'same-codex', placeId: 'place', kind: 'codex', sandboxed: true,
      structured: { role: 'conductor', lifecycle: state.lifecycle, ...(state.disconnected ? { nativeHolderReconnect: true } : {}) } }],
    restart,
    recoverConductorConnection: recover,
    // drain the persistence queue before shutdown completes
    saved: async () => {},
    // keep compaction out of the fixture
    contextTokens: () => 0
  };
  const conductor = new Conductor({ kind: 'codex', projectId: 'project' } as never, agents as never, 'place',
    async () => undefined, notify, async () => '');
  return { conductor, state, notify, restart, recover, unsubscribe,
    // publish a change through the registered listener
    changed: () => onChange?.() };
}

describe('Conductor predecessor retirement', () => {
  // a missing protected runtime cannot turn a working legacy conductor off
  it('preserves the predecessor before codex qualification', async () => {
    const f = fixture(false, 'codex', 'pi', false);
    await f.conductor.start();
    expect(f.close).not.toHaveBeenCalled();
    expect(f.launch).not.toHaveBeenCalled();
    expect(f.notify).toHaveBeenCalledOnce();
    expect(f.notify).toHaveBeenCalledWith(expect.objectContaining({ tag: 'conductor-codex-unavailable',
      body: expect.stringContaining('private Codex installation') }));
    expect(await f.conductor.compact('keep serving Pi')).toBe('ok');
    expect(f.compact).toHaveBeenCalledWith('prior', { instructions: 'keep serving Pi', state: expect.any(Function) });
  });

  // cold-cutover admission must not suppress an already selected healthy owner's lifecycle
  it.each([false, true])('keeps same-owner lifecycle independent of cold allocation readiness (unavailable=%s)', async unavailable => {
    const kept = { id: 'same-codex', placeId: 'place', kind: 'codex', sandboxed: true, structured: { role: 'conductor', lifecycle: 'live' } };
    const stop = vi.fn(async () => true);
    const compact = vi.fn(async () => 'ok');
    const canReplace = vi.fn(() => false);
    const agents = { onChange: vi.fn(), agents: async () => [kept], stop, compact, close: vi.fn(), contextTokens: () => 0 };
    const conductor = new Conductor({ kind: 'codex', projectId: 'project', ...(unavailable ? { unavailable: 'missing Project' } : {}) } as never,
      agents as never, 'place', async () => undefined, vi.fn(), async () => '', undefined, undefined, canReplace);
    await conductor.start();
    expect(canReplace).not.toHaveBeenCalled();
    expect(agents.close).not.toHaveBeenCalled();
    // actual project removal still stops the matching protected owner
    if (unavailable) expect(stop).toHaveBeenCalledWith('same-codex', 'Its Project is unavailable: missing Project');
    else expect(await conductor.compact()).toBe('ok');
  });
  // both directions retain the stricter codex writer boundary without changing legacy close calls
  it.each([{ current: 'pi', target: 'codex' }, { current: 'claude', target: 'codex' }, { current: 'codex', target: 'claude' }] as const)(
    'requires exact retirement for $current to $target', async ({ current, target }) => {
      const f = fixture(false, target, current);
      await f.conductor.start();
      expect(f.close).toHaveBeenCalledWith('prior', { retired: true, requireConductorRetirement: true });
      expect(f.launch).not.toHaveBeenCalled();
    });

  // an admitted but refused close cannot make a second physical Conductor
  it('holds a new kind until the predecessor close confirms retirement', async () => {
    const f = fixture();
    await f.conductor.start();
    expect(f.close).toHaveBeenCalledWith('prior', { retired: true });
    expect(f.launch).not.toHaveBeenCalled();
    expect(f.restart).not.toHaveBeenCalled();
    f.confirmRetirement();
    await vi.waitFor(() => expect(f.launch).toHaveBeenCalledOnce());
    expect(f.order).toEqual(['retire', 'retire', 'launch']);
    expect(f.launch).toHaveBeenCalledOnce();
  });

  // qualify the new place against the sole old codex before any replacement starts
  it('moves a Codex Conductor only after its exact old Place retires', async () => {
    const f = fixture(false, 'codex', 'codex');
    await f.conductor.start();
    expect(f.canReplace).toHaveBeenCalledWith('codex', { agentId: 'prior', placeId: 'old-place' });
    expect(f.close).toHaveBeenCalledWith('prior', { retired: true, requireConductorRetirement: true });
    expect(f.launch).not.toHaveBeenCalled();
    f.confirmRetirement();
    await vi.waitFor(() => expect(f.launch).toHaveBeenCalledOnce());
    expect(f.order).toEqual(['retire', 'retire', 'launch']);
  });

  // retained identity is no exception to the one-Conductor physical cutover boundary
  it('holds a retained restart while another holder retirement is unresolved', async () => {
    const f = fixture(true);
    await f.conductor.start();
    expect(f.restart).not.toHaveBeenCalled();
    expect(f.launch).not.toHaveBeenCalled();
    f.confirmRetirement();
    await vi.waitFor(() => expect(f.restart).toHaveBeenCalledWith('kept'));
    expect(f.order).toEqual(['retire', 'retire', 'restart']);
    expect(f.restart).toHaveBeenCalledWith('kept');
  });

  // repeated changes during one held outage cannot spend the crash budget
  it('backs off unsuccessful reconnects without spending the crash budget', async () => {
    const f = recoveryFixture();
    vi.useFakeTimers();
    try {
      await f.conductor.start();
      Object.assign(f.state, { lifecycle: 'failed', disconnected: true });
      f.changed();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.recover).toHaveBeenCalledExactlyOnceWith('same-codex', { signal: expect.any(AbortSignal), sandboxed: true });
      // unrelated changes cannot start a recovery before the deadline
      for (let index = 1; index <= 4; index += 1) {
        f.changed();
        await vi.advanceTimersByTimeAsync(29_999);
        expect(f.recover).toHaveBeenCalledTimes(index);
        await vi.advanceTimersByTimeAsync(1);
        expect(f.recover).toHaveBeenCalledTimes(index + 1);
      }
      expect(f.restart).not.toHaveBeenCalled();
      expect(f.notify).not.toHaveBeenCalled();

      // the recovery marker can clear while the failed lifecycle stays the same
      f.state.disconnected = false;
      f.changed();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.restart).toHaveBeenCalledExactlyOnceWith('same-codex', { signal: expect.any(AbortSignal) });
      expect(f.notify).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await f.conductor.stop();
      vi.useRealTimers();
    }
  });

  // a slow attempt holds its slot and recovery disarms the timer
  it('serializes retries, recovers without an unrelated change and stops on shutdown', async () => {
    const f = recoveryFixture();
    let finishAttempt: ((recovered: boolean) => void) | undefined;
    // hold the first attempt beyond several retry windows
    f.recover.mockImplementationOnce(() => new Promise(resolve => { finishAttempt = resolve; }));
    // the timer drives a second attempt and the provider publishes the recovered state
    f.recover.mockImplementationOnce(async () => {
      Object.assign(f.state, { lifecycle: 'live', disconnected: false });
      f.changed();
      return true;
    });
    vi.useFakeTimers();
    try {
      await f.conductor.start();
      Object.assign(f.state, { lifecycle: 'failed', disconnected: true });
      f.changed();
      await vi.advanceTimersByTimeAsync(30_000);
      f.changed();
      await vi.advanceTimersByTimeAsync(90_000);
      expect(f.recover).toHaveBeenCalledOnce();
      finishAttempt?.(false);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(f.recover).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);

      // shutdown cancels a pending retry and fences any previously queued listener
      Object.assign(f.state, { lifecycle: 'failed', disconnected: true });
      f.changed();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.recover).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(1);
      await f.conductor.stop();
      f.changed();
      await vi.advanceTimersByTimeAsync(90_000);
      expect(f.unsubscribe).toHaveBeenCalledOnce();
      expect(f.recover).toHaveBeenCalledTimes(3);
      expect(f.restart).not.toHaveBeenCalled();
      expect(f.notify).not.toHaveBeenCalled();
    } finally {
      await f.conductor.stop();
      vi.useRealTimers();
    }
  });

  // mode changes keep the existing actor and retry once its reported state advances
  it('changes the retained sandbox mode without an ordinary close or new launch', async () => {
    const kept = { id: 'same-codex', placeId: 'place', kind: 'codex', sandboxed: true, structured: { role: 'conductor', lifecycle: 'live' } };
    let changed: (() => void) | undefined;
    const setConductorSandbox = vi.fn(async () => false);
    const agents = { onChange: (listener: () => void) => { changed = listener; }, agents: async () => [kept],
      setConductorSandbox, restart: vi.fn(), close: vi.fn(), launch: vi.fn(), contextTokens: () => 0 };
    const conductor = new Conductor({ kind: 'codex', projectId: 'project', sandbox: false } as never, agents as never, 'place',
      async () => undefined, vi.fn(), async () => '', undefined, undefined, vi.fn(() => false));
    await conductor.start();
    expect(setConductorSandbox).toHaveBeenCalledWith('same-codex', false, expect.any(AbortSignal));
    // a refused transition becomes due again on the next lifecycle change
    setConductorSandbox.mockImplementationOnce(async () => { kept.sandboxed = false; return true; });
    changed?.();
    await vi.waitFor(() => expect(setConductorSandbox).toHaveBeenCalledTimes(2));
    expect(agents.close).not.toHaveBeenCalled();
    expect(agents.restart).not.toHaveBeenCalled();
    expect(agents.launch).not.toHaveBeenCalled();
  });
});
