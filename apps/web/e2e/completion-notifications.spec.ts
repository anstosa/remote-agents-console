import { expect, test } from '@playwright/test';
import { dashboardSocketReady, emitDashboard, installDashboardSocket } from './dashboard-socket-fixture.js';

test('keeps queued transitions and final completions visible without creating browser alerts', async ({ page }) => {
  test.setTimeout(45_000);
  await installDashboardSocket(page);
  const project = { id: 'remote-agents', label: 'Remote Agents', available: true, worktrees: [{ id: 'cora', projectId: 'remote-agents', label: 'Cora', path: '/worktrees/cora', main: true, detached: false, locked: false, available: true, pinned: true, order: 0 }] };
  const working = { id: 'agent-1', sessionId: 'socket:$1', home: '/worktrees/cora', projectId: 'remote-agents', worktreeId: 'cora', title: '⠋ Working', attention: 'working', worktreeLabel: 'Cora', queuedPromptCount: 0 };
  let dashboard = { generation: 1, agents: [working], projects: [project] };
  await page.addInitScript(() => {
    Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false });
    const notifications: Array<{ title: string; options?: NotificationOptions }> = [];
    Object.defineProperty(window, '__testNotifications', { value: notifications });
    class TestNotification {
      static permission: NotificationPermission = 'granted';
    }
    Object.defineProperty(window, 'Notification', { configurable: true, value: TestNotification });
    const registration = {
      getNotifications: async () => [],
      showNotification: async (title: string, options?: NotificationOptions) => {
        notifications.push({ title, options });
      }
    };
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { ready: Promise.resolve(registration), register: async () => registration }
    });
  });
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/push/public-key') return route.fulfill({ json: {} });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: dashboard });
    if (url.pathname === '/api/dashboard/ticket') return route.fulfill({ json: { ticket: 'dashboard-ticket' } });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });

  await page.goto('/');
  await expect.poll(() => dashboardSocketReady(page), { timeout: 15_000 }).toBe(true);
  const queuedCompletion = { ...working, title: 'Ready', attention: 'finished', queuedPromptCount: 1 };
  await emitDashboard(page, { generation: 2, agents: [queuedCompletion], projects: [project] });
  await expect(page.getByRole('tab', { name: 'Cora — Prompt done' })).toBeVisible();
  await emitDashboard(page, { generation: 3, agents: [working], projects: [project] });
  await expect(page.getByRole('tab', { name: 'Cora — Working' })).toBeVisible();
  await expect.poll(async () => await page.evaluate(() => (
    window as unknown as { __testNotifications: unknown[] }
  ).__testNotifications.length)).toBe(0);
  dashboard = { generation: 4, agents: [{ ...queuedCompletion, queuedPromptCount: 0 }], projects: [project] };
  await emitDashboard(page, dashboard);
  await expect(page.getByRole('tab', { name: 'Cora — Prompt done' })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __testNotifications: unknown[] }).__testNotifications)).toEqual([]);
});

// a reconnect may look busy but must not alert when the Conductor was already idle
test('keeps conductor reconnect and unread state independent of browser alerts', async ({ page }) => {
  await installDashboardSocket(page);
  await page.clock.install();
  const pageErrors: string[] = [];
  // retain unhandled errors without counting expected mocked network responses
  page.on('pageerror', error => { pageErrors.push(error.message); });
  const worktree = { id: 'home', projectId: 'rac', label: 'Conductor', path: '/worktrees/home', main: true, detached: false, locked: false, available: true, pinned: true, order: 0 };
  const project = { id: 'rac', label: 'Remote Agents', available: true, worktrees: [worktree] };
  const structured = { role: 'conductor', lifecycle: 'live', revision: 1 };
  const working = { id: 'conductor', kind: 'pi', transport: 'structured', home: worktree.path, projectId: project.id, worktreeId: worktree.id, title: '', attention: 'working', structured, queuedPromptCount: 0, unread: false };
  const resync = { ...working, structured: { ...structured, resyncing: true } };
  const idle = { ...working, attention: 'finished' };
  let dashboard = { generation: 1, agents: [resync], projects: [project] };
  // capture the browser notification and chime without touching a real device
  await page.addInitScript(() => {
    Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false });
    const alerts: string[] = [];
    const sounds: string[] = [];
    Object.defineProperty(window, '__testActivity', { value: { alerts, sounds } });
    Object.defineProperty(window, 'Notification', { configurable: true, value: class { static permission = 'granted'; } });
    Object.defineProperty(window, 'Audio', { configurable: true, value: class {
      // identify the chime asset the app requests
      constructor(source: string) { sounds.push(source); }
      // simulate a playable chime
      async play() {}
    } });
    const registration = { getNotifications: async () => [], showNotification: async (title: string) => { alerts.push(title); } };
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { ready: Promise.resolve(registration), register: async () => registration } });
  });
  // feed both dashboard reads and socket pushes from the same snapshot
  await page.route('**/api/**', async route => {
    switch (new URL(route.request().url()).pathname) {
      case '/api/auth/session': return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
      case '/api/push/public-key': return route.fulfill({ json: {} });
      case '/api/dashboard/ticket': return route.fulfill({ json: { ticket: 'dashboard-ticket' } });
      case '/api/dashboard': return route.fulfill({ json: dashboard });
      default: return route.fulfill({ status: 404, json: { error: 'not mocked' } });
    }
  });
  // advance the snapshot generation before each authoritative push
  const show = async (agent: typeof working) => {
    dashboard = { ...dashboard, generation: dashboard.generation + 1, agents: [agent] };
    await emitDashboard(page, dashboard);
  };
  // use a fresh snapshot after the completion grace elapses
  const passGrace = async (agent: typeof working) => {
    await page.clock.runFor(2_200);
    await show(agent);
  };
  // inspect only activity actually requested by the rendered page
  const activity = () => page.evaluate(() => (window as unknown as { __testActivity: { alerts: string[]; sounds: string[] } }).__testActivity);
  const busyTab = page.getByRole('tab', { name: 'Conductor — Working' });
  const idleTab = page.getByRole('tab', { name: 'Conductor — Prompt done', exact: true });
  await page.goto('/');
  await expect.poll(() => dashboardSocketReady(page)).toBe(true);
  await expect(busyTab).toBeVisible();
  // verify a cold reconnect and another reconnect after idle was already observed
  for (const retry of [false, true]) {
    // only the second reconnect needs a new synthetic work snapshot
    if (retry) { await show(resync); await expect(busyTab).toBeVisible(); }
    await show(idle);
    await expect(idleTab).toBeVisible();
    await expect(idleTab).not.toHaveClass(/\bunread\b/u);
    await passGrace(idle);
    expect(await activity()).toEqual({ alerts: [], sounds: [] });
  }
  await show(working);
  await expect(busyTab).toBeVisible();
  // preserve unread state after a confirmed completion
  const done = { ...idle, unread: true, completionId: 'real-turn' };
  await show(done);
  await expect(page.getByRole('tab', { name: 'Conductor — Prompt done — Unread' })).toBeVisible();
  await passGrace(done);
  expect(await activity()).toEqual({ alerts: [], sounds: [] });
  expect(pageErrors).toEqual([]);
});
