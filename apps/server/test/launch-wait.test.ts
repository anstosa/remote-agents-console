import { expect, it, vi } from 'vitest';
import { createAgentWaiter } from '../src/launch/wait.js';
import { stated } from './helpers/agent.js';

// a visible terminal is not ready for managed first delivery until its exact receipt binds
it('waits for a deliberately launched terminal to acquire managed input policy', async () => {
  const pending = stated({ id: 'socket:%1:launch-generation', title: 'Ready', home: '/repo', transport: 'tmux' as const, manualInputOnly: true as const });
  const admitted = { ...pending, manualInputOnly: undefined };
  let reads = 0;
  // publish screen readiness before the asynchronous private input proof completes
  const discovery = { dashboard: vi.fn(async () => ({ agents: [++reads === 1 ? pending : admitted] })) };
  const delay = vi.fn(async () => {});
  const waiter = createAgentWaiter(discovery, delay);
  expect(await waiter(new Set(), () => true)).toEqual(admitted);
  expect(delay).toHaveBeenCalledOnce();
  expect(discovery.dashboard).toHaveBeenCalledTimes(2);
});
