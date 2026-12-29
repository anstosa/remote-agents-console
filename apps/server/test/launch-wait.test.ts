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

// a slow dashboard must not hide a ready launch or skip its model admission
it('uses fresh launch observations while dashboard publication is blocked', async () => {
  const pending = stated({ id: 'native-1', title: 'Ready', home: '/repo', structured: { lifecycle: 'starting', preparing: true, revision: 1 } });
  const admitted = { ...pending, structured: { lifecycle: 'live' as const, revision: 2 } };
  let reads = 0;
  const discovery = {
    dashboard: vi.fn(() => new Promise<{ agents: typeof admitted[] }>(() => {})),
    launchAgents: vi.fn(async () => ({ agents: [++reads === 1 ? pending : admitted] }))
  };
  const delay = vi.fn(async () => {});
  expect(await createAgentWaiter(discovery, delay)(new Set(), () => true)).toEqual(admitted);
  expect(discovery.dashboard).not.toHaveBeenCalled();
  expect(discovery.launchAgents).toHaveBeenCalledTimes(2);
  expect(delay).toHaveBeenCalledOnce();
});

// a matching Place alone does not identify a launch in an ambiguous census
it('skips partial and ambiguous inventories before returning a launch', async () => {
  const sibling = stated({ id: 'sibling', title: 'Ready' });
  const launched = stated({ id: 'launched', title: 'Ready' });
  const dashboard = vi.fn()
    .mockResolvedValueOnce({ agents: [sibling], tmuxOutage: { unavailableSockets: 1 } })
    .mockResolvedValueOnce({ agents: [sibling, launched] })
    .mockResolvedValue({ agents: [launched] });
  const delay = vi.fn(async () => {});
  expect(await createAgentWaiter({ dashboard }, delay)(new Set(), () => true)).toEqual(launched);
  expect(delay).toHaveBeenCalledTimes(2);
});
