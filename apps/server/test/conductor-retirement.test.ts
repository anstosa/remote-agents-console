import { describe, expect, it, vi } from 'vitest';
import { Conductor } from '../src/conductor/service.js';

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
    expect(setConductorSandbox).toHaveBeenCalledWith('same-codex', false);
    // a refused transition becomes due again on the next lifecycle change
    setConductorSandbox.mockImplementationOnce(async () => { kept.sandboxed = false; return true; });
    changed?.();
    await vi.waitFor(() => expect(setConductorSandbox).toHaveBeenCalledTimes(2));
    expect(agents.close).not.toHaveBeenCalled();
    expect(agents.restart).not.toHaveBeenCalled();
    expect(agents.launch).not.toHaveBeenCalled();
  });
});
