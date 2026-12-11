// croner reads the process zone dynamically, so pin due-instant math
process.env.TZ = 'America/Los_Angeles';

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LaunchService } from '../src/launch/service.js';
import { MaintenanceGate } from '../src/maintenance/gate.js';
import { worktreePlace } from '../src/places/places.js';
import { Scheduler, type ScheduledNote } from '../src/schedule/scheduler.js';
import type { Schedule } from '../src/schedule/types.js';
import type { SocketRef } from '../src/domain/models.js';
import { testConfig, testWorktree } from './helpers/config.js';

const boot = new Date('2026-01-01T00:00:00-08:00');
const now = new Date('2026-01-05T10:00:00-08:00');
const controller = 'maintenance-launch-test-controller';

/** create one due scheduled note */
function dueNote(id: string, overrides: Partial<Schedule> = {}): ScheduledNote {
  return { key: 'proj', note: { id, schedule: { cron: '0 9 * * *', kind: 'claude', target: { scratch: true }, enabled: true, updatedAt: '2026-01-01T00:00:00-08:00', ...overrides } } };
}

describe('launch and scheduler maintenance admission', () => {
  // refused work stays due while already-running work still reconciles
  it('preserves due schedules across a drain refusal', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-maintenance-scheduler-'));
    try {
      const gate = await MaintenanceGate.load(join(root, 'gate.json'));
      const draining = await gate.beginDrain(controller);
      if (!draining.ok) throw new Error(draining.reason);
      const run = vi.fn(async () => undefined);
      const reconcile = vi.fn(async () => undefined);
      const running = dueNote('running');
      running.note.schedule!.lastRun = { at: '2026-01-05T17:00:00.000Z', status: 'running', agentId: 'agent-1', startedAt: '2026-01-05T09:00:00-08:00' };
      const scheduler = new Scheduler(async () => [dueNote('due'), running], run, boot, undefined, reconcile, gate);

      await scheduler.tick(now);
      expect(run).not.toHaveBeenCalled();
      expect(reconcile).toHaveBeenCalledWith('proj', 'running');

      const reopened = await gate.abortDrain(draining.epoch, controller);
      if (!reopened.ok) throw new Error(reopened.reason);
      await scheduler.tick(now);
      expect(run).toHaveBeenCalledOnce();
      expect(run).toHaveBeenCalledWith('proj', 'due', '2026-01-05T17:00:00.000Z');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // nested launch owners reuse only the scheduler's still-live admission
  it('retains the scheduler admission through nested session launch and reacquires after return', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-maintenance-launch-'));
    try {
      const gate = await MaintenanceGate.load(join(root, 'gate.json'));
      const socket: SocketRef = { fingerprint: 'socket', path: '/tmp/test-tmux.sock', device: 1, inode: 2 };
      const worktree = testWorktree({ id: 'proj:/repo', projectId: 'proj', path: '/repo', identity: '/repo' });
      const createConsoleShellWindow = vi.fn(async () => '%9');
      const config = testConfig({
        launchHome: '/home/test',
        adapters: {
          claude: { program: process.execPath, args: [], env: {}, launchable: true },
          codex: { program: process.execPath, args: [], env: {}, launchable: true }
        }
      });
      const launch = new LaunchService(
        config,
        { find: async () => [socket] },
        { createConsoleShellWindow } as never,
        undefined,
        undefined,
        () => [worktree],
        () => new Set(),
        async () => ({ socket, session: '$1' }),
        undefined,
        undefined,
        gate
      );
      let epoch: string | undefined;
      const scheduler = new Scheduler(async () => [dueNote('nested')], async () => {
        const draining = await gate.beginDrain(controller);
        if (!draining.ok) throw new Error(draining.reason);
        epoch = draining.epoch;
        expect(gate.snapshot().phase).toBe('draining');
        expect(await launch.createConsoleShell(worktreePlace(worktree), 'build')).toBe('%9');
      }, boot, undefined, undefined, gate);

      await scheduler.tick(now);
      expect(createConsoleShellWindow).toHaveBeenCalledOnce();
      expect(gate.snapshot()).toMatchObject({ phase: 'draining', activeAdmissions: 0 });

      expect(await launch.createConsoleShell(worktreePlace(worktree), 'blocked')).toBeUndefined();
      expect(await launch.startWorktreeShell(worktree)).toBe(false);
      expect(await launch.openNewTaskWindow(worktree, 'operation-one', 'a'.repeat(64), 'task')).toBeUndefined();
      expect(await launch.launch(worktree.id, 'claude')).toBe(false);
      expect(await launch.launchReviewRun(worktree.id, 'claude', { runId: 'review-123', label: 'Review', extraArgs: [], replacedFlags: new Map() })).toBe(false);
      expect(await launch.launchUpdateAdvisor('/repo', 'a'.repeat(40))).toBe(false);
      expect(createConsoleShellWindow).toHaveBeenCalledOnce();
      expect(epoch).toMatch(/^[A-Za-z0-9_-]{32}$/u);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
