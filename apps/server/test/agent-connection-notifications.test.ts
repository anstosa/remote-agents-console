import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../src/domain/models.js';
import { AgentConnectionNotifications, type AgentConnectionNotification } from '../src/agent-connection-notifications.js';
import { ConsoleEvents } from '../src/events.js';
import { AgentNotificationCoordinator, pushNotifications } from '../src/notifications.js';

let deliver: ReturnType<typeof vi.fn<(message: AgentConnectionNotification, agent?: Agent) => Promise<void>>>;
let monitor: AgentConnectionNotifications;

const context = { projectName: 'Remote Agents', worktreeName: 'Shared', multipleWorktrees: false };

// model the server's explicit disconnected markers without inventing exit semantics
const observation = (overrides: Partial<Agent> = {}) => ({
  context,
  observedAt: performance.now(),
  agent: {
    id: 'socket:%1', transport: 'tmux', panel: 'terminal', home: '/workspace',
    title: 'Working', kind: 'codex', attention: 'working', worktreeId: 'shared', stale: true,
    ...overrides
  } as Agent
});

// use a deterministic clock without waiting through real outages
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
  vi.setSystemTime(new Date('2026-12-12T12:00:00Z'));
  deliver = vi.fn().mockResolvedValue(undefined);
  monitor = new AgentConnectionNotifications(deliver);
});
// restore the process clock after each isolated monitor
afterEach(() => { vi.useRealTimers(); });

describe('agent connection notifications', () => {
  // require a fresh observation at two minutes and coalesce every later poll
  it.each(['tmux', 'native'])('alerts once after two minutes of %s disconnection', async mode => {
    // each poll carries its own current probe evidence
    const disconnected = () => mode === 'tmux' ? observation() : observation({
      stale: undefined, transport: 'structured', panel: 'transcript',
      structured: { lifecycle: 'failed', nativeHolderReconnect: true, revision: 1, switchable: false }
    });
    monitor.observe([disconnected()]);
    await vi.advanceTimersByTimeAsync(119_999);
    monitor.observe([disconnected()]);
    expect(deliver).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(deliver).not.toHaveBeenCalled();
    // the producer carries the exact observed agent lifetime into delivery
    const issued = disconnected();
    monitor.observe([issued]);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledExactlyOnceWith({
      kind: 'disconnected', title: 'Agent disconnected in Remote Agents',
      body: 'Shared: connection has not recovered for 2 minutes',
      tag: 'agent-disconnected-socket:%1', url: '/#agent=socket%3A%251'
    }, issued.agent);
    expect(deliver.mock.calls[0]?.[1]).toBe(issued.agent);
    await vi.advanceTimersByTimeAsync(240_000);
    monitor.observe([disconnected()]);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledOnce();
  });

  // short outages must not accumulate into a notification
  it.each(['recovery', 'removal'])('restarts the grace window after %s', async mode => {
    monitor.observe([observation()]);
    await vi.advanceTimersByTimeAsync(119_999);
    monitor.observe(mode === 'recovery' ? [observation({ stale: undefined })] : []);
    await vi.advanceTimersByTimeAsync(240_000);
    expect(deliver).not.toHaveBeenCalled();
    monitor.observe([observation()]);
    await vi.advanceTimersByTimeAsync(119_999);
    monitor.observe([observation()]);
    expect(deliver).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    monitor.observe([observation()]);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledOnce();
  });

  // no new notification follows an already-recovered deadline snapshot
  it('does not send from an old snapshot if observation pauses past the deadline', async () => {
    monitor.observe([observation()]);
    await vi.advanceTimersByTimeAsync(240_000);
    monitor.observe([observation({ stale: undefined })]);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).not.toHaveBeenCalled();
  });

  // slow discovery must not promote a pre-deadline snapshot at its eventual return time
  it('waits for an observation started after the deadline and ignores wall-clock changes', async () => {
    monitor.observe([observation()]);
    vi.setSystemTime(new Date('2027-01-01T12:00:00Z'));
    monitor.observe([observation()]);
    expect(deliver).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(119_999);
    const startedAt = performance.now();
    await vi.advanceTimersByTimeAsync(60_000);
    monitor.observe([observation()], startedAt);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).not.toHaveBeenCalled();
    monitor.observe([observation()]);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledOnce();
  });

  // cached tmux backoff is not a new failed probe even when the dashboard itself is fresh
  it('waits for an actual tmux failure observed after the grace window', async () => {
    monitor.observe([{ ...observation(), observedAt: 0 }]);
    await vi.advanceTimersByTimeAsync(120_000);
    monitor.observe([{ ...observation(), observedAt: 110_000 }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    monitor.observe([{ ...observation(), observedAt: 130_000 }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledOnce();
  });

  // recovery or socket retirement can remove probe evidence before a degraded snapshot returns
  it('does not alert for stale tmux rows without exact probe evidence', async () => {
    monitor.observe([observation()]);
    await vi.advanceTimersByTimeAsync(120_000);
    monitor.observe([{ ...observation(), observedAt: undefined }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).not.toHaveBeenCalled();
    monitor.observe([observation({ stale: undefined })]);
    expect(deliver).not.toHaveBeenCalled();
  });

  // failed attempts change process keys but do not constitute a recovered connection
  it('keeps the original window through failed native reconnect attempts', async () => {
    const disconnected = observation({ stale: undefined, structured: { lifecycle: 'failed', nativeHolderReconnect: true, revision: 1, switchable: false } });
    monitor.observe([{ ...disconnected, agent: { ...disconnected.agent, recoveryProcessKey: 'first' } }]);
    await vi.advanceTimersByTimeAsync(60_000);
    monitor.observe([{ ...disconnected, agent: { ...disconnected.agent, recoveryProcessKey: 'second' } }]);
    await vi.advanceTimersByTimeAsync(60_000);
    monitor.observe([disconnected]);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledOnce();
    monitor.observe([observation({ stale: undefined })]);
    monitor.observe([disconnected]);
    await vi.advanceTimersByTimeAsync(120_000);
    monitor.observe([disconnected]);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  // the operator's intentional exits and ordinary launch failures must stay quiet
  it.each(['starting', 'live', 'exited', 'failed'] as const)('ignores ordinary %s lifecycle without a disconnect marker', async lifecycle => {
    const current = observation({ stale: undefined, structured: { lifecycle, revision: 1, switchable: false } });
    monitor.observe([current]);
    await vi.advanceTimersByTimeAsync(120_000);
    monitor.observe([current]);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).not.toHaveBeenCalled();
  });

  // one endpoint failure must not cause repeated alerts or block another agent
  it('isolates agents and delivery failures without restarting an outage', async () => {
    deliver.mockRejectedValue(new Error('push unavailable'));
    monitor.observe([observation()]);
    await vi.advanceTimersByTimeAsync(60_000);
    monitor.observe([observation(), observation({ id: 'second' })]);
    await vi.advanceTimersByTimeAsync(60_000);
    monitor.observe([observation(), observation({ id: 'second' })]);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60_000);
    monitor.observe([observation(), observation({ id: 'second' })]);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(deliver.mock.calls[1]?.[0]).toMatchObject({ tag: 'agent-disconnected-second' });
  });

  // keep the existing zero-window event subscriber as the delivery boundary
  it('delivers through console events without attention observation and cancels on shutdown', async () => {
    const coordinator = new AgentNotificationCoordinator(deliver);
    const observe = vi.spyOn(coordinator, 'observe');
    const events = new ConsoleEvents();
    const stop = pushNotifications(events, coordinator, deliver);
    events.emit({ type: 'agent-connections', agents: [observation()] });
    await vi.advanceTimersByTimeAsync(120_000);
    events.emit({ type: 'agent-connections', agents: [observation()] });
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledOnce();
    expect(observe).not.toHaveBeenCalled();
    events.emit({ type: 'agent-connections', agents: [observation({ id: 'second' })] });
    await vi.advanceTimersByTimeAsync(120_000);
    events.emit({ type: 'agent-connections', agents: [observation({ id: 'second' })] });
    stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledOnce();
    coordinator.stop();
  });
});
