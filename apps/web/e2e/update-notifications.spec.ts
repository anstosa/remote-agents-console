import { expect, test, type Page } from '@playwright/test';
import type { SettingsStatus } from '../src/settings/contracts.js';
import { deliverPush, origin, readNotifications, registerPushWorker } from './push-worker-fixture.js';

const epoch = '10000000-0000-4000-8000-000000000001';
const replacedEpoch = '10000000-0000-4000-8000-000000000002';
const targetA = '20000000-0000-4000-8000-000000000001';
const targetB = '20000000-0000-4000-8000-000000000002';

type SnapshotSlot = { slot: string; revision: number; targetId?: string };

// use chromium's native registration to observe rac authored updates
test.use({ channel: 'chromium' });

// publish the same bounded envelope as the server's update observer
function update(slot: 'rac' | 'agent:codex', revision: number, targetId: string, updateEpoch = epoch) {
  return {
    schemaVersion: 1,
    kind: 'update',
    updateSlot: slot,
    updateEpoch,
    updateRevision: revision,
    updateTarget: targetId,
    title: slot === 'rac' ? 'Remote Agent Console update available' : 'Codex update available',
    body: slot === 'rac' ? '2 commits upstream' : '0.152.1 -> 0.153.2',
    tag: `rac-update-v1-${slot.replace(':', '-')}`,
    url: slot === 'rac' ? '/#server-update' : '/#launch'
  };
}

// serve the minimum authenticated console shell
async function serveConsole(page: Page, updates: unknown[], serverUpdate: { available: boolean; commitCount: number; targetSha?: string }, policy: { autoUpdate?: boolean } = {}, snapshot: { slots: SnapshotSlot[] } = { slots: [] }, advertiseNotifications = true) {
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    // restore one controlling session
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device', ...(advertiseNotifications ? { notificationChannel: 'browser' } : {}) } });
    // render settings on an empty console
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, adapters: { codex: { program: '/usr/local/bin/codex', launchable: true, stateSource: 'both', turnCapture: true, inlineQuestions: true, commands: true, sandbox: false } }, agents: [], projects: [], scratchLaunch: { kind: 'codex', origin: 'default' } } });
    // expose configured agent versions
    if (url.pathname === '/api/agents/updates') return route.fulfill({ json: { agents: updates, ...policy } });
    // expose the upstream commit count
    if (url.pathname === '/api/server/update-available') return route.fulfill({ json: serverUpdate });
    // expose exactly the current server snapshot for closure
    if (url.pathname === '/api/notifications/updates') return route.fulfill({ json: { schemaVersion: 1, epoch, slots: snapshot.slots } });
    // disable subscription writes
    if (url.pathname === '/api/push/public-key') return route.fulfill({ json: {} });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
}

// trigger one forced agent read through the user-visible toolbar flyout
async function refreshAgentUpdates(page: Page, expectedVersion: string) {
  const toolbar = page.getByRole('region', { name: 'Workspace toolbar' });
  const trigger = toolbar.getByRole('button', { name: /^(?:Choose|Launch) agent/u });
  // close an existing menu so the next click is an opening action
  if (await trigger.getAttribute('aria-expanded') === 'true') await page.keyboard.press('Escape');
  const response = page.waitForResponse(candidate => {
    const url = new URL(candidate.url());
    return url.pathname === '/api/agents/updates' && url.searchParams.get('refresh') === 'true';
  });
  await trigger.click();
  await (await response).finished();
  // wait beyond transport completion until the comparison is reconciled
  const menu = page.getByRole('menu', { name: 'Choose agent', exact: true });
  await expect(menu.getByRole('group', { name: 'Codex agent' }).locator('.launch-agent-version')).toHaveText(expectedVersion);
}

// let notification continuations cross their rendered browser boundary
const settleFrames = (page: Page) => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

// confirm that recovery itself cleared attention before opening the manual action
async function expectQuietLauncher(page: Page) {
  const toolbar = page.getByRole('region', { name: 'Workspace toolbar' });
  const chooser = toolbar.getByRole('button', { name: /^(?:Choose|Launch) agent/u });
  await expect(chooser).not.toHaveAccessibleName(/update available/u);
  await expect(toolbar.locator('.launch-split')).not.toHaveClass(/updates-available/u);
  await chooser.click();
  await expect(page.getByRole('menuitem', { name: 'Update Codex to 0.153.2', exact: true })).toBeEnabled();
}

// a client connected to an older server must not poll an unadvertised endpoint
test('skips notification snapshot reads when the server has no notification channel metadata', async ({ page }) => {
  let snapshots = 0;
  let versions = 0;
  // observe real requests while the regular version controls remain usable
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    // distinguish ordinary version checks from the new snapshot protocol
    if (path === '/api/notifications/updates') snapshots += 1;
    if (path === '/api/agents/updates') versions += 1;
  });
  await serveConsole(page, [{ kind: 'codex', currentVersion: '0.152.1', latestVersion: '0.153.2', updateAvailable: true }], { available: false, commitCount: 0 }, {}, { slots: [] }, false);
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Global settings' })).toBeVisible();
  await refreshAgentUpdates(page, 'v0.152.1 → v0.153.2');
  await expect.poll(() => versions).toBeGreaterThanOrEqual(2);
  expect(snapshots).toBe(0);
});

// ui comparison polling cannot create notifications or play alert sounds
test('shows update controls without an alert until a server push arrives', async ({ context, page }) => {
  await context.grantPermissions(['notifications'], { origin });
  const session = await context.newCDPSession(page);
  const registrationId = await registerPushWorker(page, session);
  await serveConsole(page, [{ kind: 'codex', currentVersion: '0.152.1', latestVersion: '0.153.2', updateAvailable: true }], { available: true, commitCount: 2, targetSha: '1'.repeat(40) });
  await page.goto('/');
  await refreshAgentUpdates(page, 'v0.152.1 → v0.153.2');
  await expect(page.getByRole('button', { name: /^Switch server.*update available/u })).toBeVisible();
  expect(await readNotifications(page)).toEqual([]);

  const codexUpdate = update('agent:codex', 1, targetA);
  await deliverPush(session, registrationId, codexUpdate, page);
  await expect.poll(() => readNotifications(page)).toMatchObject([{ tag: codexUpdate.tag, title: codexUpdate.title, data: { url: '/#launch', updateTarget: targetA } }]);
  // exercise the existing launcher route carried by the notification
  await page.evaluate(() => { location.hash = '#launch'; });
  await expect(page.getByRole('group', { name: 'Agent launcher' })).toBeVisible();
  await session.detach();
});

// let the worker authenticate an epoch replacement independently of document polling
test('displays a proved replacement journal push after leaving the console', async ({ context, page }) => {
  await context.grantPermissions(['notifications'], { origin });
  const session = await context.newCDPSession(page);
  const registrationId = await registerPushWorker(page, session);
  const old = update('rac', 4, targetA, replacedEpoch);
  const current = update('rac', 1, targetB);
  await deliverPush(session, registrationId, old, page);
  expect(await readNotifications(page)).toMatchObject([{ data: { updateEpoch: replacedEpoch } }]);
  const harnessUrl = page.url();
  let workerReads = 0;
  await context.route('**/api/notifications/updates', route => {
    // count only direct requests from the service worker
    if (route.request().serviceWorker() !== null) workerReads += 1;
    return route.fulfill({ json: { schemaVersion: 1, epoch, slots: [{ slot: 'rac', revision: 1, targetId: targetB }] } });
  });
  await page.goto('about:blank');
  await deliverPush(session, registrationId, current);
  await expect.poll(() => workerReads).toBe(1);
  await page.goto(harnessUrl);
  await expect.poll(() => readNotifications(page)).toMatchObject([{ data: { updateEpoch: epoch, updateTarget: targetB } }]);
  await deliverPush(session, registrationId, old, page);
  expect(await readNotifications(page)).toMatchObject([{ data: { updateEpoch: epoch, updateTarget: targetB } }]);
  await session.detach();
});

// exact server metadata resolves one slot without creating new notices
test('retires stale server updates and recognized legacy notices only', async ({ context, page }) => {
  await context.grantPermissions(['notifications'], { origin });
  const session = await context.newCDPSession(page);
  const registrationId = await registerPushWorker(page, session);
  const older = update('agent:codex', 1, targetA);
  const current = update('agent:codex', 2, targetB);
  const rac = update('rac', 1, targetA);
  const metadata = { slots: [{ slot: 'agent:codex', revision: 2, targetId: targetB }, { slot: 'rac', revision: 1, targetId: targetA }] as SnapshotSlot[] };
  await page.evaluate(async owner => {
    const registration = await navigator.serviceWorker.ready;
    // retain visible legacy and unrelated notices before the new app mounts
    await registration.showNotification('Old update', { tag: 'agent-update-codex', silent: true, data: { ownerId: `agent-update-codex:${owner}`, kind: 'system', url: '/#launch' } });
    await registration.showNotification('Preview', { tag: 'agent-update-claude', silent: true, data: { ownerId: `agent-update-claude:${owner}`, kind: 'system', previewOwnerId: 'preview', url: '/#launch' } });
  }, targetA);
  await deliverPush(session, registrationId, rac, page);
  await deliverPush(session, registrationId, current, page);
  await deliverPush(session, registrationId, older, page);
  await serveConsole(page, [], { available: true, commitCount: 2 }, { autoUpdate: true }, metadata);
  await page.goto('/');
  await expect.poll(async () => (await readNotifications(page)).map(notice => notice.tag).sort()).toEqual(['agent-update-claude', current.tag, rac.tag].sort());
  expect((await readNotifications(page)).find(notice => notice.tag === current.tag)?.data.updateTarget).toBe(targetB);
  metadata.slots = [{ slot: 'agent:codex', revision: 3 }, { slot: 'rac', revision: 1, targetId: targetA }];
  await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
  await expect.poll(async () => (await readNotifications(page)).map(notice => notice.tag).sort()).toEqual(['agent-update-claude', rac.tag].sort());
  // a synthetic replay cannot create another rac notification after resolution
  await deliverPush(session, registrationId, current, page);
  expect((await readNotifications(page)).map(notice => notice.tag).sort()).toEqual(['agent-update-claude', rac.tag].sort());
  await session.detach();
});

test('refreshes automatic update policy when the console reconnects', async ({ page }) => {
  const updates = [{ kind: 'codex', currentVersion: '0.152.1', latestVersion: '0.153.2', updateAvailable: true }];
  const policy = { autoUpdate: false };
  let offline = false;
  await serveConsole(page, updates, { available: false, commitCount: 0 }, policy);
  // simulate a failed foreground read and health probes until the host returns
  await page.route('**/api/**', route => offline ? route.abort('failed') : route.fallback());
  await page.route('**/healthz', route => offline ? route.abort('failed') : route.fulfill({ json: { ok: true } }));
  await page.goto('/');
  await expect(page.getByRole('region', { name: 'Workspace toolbar' }).locator('.launch-split')).toHaveClass(/updates-available/u);

  offline = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const overlay = page.getByRole('alert', { name: 'Reconnecting to console' });
  await expect(overlay).toBeVisible();
  policy.autoUpdate = true;
  offline = false;
  await expect(overlay).toBeHidden();
  await expectQuietLauncher(page);
});

test('refreshes automatic update policy after a proved same-origin settings restart', async ({ page }) => {
  const updates = [{ kind: 'codex', currentVersion: '0.152.1', latestVersion: '0.153.2', updateAvailable: true }];
  const policy = { autoUpdate: false };
  let status: SettingsStatus = { pending: true, targets: ['rac'], effective: 'known', restartAvailable: true };
  await serveConsole(page, updates, { available: false, commitCount: 0 }, policy);
  // acknowledge and then confirm the same restart without interrupting transport
  await page.route('**/api/settings/status', route => route.fulfill({ json: status }));
  await page.route('**/api/settings/restart', route => {
    policy.autoUpdate = true;
    status = { ...status, pending: false, targets: [], operation: { id: 'restart-1', state: 'complete', restart: { state: 'restarted', recoveryDeadline: Date.now() + 180_000 } } };
    return route.fulfill({ json: { id: 'restart-1', state: 'queued' } });
  });
  await page.goto('/');
  await expect(page.getByRole('region', { name: 'Workspace toolbar' }).locator('.launch-split')).toHaveClass(/updates-available/u);

  await page.getByRole('status', { name: 'Restart pending', exact: true }).getByRole('button', { name: 'Restart', exact: true }).click();
  await expect(page.getByRole('status', { name: 'Server restarted successfully', exact: true })).toBeVisible();
  await expectQuietLauncher(page);
});

test('uses the current automatic update policy when a manual installer finishes', async ({ page }) => {
  const updates = [{ kind: 'codex', currentVersion: '0.152.1', latestVersion: '0.153.2', updateAvailable: true }];
  const policy = { autoUpdate: false };
  const job = { id: 'held-install', kind: 'codex', state: 'running' };
  let finished = false;
  await serveConsole(page, updates, { available: false, commitCount: 0 }, policy);
  // keep the manual job in flight until the new policy is confirmed
  await page.route('**/api/agents/codex/update', route => route.fulfill({ status: 202, json: { update: job } }));
  await page.route('**/api/agents/codex/update/held-install', route => route.fulfill({ json: { update: finished ? { ...job, state: 'failed', error: 'Install incomplete', agent: { ...updates[0], currentVersion: '0.152.2' } } : job } }));
  await page.goto('/');
  await refreshAgentUpdates(page, 'v0.152.1 → v0.153.2');
  await page.getByRole('menuitem', { name: 'Update Codex to 0.153.2', exact: true }).click();

  policy.autoUpdate = true;
  await refreshAgentUpdates(page, 'v0.152.1 → v0.153.2');
  finished = true;
  await expect(page.getByRole('alert', { name: 'Agent update failed' })).toContainText('Install incomplete');
  await settleFrames(page);
  expect(await readNotifications(page)).toEqual([]);
});

// retire one existing notice as soon as a verified terminal receipt publishes its tombstone
test('closes an available update after the installer verifies the target version', async ({ context, page }) => {
  await context.grantPermissions(['notifications'], { origin });
  const session = await context.newCDPSession(page);
  const registrationId = await registerPushWorker(page, session);
  const current = update('agent:codex', 1, targetA);
  const snapshot: { slots: SnapshotSlot[] } = { slots: [{ slot: 'agent:codex', revision: 1, targetId: targetA }] };
  const available = { kind: 'codex', currentVersion: '0.152.1', latestVersion: '0.153.2', updateAvailable: true };
  await serveConsole(page, [available], { available: false, commitCount: 0 }, {}, snapshot);
  const job = { id: 'verified-install', kind: 'codex', state: 'running' };
  await page.route('**/api/agents/codex/update', route => route.fulfill({ status: 202, json: { update: job } }));
  await page.route('**/api/agents/codex/update/verified-install', route => {
    // model the server journal committing the result before the client receives it
    snapshot.slots = [{ slot: 'agent:codex', revision: 2 }];
    return route.fulfill({ json: { update: { ...job, state: 'complete', agent: { ...available, currentVersion: '0.153.2', updateAvailable: false } } } });
  });
  await deliverPush(session, registrationId, current, page);
  expect(await readNotifications(page)).toMatchObject([{ tag: current.tag }]);
  await page.goto('/');
  await refreshAgentUpdates(page, 'v0.152.1 → v0.153.2');
  await page.getByRole('menuitem', { name: 'Update Codex to 0.153.2', exact: true }).click();

  await expect.poll(() => readNotifications(page)).toEqual([]);
  await deliverPush(session, registrationId, current, page);
  expect(await readNotifications(page)).toEqual([]);
  await session.detach();
});

test('keeps manual rebuild retry visible after the git target is already installed', async ({ page }) => {
  const targetSha = '6'.repeat(40);
  const update = { available: true, commitCount: 1, targetSha };
  await serveConsole(page, [], update);
  // preview one pinned update without launching an advisor
  await page.route('**/api/server/update-preview', route => route.fulfill({ json: { available: true, rebuildRetryAvailable: false, baseSha: '1'.repeat(40), targetSha, fastForwardable: true, commitCount: 1, commits: [{ sha: targetSha, subject: 'Refresh the console', author: 'Ansel', authoredAt: '2026-11-12T12:00:00Z' }], commitsTruncated: false, filesTruncated: false, advisory: { required: false, reasons: [] } } }));
  // model git reaching the target before the host rebuild fails
  await page.route('**/api/server/update', route => {
    update.commitCount = 0;
    return route.fulfill({ status: 202, json: { id: 'failed-update', state: 'running' } });
  });
  // publish a terminal failure that triggers an immediate availability refresh
  await page.route('**/api/server/update/failed-update', route => route.fulfill({ json: { state: 'failed' } }));
  await page.goto('/');
  const selector = page.getByRole('button', { name: /^Switch server/u });
  await page.evaluate(() => { location.hash = '#server-update'; });
  const dialog = page.getByRole('dialog', { name: 'Review update' });
  await dialog.getByRole('button', { name: 'Update', exact: true }).click();
  await expect(dialog.getByRole('status').filter({ hasText: 'Update failed.' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Close server update' }).click();
  await expect(selector).toHaveAccessibleName(/update available$/u);
});
