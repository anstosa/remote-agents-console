import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentUpdateStatus } from '../src/agent-updates/service.js';
import type { GuardedNotificationStart } from '../src/notification-delivery.js';
import type { ServerUpdatePreview } from '../src/server-admin/service.js';
import type { SystemUpdateNotification } from '../src/system-update-events.js';
import { UpdateNotificationObserver, type UpdateNotificationOutcome } from '../src/update-notifications.js';

const directories: string[] = [];

// remove only isolated journals made by this suite
afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

// allocate one isolated state file for each test or crash simulation
async function stateFile(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'rac-update-notifications-'));
  directories.push(directory);
  return join(directory, 'update-notifications.json');
}

// describe one verifiable preview without fetching upstream commits
function preview(targetSha = 'b'.repeat(40), commitCount = 3): ServerUpdatePreview {
  return {
    available: commitCount > 0,
    rebuildRetryAvailable: false,
    baseSha: commitCount > 0 ? 'a'.repeat(40) : targetSha,
    targetSha,
    fastForwardable: true,
    commitCount,
    commits: [],
    commitsTruncated: false,
    filesTruncated: false,
    advisory: { required: false, reasons: [] }
  };
}

// supply one successful delivery seam
const accepted = async (_message: SystemUpdateNotification): Promise<UpdateNotificationOutcome> => ({ outcome: 'accepted' });
const codexUpdate: AgentUpdateStatus = { kind: 'codex', currentVersion: '1.0.0', latestVersion: '1.1.0', updateAvailable: true };

// exercise server update selection without browser-specific state
describe('server update notifications', () => {
  // start once and retain the existing copy for each confirmed source
  it('starts without page traffic and emits versioned Agent and RAC events from service probes', async () => {
    const file = await stateFile();
    const deliver = vi.fn(accepted);
    const statuses = vi.fn(async (): Promise<AgentUpdateStatus[]> => [
      codexUpdate,
      { ...codexUpdate, kind: 'pi', pinned: true },
      { ...codexUpdate, kind: 'omx' }
    ]);
    const updatePreview = vi.fn(async () => preview());
    const observer = new UpdateNotificationObserver({ file, channel: 'browser', autoUpdate: false, statuses, updatePreview, deliver });

    try {
      observer.start();
      observer.start();
      await observer.tick();
      expect(statuses).toHaveBeenCalledOnce();
      expect(updatePreview).toHaveBeenCalledOnce();
      const events = deliver.mock.calls.map(([message]) => message);
      expect(events).toMatchObject([
        { kind: 'update', schemaVersion: 1, updateSlot: 'rac', updateRevision: 1, title: 'Remote Agent Console update available', body: '3 commits upstream', tag: 'rac-update-v1-rac', url: '/#server-update' },
        { updateSlot: 'agent:codex', title: 'Codex update available', body: '1.0.0 -> 1.1.0', tag: 'rac-update-v1-agent-codex', url: '/#launch' },
        { updateSlot: 'agent:omx', title: 'OMX update available' },
        { updateSlot: 'agent:pi', body: '1.0.0 -> 1.1.0: Pi is bundled in RAC; submit a local pin-update prompt from the launcher' }
      ]);
      expect(observer.snapshot()).toEqual({
        schemaVersion: 1,
        epoch: events[0]!.updateEpoch,
        slots: events.map(event => ({ slot: event.updateSlot, revision: 1, targetId: event.updateTarget }))
      });
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect(await readFile(file, 'utf8')).not.toContain('commits upstream');
      await observer.tick();
      expect(deliver).toHaveBeenCalledTimes(4);
    } finally { await observer.close(); }
  });

  // retain eligibility until the selected browser route has an enrolled target
  it('rechecks a definite browser no-send after enrollment and a restart', async () => {
    const file = await stateFile();
    const deliver = vi.fn(accepted).mockResolvedValueOnce({ outcome: 'not-sent' });
    const options = { file, autoUpdate: false, statuses: async () => [codexUpdate], updatePreview: async () => undefined, deliver };
    const beforeEnrollment = new UpdateNotificationObserver({ ...options, channel: 'browser' });
    await beforeEnrollment.tick();
    await beforeEnrollment.close();

    const enrolled = new UpdateNotificationObserver({ ...options, channel: 'browser' });
    await enrolled.tick();
    await enrolled.tick();
    await enrolled.close();
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(deliver.mock.calls[0]![0]).toEqual(deliver.mock.calls[1]![0]);

    const switched = new UpdateNotificationObserver({ ...options, channel: 'apprise' });
    await switched.tick();
    expect(deliver).toHaveBeenCalledTimes(2);
    await switched.close();
  });

  // replay one proven no-send if enrollment lands during the active poll
  it('coalesces enrollment requests into a follow-up for a pending browser target', async () => {
    const file = await stateFile();
    let signalStarted!: () => void;
    let settle!: (outcome: UpdateNotificationOutcome) => void;
    const started = new Promise<void>(resolve => { signalStarted = resolve; });
    const result = new Promise<UpdateNotificationOutcome>(resolve => { settle = resolve; });
    const deliver = vi.fn(accepted).mockImplementationOnce(() => { signalStarted(); return result; });
    const statuses = vi.fn(async () => [codexUpdate]);
    const observer = new UpdateNotificationObserver({ file, channel: 'browser', autoUpdate: false, statuses, updatePreview: async () => undefined, deliver });

    observer.start();
    const initial = observer.tick();
    await started;
    observer.recheck();
    observer.recheck();
    settle({ outcome: 'not-sent' });
    await initial;
    await observer.tick();
    observer.recheck();
    await observer.close();
    expect(statuses).toHaveBeenCalledTimes(2);
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(deliver.mock.calls[0]![0]).toEqual(deliver.mock.calls[1]![0]);
  });

  // guard against cross-channel duplicate delivery after crashes and uncertainty
  it('does not replay unsettled claims or ambiguous results across restarts', async () => {
    const file = await stateFile();
    let started!: () => void;
    let settle!: (outcome: UpdateNotificationOutcome) => void;
    const proceeding = new Promise<void>(resolve => { started = resolve; });
    const provider = new Promise<UpdateNotificationOutcome>(resolve => { settle = resolve; });
    const deliver = vi.fn(async (_message: SystemUpdateNotification) => { started(); return await provider; });
    const options = { autoUpdate: false, statuses: async () => [codexUpdate], updatePreview: async () => undefined };
    const origin = new UpdateNotificationObserver({ ...options, file, channel: 'browser', deliver });
    const pending = origin.tick();
    await proceeding;

    // recover from the exact bytes written before a possible provider acceptance
    const crashFile = await stateFile();
    await writeFile(crashFile, await readFile(file), { mode: 0o600 });
    const recoveredDelivery = vi.fn(accepted);
    const recovered = new UpdateNotificationObserver({ ...options, file: crashFile, channel: 'apprise', deliver: recoveredDelivery });
    await recovered.tick();
    expect(recoveredDelivery).not.toHaveBeenCalled();
    await recovered.close();

    settle({ outcome: 'ambiguous' });
    await pending;
    await origin.close();
    const switched = new UpdateNotificationObserver({ ...options, file, channel: 'apprise', deliver: recoveredDelivery });
    await switched.tick();
    expect(recoveredDelivery).not.toHaveBeenCalled();
    await switched.close();
  });

  // preserve a target if apprise could not start a request before restart
  it('sends the same comparison once when Apprise becomes available after a local deferral', async () => {
    const file = await stateFile();
    const deliver = vi.fn(accepted).mockResolvedValueOnce({ outcome: 'not-sent', attempted: false });
    const options = { file, channel: 'apprise' as const, autoUpdate: false, statuses: async () => [codexUpdate], updatePreview: async () => undefined, deliver };
    const unavailable = new UpdateNotificationObserver(options);
    await unavailable.tick();
    await unavailable.close();

    const restored = new UpdateNotificationObserver(options);
    await restored.tick();
    await restored.tick();
    await restored.close();
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(deliver.mock.calls[0]![0]).toEqual(deliver.mock.calls[1]![0]);
  });

  // an apprise refusal cannot transfer eligibility without proof of local deferral
  it.each([true, undefined])('does not replay an Apprise refusal with attempted=%s', async attempted => {
    const file = await stateFile();
    const deliver = vi.fn(accepted).mockResolvedValueOnce({ outcome: 'not-sent', attempted });
    const options = { file, autoUpdate: false, statuses: async () => [codexUpdate], updatePreview: async () => undefined, deliver };
    const apprise = new UpdateNotificationObserver({ ...options, channel: 'apprise' });
    await apprise.tick();
    await apprise.tick();
    await apprise.close();
    const browser = new UpdateNotificationObserver({ ...options, channel: 'browser' });
    await browser.tick();
    await browser.close();
    expect(deliver).toHaveBeenCalledOnce();
  });

  // preserve authoritative snapshots through partial failure and policy changes
  it('keeps unavailable observations and emits separate tombstones on verified resolution', async () => {
    const file = await stateFile();
    const deliver = vi.fn(accepted);
    const statuses = vi.fn<() => Promise<AgentUpdateStatus[]>>().mockResolvedValue([codexUpdate]);
    const updatePreview = vi.fn<() => Promise<ServerUpdatePreview | undefined>>().mockResolvedValue(preview());
    const options = { file, channel: 'browser' as const, statuses, updatePreview, deliver };
    const observer = new UpdateNotificationObserver({ ...options, autoUpdate: false });
    await observer.tick();
    const initial = observer.snapshot()!;
    statuses.mockResolvedValue([{ kind: 'codex', updateAvailable: false, error: 'Host unavailable' }]);
    updatePreview.mockRejectedValueOnce(new Error('Probe unavailable'));
    await observer.tick();
    expect(observer.snapshot()).toEqual(initial);
    await observer.close();

    const automatic = new UpdateNotificationObserver({ ...options, autoUpdate: true });
    await automatic.tick();
    expect(automatic.snapshot()).toEqual({ ...initial, slots: [initial.slots[0], { slot: 'agent:codex', revision: 2 }] });
    expect(statuses).toHaveBeenCalledTimes(2);
    expect(deliver).toHaveBeenCalledTimes(2);

    updatePreview.mockResolvedValue({ ...preview('b'.repeat(40), 0), rebuildRetryAvailable: true });
    await automatic.tick();
    expect(automatic.snapshot()?.slots).toEqual([{ slot: 'rac', revision: 2 }, { slot: 'agent:codex', revision: 2 }]);
    expect(deliver).toHaveBeenCalledTimes(2);

    updatePreview.mockResolvedValue(preview('c'.repeat(40), 1));
    await automatic.tick();
    expect(deliver.mock.lastCall?.[0]).toMatchObject({ updateSlot: 'rac', updateRevision: 3, body: '1 commit upstream' });
    expect(automatic.snapshot()?.slots[0]?.targetId).not.toBe(initial.slots[0]?.targetId);
    await automatic.close();
  });

  // apply an installed version ahead of a stale probe or pending provider result
  it('retires only a verified installed target while an older delivery remains in flight', async () => {
    const file = await stateFile();
    let announce!: () => void;
    let complete!: (result: UpdateNotificationOutcome) => void;
    const started = new Promise<void>(resolve => { announce = resolve; });
    const provider = new Promise<UpdateNotificationOutcome>(resolve => { complete = resolve; });
    // hold the initial delivery while terminal evidence reaches the observer
    const deliver = vi.fn(async (_message: SystemUpdateNotification, guard: GuardedNotificationStart): Promise<UpdateNotificationOutcome> => {
      // start the request inside the guard and keep its outcome pending
      const admitted = await guard(() => { announce(); return provider; });
      return admitted === undefined ? { outcome: 'not-sent', attempted: false } : await admitted.result;
    });
    const statuses = vi.fn(async () => [codexUpdate]);
    const observer = new UpdateNotificationObserver({ file, channel: 'apprise', autoUpdate: false, statuses, updatePreview: async () => undefined, deliver });
    const poll = observer.tick();
    await started;
    const initial = observer.snapshot()!;

    await observer.observeInstalled({ kind: 'codex', updateAvailable: false, error: 'No version evidence' });
    await observer.observeInstalled({ kind: 'codex', currentVersion: '1.0.5', latestVersion: '1.0.5', updateAvailable: false });
    expect(observer.snapshot()).toEqual(initial);
    await observer.observeInstalled({ ...codexUpdate, currentVersion: '1.1.0', updateAvailable: false });
    const resolved = { ...initial, slots: [{ slot: 'agent:codex', revision: 2 }] };
    expect(observer.snapshot()).toEqual(resolved);
    complete({ outcome: 'ambiguous', attempted: true });
    await poll;
    expect(observer.snapshot()).toEqual(resolved);
    expect(statuses).toHaveBeenCalledOnce();
    expect(deliver).toHaveBeenCalledOnce();
    await observer.close();
  });

  // prevent a comparison sampled before an installer finished from reviving the notification
  it('ignores an in-flight pre-install comparison after publishing the tombstone', async () => {
    const file = await stateFile();
    let announce!: () => void;
    let unblock!: (values: AgentUpdateStatus[]) => void;
    const started = new Promise<void>(resolve => { announce = resolve; });
    const sampled = new Promise<AgentUpdateStatus[]>(resolve => { unblock = resolve; });
    const statuses = vi.fn(async () => [codexUpdate]);
    const deliver = vi.fn(accepted);
    const observer = new UpdateNotificationObserver({ file, channel: 'apprise', autoUpdate: false, statuses, updatePreview: async () => undefined, deliver });
    await observer.tick();
    // return an older, still incomplete comparison after the installer settles
    statuses.mockImplementationOnce(() => { announce(); return sampled; });
    const poll = observer.tick();
    await started;
    await observer.observeInstalled({ ...codexUpdate, currentVersion: '1.1.0', updateAvailable: false });
    unblock([{ ...codexUpdate, currentVersion: '1.0.5' }]);
    await poll;
    expect(observer.snapshot()?.slots).toEqual([{ slot: 'agent:codex', revision: 2 }]);
    expect(deliver).toHaveBeenCalledOnce();
    await observer.close();
  });

  // retain jobs whose first request was never admitted during shutdown
  it('recovers an unsent slot independently of an ambiguous slot across close', async () => {
    const file = await stateFile();
    const statuses = async () => [codexUpdate];
    const updatePreview = async () => preview();
    const options = { file, channel: 'apprise' as const, autoUpdate: false, statuses, updatePreview };
    let claimed: unknown[] = [];
    // close synchronously inside the first provider handoff
    const deliver = vi.fn((_message: SystemUpdateNotification): Promise<UpdateNotificationOutcome> => {
      claimed = (JSON.parse(readFileSync(file, 'utf8')).slots as Array<{ slot: string; target: { delivery: string } }>).filter(entry => entry.target.delivery === 'claimed').map(entry => entry.slot);
      void observer.close();
      return Promise.resolve({ outcome: 'ambiguous', attempted: true });
    });
    const observer = new UpdateNotificationObserver({ ...options, deliver });
    await observer.tick();
    await observer.close();
    expect(deliver).toHaveBeenCalledOnce();
    expect(deliver.mock.calls[0]?.[0].updateSlot).toBe('rac');
    expect(claimed).toEqual(['rac']);

    const recovered = vi.fn(accepted);
    const restored = new UpdateNotificationObserver({ ...options, deliver: recovered });
    await restored.tick();
    expect(recovered.mock.calls.map(([message]) => message)).toEqual([expect.objectContaining({ updateSlot: 'agent:codex', updateRevision: 1 })]);
    await restored.close();
  });

  // prevent a slow background sample from racing itself or sending during shutdown
  it('coalesces overlapping polls and disowns a late probe on close', async () => {
    const file = await stateFile();
    let signalStarted!: () => void;
    let release!: (statuses: AgentUpdateStatus[]) => void;
    const started = new Promise<void>(resolve => { signalStarted = resolve; });
    const delayed = new Promise<AgentUpdateStatus[]>(resolve => { release = resolve; });
    const statuses = vi.fn(() => { signalStarted(); return delayed; });
    const deliver = vi.fn(accepted);
    const observer = new UpdateNotificationObserver({ file, channel: 'browser', autoUpdate: false, statuses, updatePreview: async () => preview(), deliver });

    const active = observer.tick();
    await started;
    expect(observer.tick()).toBe(active);
    const closing = observer.close();
    release([codexUpdate]);
    await active;
    await closing;
    await observer.tick();
    expect(statuses).toHaveBeenCalledOnce();
    expect(deliver).not.toHaveBeenCalled();
  });

  // a provider cannot receive a comparison whose claim was not published
  it('stops before dispatch when the durable claim fails', async () => {
    const file = await stateFile();
    const statuses = vi.fn<() => Promise<AgentUpdateStatus[]>>().mockResolvedValue([]);
    const deliver = vi.fn(accepted);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const observer = new UpdateNotificationObserver({ file, channel: 'apprise', autoUpdate: false, statuses, updatePreview: async () => undefined, deliver });

    try {
      await observer.tick();
      const before = await readFile(file, 'utf8');
      // make atomic replacement fail after the observer has loaded the prior state
      await rename(file, `${file}.prior`);
      await mkdir(file);
      statuses.mockResolvedValue([codexUpdate]);
      await observer.tick();
      expect(deliver).not.toHaveBeenCalled();
      expect(observer.snapshot()).toBeUndefined();
      expect(await readFile(`${file}.prior`, 'utf8')).toBe(before);
      expect(warn).toHaveBeenCalledWith('[notifications] Update comparison state is unavailable.');
    } finally {
      warn.mockRestore();
      await observer.close();
    }
  });

  // fail closed without assuming a rejected journal contains no prior attempt
  it('isolates an invalid journal and leaves it untouched', async () => {
    const file = await stateFile();
    await writeFile(file, '{ invalid', { mode: 0o600 });
    const statuses = vi.fn(async () => [codexUpdate]);
    const deliver = vi.fn(accepted);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const observer = new UpdateNotificationObserver({ file, channel: 'apprise', autoUpdate: false, statuses, updatePreview: async () => preview(), deliver });

    try {
      await observer.tick();
      await observer.tick();
      expect(warn).toHaveBeenCalledWith('[notifications] Update comparison state is unavailable.');
      expect(warn).toHaveBeenCalledOnce();
      expect(statuses).not.toHaveBeenCalled();
      expect(deliver).not.toHaveBeenCalled();
      expect(observer.snapshot()).toBeUndefined();
      expect(await readFile(file, 'utf8')).toBe('{ invalid');
    } finally {
      warn.mockRestore();
      await observer.close();
    }
  });
});
