import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DiscoveryService, ProcSocketFinder } from '../src/discovery/service.js';
import { paneLister, processInspector, socketFinder } from './helpers/discovery-stubs.js';

// create a temporary unix listener without starting or contacting any tmux server
async function listen(path: string): Promise<Server> {
  const socket = createServer(connection => { /* probes send no commands */ connection.destroy(); });
  await new Promise<void>((resolve, reject) => { socket.once('error', reject); socket.listen(path, resolve); });
  return socket;
}

// stop a listener owned by this fixture only
const stop = (socket: Server) => new Promise<void>((resolve, reject) => {
  socket.close(error => { if (error !== undefined) reject(error); else resolve(); });
});

// restore the real socket configuration after each isolated scan
afterEach(() => { vi.unstubAllEnvs(); });

describe('notification physical retirement evidence', () => {
  // recognition may fail while the same physical pane is positively still present
  it('binds successful socket and pane listings to the exact returned dashboard', async () => {
    const panes = [{ paneId: '%1', sessionId: '$0', pid: 123, path: '/tmp', title: 'Ready' }];
    const service = new DiscoveryService(socketFinder(), paneLister(panes) as never, processInspector({ codex: false }));
    const first = await service.dashboard(true, true, undefined, true);
    expect(first.agents).toEqual([]);
    expect(service.notificationPhysicalPaneCensus(first)).toEqual({ panes: new Set(['["socket","%1"]']), sockets: new Set(['socket']), endedSockets: new Set(), observation: 1 });
    panes.splice(0);
    const next = await service.dashboard(true, true, undefined, true);
    expect(service.notificationPhysicalPaneCensus(next)).toEqual({ panes: new Set(), sockets: new Set(['socket']), endedSockets: new Set(), observation: 2 });
    expect(service.notificationPhysicalPaneCensus(first)).toBeUndefined();
  });

  // an omitted socket has no positive absence evidence for its historical panes
  it('does not turn a missing socket lookup into a successful listing', async () => {
    const service = new DiscoveryService(socketFinder([]), paneLister([]) as never, processInspector({ codex: false }));
    const dashboard = await service.dashboard(true, true, undefined, true);
    expect(service.notificationPhysicalPaneCensus(dashboard)).toEqual({ panes: new Set(), sockets: new Set(), endedSockets: new Set(), observation: 1 });
  });

  // a refused probe must still address the exact inode from the historical fingerprint
  it.each(['fixture-socket', 'default'])('distinguishes replacement or omission from an exact refused %s inode', async name => {
    const root = await mkdtemp(join(tmpdir(), 'rac-socket-evidence-'));
    const address = join(root, name);
    const siblingAddress = join(root, 'live-sibling');
    const saved = join(root, 'saved-inode');
    vi.stubEnv('RAC_HOST_TMUX_DIR', root);
    vi.stubEnv('RAC_HOST_UNIX_SOCKETS', join(root, 'empty-unix-table'));
    await writeFile(join(root, 'empty-unix-table'), 'Num RefCount Protocol Flags Type St Inode Path\n');
    const finder = new ProcSocketFinder();
    let current: Server | undefined;
    let sibling: Server | undefined;
    try {
      current = await listen(address);
      sibling = await listen(siblingAddress);
      const original = (await finder.find()).find(socket => socket.path === address)!.fingerprint;
      // keep the original socket inode after closing its listener
      await rename(address, saved);
      await stop(current);
      current = await listen(address);
      const replacement = await finder.find();
      expect(replacement.map(socket => socket.fingerprint)).not.toContain(original);
      expect(finder.notificationEndedSockets(replacement)?.has(original)).toBe(false);
      await stop(current);
      current = undefined;
      const omitted = await finder.find();
      expect(omitted.map(socket => socket.path)).toEqual([siblingAddress]);
      expect(finder.notificationEndedSockets(omitted)?.has(original)).toBe(false);
      await rename(saved, address);
      const refused = await finder.find();
      // keep default available to tmux recovery without counting the live sibling as ended
      expect(refused.map(socket => socket.path).sort()).toEqual((name === 'default' ? [address, siblingAddress] : [siblingAddress]).sort());
      expect(finder.notificationEndedSockets(refused)).toEqual(new Set([original]));
      expect(finder.notificationEndedSockets([...refused])).toBeUndefined();
    } finally {
      // tear down only this fixture and its private filesystem entries
      if (current?.listening === true) await stop(current);
      if (sibling?.listening === true) await stop(sibling);
      await rm(root, { recursive: true, force: true });
    }
  });
});
