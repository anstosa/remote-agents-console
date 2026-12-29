import { expect, it, vi } from 'vitest';
import { adapterFor } from '../src/adapters/registry.js';
import { DiscoveryService } from '../src/discovery/service.js';
import { paneLister, processInspector, socketFinder, testSocket } from './helpers/discovery-stubs.js';
import { testProject } from './helpers/config.js';

// launch matching needs fresh identities and placement without response or git enrichment
it('reads current launch readiness without waiting for unrelated agent answers', async () => {
  const project = testProject({ path: '/repo' });
  const tmux = paneLister([]);
  const service = new DiscoveryService(socketFinder(), tmux as never, processInspector(), undefined, {}, [project], undefined,
    async () => [{ path: '/repo', head: 'abcdef', branch: 'main', detached: false, bare: false, locked: false, prunable: false }]);
  const answer = vi.fn(() => new Promise<string | undefined>(() => {}));
  let revision = 1;
  service.useStructuredAgents({
    // readiness reads cannot reuse a stale dashboard's native model state
    agents: async () => [{ id: 'native-1', kind: 'codex', title: 'Ready', home: '/repo', placeId: 'proj:/repo', transport: 'structured', panel: 'transcript', attention: 'finished', structured: { lifecycle: 'live', revision } }],
    onChange: () => {},
    turns: { latestAnswer: answer },
    hasMessageResponse: () => false
  });
  const first = await service.launchAgents();
  expect(first.agents).toMatchObject([{ id: 'native-1', placeId: 'proj:/repo', worktreeId: 'proj:/repo', structured: { revision: 1 } }]);
  revision = 2;
  expect((await service.launchAgents()).agents).toMatchObject([{ structured: { revision: 2 } }]);
  expect(answer).not.toHaveBeenCalled();
});

// a lightweight readiness read must not assign unrelated manual terminals to a cached worktree
it('leaves unmarked sessions for full dashboard discovery to claim', async () => {
  const tmux = paneLister([{ paneId: '%1', sessionId: '$1', pid: 123, path: '/repo/new-checkout', title: 'Ready' }]);
  const mark = vi.spyOn(tmux, 'markSessionPlace');
  const service = new DiscoveryService(socketFinder(), tmux as never, processInspector({ kind: 'claude' }), undefined, {}, [testProject()], undefined,
    async () => [{ path: '/repo', head: 'abcdef', branch: 'main', detached: false, bare: false, locked: false, prunable: false }]);
  const observed = await service.launchAgents();
  expect(observed.agents).toHaveLength(1);
  expect(observed.agents[0]?.placeId).toBeUndefined();
  expect(mark).not.toHaveBeenCalled();
});

// a launch request cannot use an inventory that began before it was received
it('takes a new socket census after an earlier scan and reports partial observations', async () => {
  const olderScan = Promise.withResolvers<void>();
  const releaseOlderScan = Promise.withResolvers<void>();
  const unavailable = { ...testSocket, fingerprint: 'other', path: '/tmp/other-tmux' };
  const finder = { find: vi.fn(async () => [testSocket, unavailable]) };
  let old = true;
  const tmux = {
    // hold the old scan on its last socket and fail the later scan there
    listPaneInventory: async (socket: typeof testSocket) => {
      if (socket === unavailable && old) {
        old = false;
        olderScan.resolve();
        await releaseOlderScan.promise;
        return { status: 'available', panes: [] };
      }
      return socket === unavailable ? { status: 'unavailable' } : { status: 'available', panes: [] };
    }
  };
  const service = new DiscoveryService(finder, tmux as never, processInspector());
  const previous = service.refresh();
  try {
    await olderScan.promise;
    const incoming = service.launchAgents();
    releaseOlderScan.resolve();
    await expect(incoming).resolves.toMatchObject({ agents: [], tmuxOutage: { unavailableSockets: 1 } });
    expect(finder.find).toHaveBeenCalledTimes(2);
  } finally {
    releaseOlderScan.resolve();
    await previous;
  }
});

// a locked switch needs the source's question without reading other panes
it('reads only the selected terminal question for a lifecycle mutation', async () => {
  const root = '/repo';
  const tmux = paneLister(['1', '2'].map(pid => ({ paneId: `%${pid}`, sessionId: `$${pid}`, pid: Number(pid) + 10, path: root, title: 'Ready', placeMark: `proj:${root}` })));
  const service = new DiscoveryService(socketFinder(), tmux as never, processInspector({ kind: 'omx' }), undefined, {}, [testProject({ path: root })], undefined,
    async () => [{ path: root, head: 'abcdef', branch: 'main', detached: false, bare: false, locked: false, prunable: false }]);
  const question = vi.spyOn(adapterFor('omx')!.questions!, 'pending').mockResolvedValue({ id: 'source-question', text: 'Continue?', choices: [], source: 'structured' });
  try {
    const observation = await service.launchAgents('socket:%2');
    expect(observation.agents).toMatchObject([{ id: 'socket:%1', attention: 'finished' }, { id: 'socket:%2', attention: 'question' }]);
    expect(question).toHaveBeenCalledExactlyOnceWith(root, '%2');
  } finally {
    question.mockRestore();
  }
});
