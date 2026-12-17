import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CleanupMonitor } from '../src/cleanup/monitor.js';
import { Conductor } from '../src/conductor/service.js';
import { MaintenanceGate } from '../src/maintenance/gate.js';
import { Watches } from '../src/watches/service.js';

const controller = 'maintenance-automatic-work-controller';

afterEach(() => {
  vi.useRealTimers();
});

describe('automatic work maintenance admission', () => {
  // a nested Conductor owner retains its live admission after drain begins
  it('admits an in-flight Conductor launch and refuses detached relaunch work', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-maintenance-conductor-'));
    try {
      const gate = await MaintenanceGate.load(join(root, 'gate.json'));
      const launch = vi.fn(async () => 'conductor-id');
      const restart = vi.fn(async () => true);
      const close = vi.fn(async () => true);
      const stop = vi.fn(async () => true);
      const agents = { onChange: vi.fn(), agents: async () => [], launch, restart, close, stop, contextTokens: () => 0 };
      const conductor = new Conductor({ kind: 'pi', projectId: 'proj' } as never, agents as never, 'place', async () => ({ id: 'place', kind: 'directory', projectId: 'proj', label: 'Proj', home: '/repo' }) as never, vi.fn(), async () => '', undefined, gate);

      const admitted = await gate.withAdmission(async () => {
        const draining = await gate.beginDrain(controller);
        if (!draining.ok) throw new Error(draining.reason);
        await conductor.start();
      });
      expect(admitted.ok).toBe(true);
      expect(launch).toHaveBeenCalledOnce();

      const detached = new Conductor({ kind: 'pi', projectId: 'proj' } as never, agents as never, 'place', async () => ({ id: 'place', kind: 'directory', projectId: 'proj', label: 'Proj', home: '/repo' }) as never, vi.fn(), async () => '', undefined, gate);
      await detached.start();
      expect(launch).toHaveBeenCalledOnce();
      expect(restart).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // restart and retirement remain due without stopping existing holders
  it('retries Conductor restart and retirement after maintenance reopens', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-maintenance-conductor-retry-'));
    try {
      const gate = await MaintenanceGate.load(join(root, 'gate.json'));
      const draining = await gate.beginDrain(controller);
      if (!draining.ok) throw new Error(draining.reason);
      const restart = vi.fn(async () => true);
      const close = vi.fn(async () => true);
      const kept = { id: 'kept', placeId: 'place', kind: 'pi', sandboxed: true, structured: { role: 'conductor', lifecycle: 'exited' } };
      const extra = { id: 'extra', placeId: 'other', kind: 'pi', sandboxed: true, structured: { role: 'conductor', lifecycle: 'live' } };
      // unchanged confinement must not enter a sandbox migration
      const setConductorSandbox = vi.fn(async () => false);
      const base = { onChange: vi.fn(), launch: vi.fn(), restart, close, stop: vi.fn(), setConductorSandbox, contextTokens: () => 0 };
      const restarting = new Conductor({ kind: 'pi', projectId: 'proj' } as never, { ...base, agents: async () => [kept] } as never, 'place', async () => undefined, vi.fn(), async () => '', undefined, gate);
      const retiring = new Conductor({ kind: 'pi', projectId: 'proj' } as never, { ...base, agents: async () => [{ ...kept, structured: { ...kept.structured, lifecycle: 'live' } }, extra] } as never, 'place', async () => undefined, vi.fn(), async () => '', undefined, gate);

      await restarting.start();
      await retiring.start();
      expect(restart).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();

      const reopened = await gate.abortDrain(draining.epoch, controller);
      if (!reopened.ok) throw new Error(reopened.reason);
      await restarting.start();
      await retiring.start();
      expect(restart).toHaveBeenCalledWith('kept');
      expect(close).toHaveBeenCalledWith('extra', { retired: true });
      expect(setConductorSandbox).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // rearm and delivery remain durable while draining, then retry when open
  it('preserves command Watch holder and outbox work on refusal', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-maintenance-watches-'));
    try {
      const gate = await MaintenanceGate.load(join(root, 'gate.json'));
      const draining = await gate.beginDrain(controller);
      if (!draining.ok) throw new Error(draining.reason);
      const file = join(root, 'watches.json');
      const record = { id: 'watch-one', owner: { kind: 'agent', agentId: 'agent-one' }, description: 'build', createdAt: new Date(1_000).toISOString(), sequence: 1, outbox: ['waiting event'], kind: 'command', command: 'build', placeId: 'place', agentKind: 'pi', read: 0 };
      await writeFile(file, JSON.stringify([record]));
      const holder = { agentId: 'watch-one', socket: '/tmp/watch.sock', pane: '%1' };
      const open = vi.fn(async () => holder);
      const submit = vi.fn(async () => 'prompt-one');
      const channel = { send: () => {}, onLine: () => {}, onClose: () => {}, close: () => {} };
      const watches = new Watches({
        file,
        events: { on: () => undefined } as never,
        github: { pullRequest: async () => { throw new Error('unused'); }, reviewRequests: async () => [] },
        commands: { open, connect: async (_holder, from) => ({ channel, from }), status: async () => undefined, close: async () => {} },
        submit,
        sent: async () => [],
        sandboxOf: async () => ({ place: { id: 'place', kind: 'directory', projectId: 'proj', label: 'Proj', home: '/repo' } as never, kind: 'pi' }),
        logPath: async () => undefined,
        maintenance: gate
      });

      await watches.check();
      expect(open).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual([record]);

      const reopened = await gate.abortDrain(draining.epoch, controller);
      if (!reopened.ok) throw new Error(reopened.reason);
      await watches.check();
      expect(open).toHaveBeenCalledOnce();
      expect(submit).toHaveBeenCalledWith('agent-one', 'waiting event');
      expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject([{ id: 'watch-one', holder, outbox: [] }]);
      await watches.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // refused periodic scans stay due for the next open interval
  it('retries the cleanup monitor after maintenance reopens', async () => {
    vi.useFakeTimers();
    const root = await mkdtemp(join(tmpdir(), 'rac-maintenance-cleanup-'));
    try {
      const gate = await MaintenanceGate.load(join(root, 'gate.json'));
      const draining = await gate.beginDrain(controller);
      if (!draining.ok) throw new Error(draining.reason);
      const scan = vi.fn(async () => []);
      const refresh = vi.fn(async () => undefined);
      const monitor = new CleanupMonitor({ scan }, { refresh } as never, 1_000, gate);

      monitor.start();
      await vi.waitFor(() => expect(scan).not.toHaveBeenCalled());
      const reopened = await gate.abortDrain(draining.epoch, controller);
      if (!reopened.ok) throw new Error(reopened.reason);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(scan).toHaveBeenCalledOnce());
      expect(refresh).toHaveBeenCalledWith('cleanup');
      monitor.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
