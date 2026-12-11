// the integration probe starts the real app without the production boot lifecycle
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { writeFile, realpath } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import argon2 from 'argon2';
import type { SettingsService } from '../../src/settings/service.js';
import type { ServerAdminService } from '../../src/server-admin/service.js';

const root = process.env.RAC_STOCK_FIXTURE_ROOT!;
const nonce = process.env.RAC_STOCK_FIXTURE_NONCE!;
assert.match(root, /^\/tmp\/s-[a-f0-9]{12}$/u);
assert.match(nonce, /^[a-f0-9]{32}$/u);
assert.equal(await realpath(root), root);
assert.equal(process.cwd(), root);
assert.equal(process.env.RAC_SERVER_CHECKOUT, join(root, 'rac'));
assert.equal(process.env.RAC_TMUX_BIN, '/bin/false');
assert.equal(process.env.RAC_HOST_TMUX_DIR, undefined);

const { buildApp } = await import('../../src/app.js');
const { AuthService } = await import('../../src/auth/service.js');
const { ControlService } = await import('../../src/auth/control.js');
const { DiscoveryService } = await import('../../src/discovery/service.js');
const { LaunchService } = await import('../../src/launch/service.js');
const { StructuredAgents } = await import('../../src/transports/structured-agents.js');
const { WorktreeLaunchStore } = await import('../../src/worktrees/store.js');
const { TmuxAdapter } = await import('../../src/tmux/adapter.js');
const { testConfig } = await import('./config.js');
const { socketFinder, processInspector } = await import('./discovery-stubs.js');

// reserve a port within the isolated network namespace
const port = await new Promise<number>((resolve, reject) => {
  const reservation = createServer();
  reservation.once('error', reject);
  reservation.listen(0, '127.0.0.1', () => {
    const address = reservation.address();
    assert(address !== null && typeof address !== 'string');
    reservation.close(error => { error === undefined ? resolve(address.port) : reject(error); });
  });
});
const baseUrl = `http://127.0.0.1:${port}`;
const config = testConfig({ listen: { host: '127.0.0.1', port }, publicOrigin: new URL(baseUrl), launchHome: join(root, 'home'), scratchDirectory: join(root, 'work') });
const worktreeStore = new WorktreeLaunchStore({ file: join(root, 'rac/.data/worktrees.json') });
const finder = socketFinder([]);
const tmux = new TmuxAdapter();
const discovery = new DiscoveryService(finder, tmux, processInspector({ codex: false }), {
  repositoryAt: async () => undefined, branch: async () => ({}), invalidateRepositories: () => {}
}, {}, [], worktreeStore, async () => [], config.scratchDirectory, config.launchHome);
const launch = new LaunchService(config, finder, tmux, undefined, worktreeStore, () => [], () => new Set(), async () => undefined, join(root, 'holders'));
const structuredAgents = new StructuredAgents({
  // there is no provider or existing holder in the preflight app
  start: async () => { throw new Error('probe_provider_not_selected'); },
  attach: async () => { throw new Error('probe_provider_not_selected'); },
  stderr: async () => undefined,
  stop: async () => { throw new Error('probe_provider_not_selected'); }
}, { file: join(root, 'rac/.data/structured-agents.json') });
const password = randomBytes(32).toString('base64url');
const auth = new AuthService(await argon2.hash(password, { type: argon2.argon2id }), randomBytes(32).toString('base64url'));
const app = await buildApp(config, {
  auth, control: new ControlService(), discovery, launch, worktreeStore, structuredAgents, tmux,
  // no settings monitor or repository command can run in this probe
  settings: {} as SettingsService,
  serverAdmin: { revision: async () => undefined } as ServerAdminService,
});
const instanceId = randomUUID();

// ensure the private app is ready before producing any fixture receipt
try {
  await app.listen({ host: '127.0.0.1', port });
  const bound = app.server.address();
  assert(bound !== null && typeof bound !== 'string' && bound.address === '127.0.0.1' && bound.port === port);
  const health = await fetch(`${baseUrl}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  await writeFile(join(root, 'evidence/ready.json'), JSON.stringify({ schema: 'rac-disposable-ready/v1', nonce, instanceId, bindHost: '127.0.0.1', port, ready: true }), { mode: 0o600, flag: 'wx' });

  // authenticate a real browser only to the disposable app
  const { verifyDisposableBrowser } = await import('../../../web/e2e/stock-omx-disposable-browser.mjs');
  const result = await verifyDisposableBrowser({ baseUrl, password, profilePath: join(root, 'browser') });
  assert.deepEqual(result, { authenticated: true, visibleAgentCount: 0 });
  assert.deepEqual(await structuredAgents.agents(), []);
  await writeFile(join(root, 'evidence/auth.json'), JSON.stringify({ schema: 'rac-disposable-auth/v1', nonce, instanceId, ...result, productionDiscoveryDisabled: true }), { mode: 0o600, flag: 'wx' });

  // hold the exact listener until the supervising fixture closes it
  await new Promise<void>(resolve => {
    process.once('SIGTERM', () => resolve());
    process.once('SIGINT', () => resolve());
  });
} finally {
  await app.close();
  // record exact graceful shutdown before the namespace is discarded
  await writeFile(join(root, 'evidence/closed.json'), JSON.stringify({ nonce, instanceId, closed: true }), { mode: 0o600, flag: 'wx' });
}
