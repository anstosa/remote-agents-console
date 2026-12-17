import { expect, it, vi } from 'vitest';
import { openCodexConductorActorSchedule } from '../src/transports/codex-conductor-actor-schedule.js';

// a held local slot serializes fifo work without lending a late release another caller's lease
it('drains in fifo order and does not let an old lease release the next slot', async () => {
  const schedule = openCodexConductorActorSchedule({ current: () => true });
  const first = (await schedule.acquire())!;
  const next = schedule.acquire();
  const ran = vi.fn(() => 'done');
  const last = schedule.run(ran);
  expect(ran).not.toHaveBeenCalled();
  first.release();
  const second = (await next)!;
  first.release();
  expect(second.current()).toBe(true);
  expect(ran).not.toHaveBeenCalled();
  second.release();
  expect(await last).toBe('done');
  expect(first.current()).toBe(false);
});

// closure cancels only waiting calls and never treats unfinished active work as complete
it('bounds 64 pending calls and revokes both active and waiting scheduling positions', async () => {
  const schedule = openCodexConductorActorSchedule({ current: () => true });
  const first = (await schedule.acquire())!;
  const ran = vi.fn(() => 'wrong');
  // these are local queued readers, not rows in a native attempt journal
  const waiting = Array.from({ length: 64 }, () => schedule.run(ran));
  expect(await schedule.acquire()).toBeUndefined();
  schedule.close();
  expect(first.current()).toBe(false);
  expect(await Promise.all(waiting)).toEqual(Array(64).fill(undefined));
  expect(ran).not.toHaveBeenCalled();
  first.release();
  expect(await schedule.acquire()).toBeUndefined();
});
