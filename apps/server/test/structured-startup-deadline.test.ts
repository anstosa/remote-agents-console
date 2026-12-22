import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { adhocScratchPlace } from '../src/places/places.js';
import { StructuredAgents, type StructuredLaunch, type StructuredProcess } from '../src/transports/structured-agents.js';
import type { StructuredConnection, StructuredEvent } from '../src/transports/structured.js';
import { tempDir } from './helpers/codex-fixtures.js';

const reportTimeoutMs = 17;
const threadId = '019b0053-f4c5-7e19-8000-000000000003';
const rootId = 'root-019b0053-f4c5-4e19-8000-000000000001';
const reservationId = 'reservation-019b0053-f4c5-4e19-8000-000000000002';
const wrapper = { pid: 101, startTime: '10', bootId: '00000000-0000-0000-0000-000000000000', uid: 1000 };

type Attempt = { launch: StructuredLaunch; process: StructuredProcess; emit: (event: StructuredEvent) => void };

// restore the clock even when an assertion fails
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

// provide a synthetic selectable holder with a manually controlled report
async function fixture(start: (attempt: Attempt) => StructuredProcess | undefined | Promise<StructuredProcess | undefined>, kind: 'pi' | 'omx' = 'pi') {
  const root = await realpath(await tempDir('rac-startup-deadline-'));
  const place = adhocScratchPlace(root);
  const attempts: Attempt[] = [];
  const deadlines: number[] = [];
  const waiting = Promise.withResolvers<void>();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const fakeTimeout = setTimeout;
  // observe arming without advancing time while durable fixture io runs
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((...args: Parameters<typeof setTimeout>) => {
    const timer = fakeTimeout(...args);
    // observe only the exact short configured startup deadline
    if (args[1] === reportTimeoutMs) { deadlines.push(Date.now()); waiting.resolve(); }
    return timer;
  });
  // collect physical retirements without opening an actual process
  const stop = vi.fn(async () => {});
  const agents = new StructuredAgents({
    // emulate provider preparation before it returns the holder
    start: async (launch, emit) => {
      const connection: StructuredConnection = {
        // keep the fixture's delivery path inert
        deliver: async () => 'refused', newConversation: async () => false,
        renameConversation: async () => false, compact: async () => 'unavailable', models: async () => [],
        setModel: async () => false, steer: async () => false, cancel: async () => undefined, answer: async () => false, close: vi.fn()
      };
      const stock = kind === 'omx' ? { schema: 'rac-stock-omx-holder/v1' as const, rootId, reservationId, rootPath: join(root, 'stock-omx-roots', rootId), generation: 1 } : undefined;
      const attempt = { launch, emit, process: { connection, holder: {
        agentId: launch.id, socket: join(root, 'holder.sock'), pane: '%1',
        ...(stock === undefined ? {} : { host: true, pid: wrapper.pid, startTime: wrapper.startTime, stockOmx: stock })
      } } };
      attempts.push(attempt);
      return await start(attempt);
    },
    // OMX still needs an independently committed exact owner after its report
    stockOmxReady: async holder => ({ ...holder.stockOmx!, generation: 2, owner: {
      schema: 'rac-stock-omx-owner-evidence/v1', ownerId: 'omx-owner', threadId, turnId: 'activation', wrapper,
      child: { ...wrapper, pid: 102 }, lineageToken: 'lineage-token', history: { startIndex: 0, reconciledIndex: 1 }
    } }),
    // reattachment is outside the synthetic startup path
    attach: async () => undefined,
    // fixed terminal context makes an actual post-spawn failure inspectable
    stderr: async () => 'fixture diagnostics',
    stop
  }, { file: join(root, 'agents.json'), reportTimeoutMs });
  // a restart uses the same isolated place
  agents.usePlaces(async id => id === place.id ? place : undefined);
  return { agents, attempts, place, deadlines, waiting: waiting.promise, stop };
}

// bind the report to the native startup nonce by default
function report(attempt: Attempt, nonce = attempt.launch.nonce): void {
  attempt.emit({ type: 'report', report: { loaded: true, sandbox: { engaged: false }, version: '0.174.0', nonce } });
}

// delayed metadata admission must not exhaust an unspawned stock holder's deadline
it('accepts a stock report after prelaunch work exceeds the entire report budget', async () => {
  const entered = Promise.withResolvers<Attempt>();
  const spawn = Promise.withResolvers<void>();
  const adopted = Promise.withResolvers<void>();
  const f = await fixture(async attempt => {
    entered.resolve(attempt);
    await spawn.promise;
    return attempt.process;
  }, 'omx');
  f.agents.onChange(adopted.resolve);
  const launching = f.agents.launch(f.place, 'omx');
  const attempt = await entered.promise;
  await vi.advanceTimersByTimeAsync(reportTimeoutMs * 2);
  spawn.resolve();
  await adopted.promise;
  await f.waiting;
  await vi.advanceTimersByTimeAsync(reportTimeoutMs - 1);
  attempt.emit({ type: 'conversation', id: threadId });
  report(attempt);
  await expect(launching).resolves.toBe(attempt.launch.id);
  expect((await f.agents.agent(attempt.launch.id))?.structured?.lifecycle).toBe('live');
  expect(f.stop).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  await f.agents.saved();
});

// a synchronous provider report must not be lost or leave a deadline behind
it('accepts an early report without arming a timer', async () => {
  const f = await fixture(attempt => { report(attempt); return attempt.process; });
  const id = await f.agents.launch(f.place, 'pi');
  expect((await f.agents.agent(id!))?.structured?.lifecycle).toBe('live');
  expect(f.deadlines).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
  await f.agents.saved();
});

// no-report protection must still stop a real holder after its own full budget
it('times out an adopted holder only after its report deadline', async () => {
  const f = await fixture(attempt => attempt.process);
  const launching = f.agents.launch(f.place, 'pi');
  await f.waiting;
  await vi.advanceTimersByTimeAsync(reportTimeoutMs - 1);
  expect(f.stop).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  const id = await launching;
  expect((await f.agents.agent(id!))?.structured).toMatchObject({ lifecycle: 'failed', reason: 'Its process did not report in after starting.' });
  expect(f.stop).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  await f.agents.saved();
});

// a failing provider must not leave a timeout when it never returned a holder
it.each(['no holder', 'provider error'])('leaves no timer after early startup failure: %s', async mode => {
  const f = await fixture(() => {
    // model both failure signals accepted from the provider
    if (mode === 'provider error') throw new Error('synthetic failure');
    return undefined;
  });
  await expect(f.agents.launch(f.place, 'pi')).resolves.toBeUndefined();
  expect(f.deadlines).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
  expect(f.stop).not.toHaveBeenCalled();
  await f.agents.saved();
});

// closing a pending startup wakes its waiter instead of stopping the holder twice
it.each(['pi', 'omx'] as const)('cancels the report deadline after closing an adopted %s holder', async kind => {
  const f = await fixture(attempt => attempt.process, kind);
  const launching = f.agents.launch(f.place, kind);
  await f.waiting;
  const { launch } = f.attempts[0]!;
  expect(await f.agents.close(launch.id)).toBe(true);
  await expect(launching).resolves.toBeUndefined();
  expect(await f.agents.has(launch.id)).toBe(false);
  expect(f.stop).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  await f.agents.saved();
});

// the old emitter cannot satisfy or leave a timer attached to a successor
it('cleans a stopped startup and accepts only the replacement generation report', async () => {
  const replacement = Promise.withResolvers<Attempt>();
  const f = await fixture(attempt => {
    // withhold both reports until the test selects their order
    if (f.attempts.length === 2) replacement.resolve(attempt);
    return attempt.process;
  });
  const launching = f.agents.launch(f.place, 'pi');
  await f.waiting;
  const former = f.attempts[0]!;
  const id = former.launch.id;
  expect(await f.agents.stop(id, 'Test stopped the holder')).toBe(true);
  await launching;
  expect(vi.getTimerCount()).toBe(0);
  const restarting = f.agents.restart(id);
  const next = await replacement.promise;
  report(former, next.launch.nonce);
  expect((await f.agents.agent(id))?.structured?.lifecycle).toBe('starting');
  report(next);
  await expect(restarting).resolves.toBe(true);
  expect((await f.agents.agent(id))?.structured?.lifecycle).toBe('live');
  expect(f.stop).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  await f.agents.saved();
});
