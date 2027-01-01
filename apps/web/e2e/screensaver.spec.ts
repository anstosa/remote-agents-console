import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import type { NotificationCursor } from '../../server/src/notification-events.js';
import type { SettingsStatus } from '../src/settings/contracts.js';
import type { ProjectStack } from '../src/stack-controls.js';
import { dashboardSocketReady, emitDashboard, installDashboardSocket } from './dashboard-socket-fixture.js';
import { installPaneMock, paneInputText, pushBytes, seedPaneSize } from './pane-stream-mock.js';

type Preview = { kind: 'output' | 'response'; text: string; available: boolean; identity?: string; truncated?: boolean; colors?: unknown };
type AgentFixture = { id: string; previewIdentity: string; displayLabel: string; home: string; placeId?: string; worktreeId?: string; attention?: 'working' | 'finished' | 'question'; unread?: boolean; conversationId?: string; completionId?: string; notificationCursor?: NotificationCursor; structured?: { lifecycle: 'live'; revision: number }; panel: 'terminal' | 'transcript'; queuedPromptCount: number; title: string };
type ScreensaverHarness = { dashboard: Record<string, unknown>; previews: Map<string, Preview>; previewReads: Map<string, number>; beforePreview?: (id: string) => Promise<number | void>; beforeSettingsStatus?: () => Promise<void>; sessionActive?: boolean; settingsStatus: SettingsStatus; settingsStatusReads: number; settingsStatusFailures: number; settingsStatusUnavailable: boolean; uiVersion?: string; uiVersionChecks: number; restartRequests: number; mutations: string[]; dismissals: unknown[] };
type Gate = { promise: Promise<void>; release: () => void };

// expose one manually released async boundary
const gate = (): Gate => {
  let release = () => undefined;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
};

// issue distinct notification frontiers for the selected fixture agent
const primaryCursor = (ordinal: number): NotificationCursor => ({
  installationId: 'screensaver-fixture', scopeId: 'cora-primary', ordinal,
  eventHash: String(ordinal).padStart(43, 'h'), proof: String(ordinal).padStart(43, 'a')
});

// build one agent without coupling scenarios to unrelated dashboard fields
const agent = (id: string, displayLabel: string, target: { placeId?: string; worktreeId?: string }, attention: AgentFixture['attention'] = 'working'): AgentFixture => ({
  id,
  previewIdentity: `${id}:current`,
  displayLabel,
  home: `/workspaces/${target.worktreeId ?? target.placeId ?? id}`,
  ...target,
  attention,
  structured: { lifecycle: 'live', revision: 1 },
  panel: 'transcript',
  queuedPromptCount: 0,
  title: displayLabel
});

// return the default open-workspace inventory with sibling agents and non-git places
const dashboardFixture = (screensaver = { enabled: true, idleMinutes: 0 }): Record<string, unknown> => ({
  generation: 1,
  screensaver,
  agents: [
    agent('cora-primary', 'Cora primary', { worktreeId: 'cora' }),
    agent('cora-review', 'Cora review', { worktreeId: 'cora' }, 'finished'),
    agent('scratch-agent', 'Scratch helper', { placeId: 'scratch' }, 'question')
  ],
  projects: [{
    id: 'remoteagents',
    label: 'Remote Agents',
    available: true,
    worktrees: [
      { id: 'cora', projectId: 'remoteagents', label: 'Cora', path: '/workspaces/cora', main: true, detached: false, locked: false, available: true, pinned: true, order: 0, stack: { actions: ['start', 'stop'], running: true, processes: [{ name: 'web', state: 'running' }, { name: 'worker', state: 'stopped' }] } },
      { id: 'terminal-only', projectId: 'remoteagents', label: 'Terminal only', path: '/workspaces/terminal-only', main: false, detached: false, locked: false, available: true, pinned: false, consoleShells: 1, order: 1 },
      { id: 'unopened', projectId: 'remoteagents', label: 'Unopened', path: '/workspaces/unopened', main: false, detached: false, locked: false, available: true, pinned: false, order: 2 }
    ]
  }],
  places: [
    { id: 'scratch', kind: 'scratch', label: 'Scratch', path: '/scratch', home: '/scratch', available: true, pinned: true },
    { id: 'directory', kind: 'directory', projectId: 'docs', label: 'Docs directory', path: '/docs', home: '/docs', available: true, pinned: true }
  ]
});

// fulfill one json response without repeating headers
const json = (route: Route, payload: unknown, status = 200) => route.fulfill({ status, json: payload });

// expose only the browser contracts the screensaver and mounted workspace consume
const routeScreensaverApi = async (page: Page, harness: ScreensaverHarness): Promise<void> => {
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    // serve the authenticated console shell
    if (path === '/api/auth/session') return json(route, { csrfToken: 'csrf-token', active: harness.sessionActive !== false, deviceName: 'Test device', server: { name: 'Screensaver fixture', url: 'https://fixture.invalid', remotes: [] } });
    // publish mutable status and preview facts
    if (path === '/api/dashboard') return json(route, harness.dashboard);
    // authorize the controlled dashboard socket
    if (path === '/api/dashboard/ticket') return json(route, { ticket: 'dashboard-ticket' });
    const preview = /^\/api\/agents\/([^/]+)\/screensaver$/u.exec(path);
    // count active-only polling by agent identity
    if (preview !== null) {
      const id = decodeURIComponent(preview[1]!);
      harness.previewReads.set(id, (harness.previewReads.get(id) ?? 0) + 1);
      // capture the generation independently of what the browser requested
      const identity = (harness.dashboard.agents as AgentFixture[]).find(candidate => candidate.id === id)?.previewIdentity;
      const reply = harness.previews.get(id) ?? { kind: 'response', text: '', available: false };
      const status = await harness.beforePreview?.(id);
      // model a controller reservation expiring during the capture
      if (status !== undefined) return json(route, { error: 'inactive client' }, status);
      return json(route, { identity, ...reply });
    }
    // keep structured panels settled behind the overlay
    if (/^\/api\/agents\/[^/]+\/transcript$/u.test(path)) return json(route, { items: [], earlier: 0 });
    // leave prompt collections empty
    if (/^\/api\/agents\/[^/]+\/(saved-prompts|prompt-history|queued-prompts)$/u.test(path)) return json(route, { prompts: [] });
    // leave command and attachment collections empty
    if (/^\/api\/agents\/[^/]+\/(commands|message-files)$/u.test(path)) return json(route, path.endsWith('/commands') ? { commands: [] } : { files: [] });
    // leave workspace notes empty
    if (/^\/api\/(worktrees|places)\/[^/]+\/notes$/u.test(path)) return json(route, { notes: [] });
    // suppress unrelated update and notification work
    if (path === '/api/push/public-key') return json(route, {});
    // settle update inventory
    if (path === '/api/agents/updates') return json(route, { agents: [] });
    // settle revision metadata
    if (path === '/api/server/revision') return json(route, { sha: 'a'.repeat(40), committedAt: '2026-11-18T12:00:00.000Z' });
    // publish mutable durable restart state to the application runtime
    if (path === '/api/settings/status') {
      harness.settingsStatusReads += 1;
      await harness.beforeSettingsStatus?.();
      // fail a bounded read or every read for recovery and entry-boundary scenarios
      if (harness.settingsStatusUnavailable || harness.settingsStatusFailures > 0) {
        // consume only explicitly bounded failures
        if (harness.settingsStatusFailures > 0) harness.settingsStatusFailures -= 1;
        return json(route, { error: 'status unavailable' }, 503);
      }
      return json(route, harness.settingsStatus);
    }
    // expose a mutable deployed bundle for stale-client idle actions
    if (path === '/api/ui-version') {
      harness.uiVersionChecks += 1;
      return json(route, harness.uiVersion === undefined ? {} : { version: harness.uiVersion });
    }
    // acknowledge one deferred restart without completing its fullscreen lifecycle
    if (path === '/api/settings/restart' && request.method() === 'POST') {
      harness.restartRequests += 1;
      const operation = { id: `idle-restart-${harness.restartRequests}`, state: 'running' as const, phase: 'Restarting fixture', restart: { state: 'restarting' as const, recoveryDeadline: Date.now() + 60_000 } };
      harness.settingsStatus = { ...harness.settingsStatus, operation };
      // match the production restart route's direct operation acknowledgement
      return json(route, operation, 202);
    }
    // record workspace mutations for the read-only assertions
    if (request.method() !== 'GET' && /^\/api\/(agents|worktrees|places)\//u.test(path)) harness.mutations.push(`${request.method()} ${path}`);
    // simulate a committed receipt for deliberate prompt focus
    if (request.method() === 'POST' && path === '/api/agents/cora-primary/notifications/dismiss') {
      const payload = request.postDataJSON() as { cursor?: NotificationCursor; completionId?: string };
      harness.dismissals.push(payload);
      const agents = harness.dashboard.agents as AgentFixture[];
      const selected = agents.find(candidate => candidate.id === 'cora-primary');
      const cursor = selected?.notificationCursor;
      // only the issued question or completion for this fixture can be acknowledged
      if (cursor === undefined || selected?.completionId !== payload.completionId || payload.cursor?.scopeId !== cursor.scopeId || payload.cursor.ordinal !== cursor.ordinal || payload.cursor.proof !== cursor.proof) return json(route, { error: 'stale notification focus' }, 409);
      harness.dashboard = { ...harness.dashboard, agents: agents.map(candidate => candidate.id === selected.id ? { ...candidate, unread: false } : candidate) };
      return json(route, { frontier: { installationId: cursor.installationId, scopeId: cursor.scopeId, acknowledgedThrough: cursor.ordinal } });
    }
    return json(route, { error: 'not mocked' }, 404);
  });
};

// open the production dashboard with deterministic screensaver responses
const openScreensaverDashboard = async (page: Page, options: { dashboard?: Record<string, unknown>; previews?: Record<string, Preview>; settingsStatus?: SettingsStatus; viewport?: { width: number; height: number } } = {}): Promise<ScreensaverHarness> => {
  const harness: ScreensaverHarness = {
    dashboard: options.dashboard ?? dashboardFixture(),
    previews: new Map(Object.entries(options.previews ?? {
      'cora-primary': { kind: 'output', text: 'zero\none\ntwo\nthree\nfour\nfive\nsix\nseven', available: true },
      'cora-review': { kind: 'response', text: 'The review is complete.', available: true },
      'scratch-agent': { kind: 'output', text: 'Choose the next step.', available: true }
    })),
    previewReads: new Map(),
    settingsStatus: options.settingsStatus ?? { pending: false, targets: [], effective: 'known', restartAvailable: true },
    settingsStatusReads: 0,
    settingsStatusFailures: 0,
    settingsStatusUnavailable: false,
    uiVersionChecks: 0,
    restartRequests: 0,
    mutations: [],
    dismissals: []
  };
  // expose application errors as explicit test failures
  page.on('pageerror', error => { throw error; });
  await installDashboardSocket(page);
  await page.setViewportSize(options.viewport ?? { width: 1440, height: 900 });
  await routeScreensaverApi(page, harness);
  await page.goto('/');
  await expect(page.getByRole('tablist', { name: 'Agents and worktrees' })).toBeVisible();
  return harness;
};

// enter through the configured default and wait for the passive surface
const enterScreensaver = async (page: Page, chord = 'Control+l') => {
  await page.keyboard.press(chord);
  const overlay = page.getByRole('dialog', { name: 'Screensaver' });
  await expect(overlay).toBeVisible();
  return overlay;
};

// latch the same stale-client notice raised by a deployed bundle change
const latchUiUpdate = async (page: Page, harness: ScreensaverHarness) => {
  const checks = harness.uiVersionChecks;
  harness.uiVersion = '/assets/index-idle-update.js';
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(() => harness.uiVersionChecks).toBeGreaterThan(checks);
  const notification = page.getByRole('status', { name: 'UI update available', exact: true });
  await expect(notification).toBeVisible();
  return notification;
};

// force one visible settings-status refresh and wait for its response
const refreshSettingsStatus = async (page: Page, harness: ScreensaverHarness) => {
  const reads = harness.settingsStatusReads;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(() => harness.settingsStatusReads).toBeGreaterThan(reads);
};

// keep every maintenance action inside its notice at narrow viewport widths
const expectActionsInsideNotice = async (notice: Locator) => {
  const noticeBounds = await notice.boundingBox();
  // require rendered geometry for a meaningful containment check
  if (noticeBounds === null) throw new Error('Maintenance notice has no layout bounds');
  // inspect each real action independently
  for (const button of await notice.getByRole('button').all()) {
    const buttonBounds = await button.boundingBox();
    // require rendered geometry for every visible action
    if (buttonBounds === null) throw new Error('Maintenance action has no layout bounds');
    expect(buttonBounds.x).toBeGreaterThanOrEqual(noticeBounds.x);
    expect(buttonBounds.x + buttonBounds.width).toBeLessThanOrEqual(noticeBounds.x + noticeBounds.width);
  }
};

// serve one focused terminal so a declined shortcut can prove native pass-through
const openDisabledTerminal = async (page: Page, enabled = false): Promise<void> => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await installPaneMock(page);
  await page.addInitScript(() => localStorage.setItem('rac.terminals:cora', JSON.stringify([{ paneId: '%5', name: 'build' }])));
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    // serve the disabled feature policy
    if (path === '/api/auth/session') return json(route, { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' });
    // publish one terminal workspace
    if (path === '/api/dashboard') return json(route, { generation: 1, screensaver: { enabled, idleMinutes: 1 }, agents: [{ id: 'agent-1', sessionId: 'socket:$1', home: '/workspaces/cora', worktreeId: 'cora', worktreeLabel: 'Cora', title: 'Idle', attention: 'finished', panel: 'terminal', queuedPromptCount: 0 }], projects: [] });
    // authorize the pane stream
    if (path === '/api/panes/ticket') return json(route, { ticket: 'pane-ticket' });
    // publish the agent and terminal panes
    if (path === '/api/worktrees/cora/panes') return json(route, { panes: [{ paneId: '%1', session: '$1', window: '@0', command: 'codex', path: '/workspaces/cora', title: '', agent: true }, { paneId: '%5', session: '$1', window: '@1', role: 'shell', name: 'build', command: 'zsh', path: '/workspaces/cora', title: '', agent: false, busy: false }] });
    // leave prompt collections empty
    if (/^\/api\/agents\/agent-1\/(saved-prompts|prompt-history|queued-prompts)$/u.test(path)) return json(route, { prompts: [] });
    // leave worktree notes empty
    if (path === '/api/worktrees/cora/notes') return json(route, { notes: [] });
    // disable push enrollment
    if (path === '/api/push/public-key') return json(route, {});
    return json(route, { error: 'not mocked' }, 404);
  });
  await page.goto('/');
  await seedPaneSize(page, 'agent-1');
  await seedPaneSize(page, '%5');
  await pushBytes(page, '%5', '$ \r\n');
  await page.locator('.terminal-pane[data-panel-key="%5"] .xterm-screen').click();
};

// disabled policy must decline the action so shell readline keeps ctrl+l
test('disabled screensaver leaves its hotkey and idle timeout inactive', async ({ page }) => {
  await page.clock.install();
  await openDisabledTerminal(page);
  await page.keyboard.press('Control+l');
  await expect(page.getByRole('dialog', { name: 'Screensaver' })).toHaveCount(0);
  await expect.poll(() => paneInputText(page, '%5')).toBe('\u000c');
  await page.clock.fastForward(60_001);
  await expect(page.getByRole('dialog', { name: 'Screensaver' })).toHaveCount(0);
});

// idle maintenance is available only when startup policy includes automatic entry
for (const { label, screensaver } of [
  { label: 'disabled', screensaver: { enabled: false, idleMinutes: 1 } },
  { label: 'manual-only', screensaver: { enabled: true, idleMinutes: 0 } }
]) test(`${label} screensaver keeps maintenance banners immediate-only`, async ({ page }) => {
  const harness = await openScreensaverDashboard(page, {
    dashboard: dashboardFixture(screensaver),
    settingsStatus: { pending: true, targets: ['rac'], effective: 'unknown', restartAvailable: true }
  });
  const update = await latchUiUpdate(page, harness);
  const restart = page.getByRole('status', { name: 'Restart pending', exact: true });
  await expect(restart).toBeVisible();

  // retain both immediate actions without offering an idle queue
  await expect(update.getByRole('button', { name: 'Reload UI', exact: true })).toBeVisible();
  await expect(restart.getByRole('button', { name: 'Restart', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reload UI when idle', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Restart when idle', exact: true })).toHaveCount(0);
});

// manual entry still counts as the next start under an automatic screensaver policy
test('reloads at the next manual screensaver start after dismissing only the UI banner', async ({ page }) => {
  const harness = await openScreensaverDashboard(page, {
    dashboard: dashboardFixture({ enabled: true, idleMinutes: 1 }),
    settingsStatus: { pending: true, targets: ['rac'], effective: 'unknown', restartAvailable: true }
  });
  const update = await latchUiUpdate(page, harness);
  const restart = page.getByRole('status', { name: 'Restart pending', exact: true });
  await expect(restart).toBeVisible();
  let navigations = 0;
  // count only replacement documents after the fixture has loaded
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations += 1; });

  await update.getByRole('button', { name: 'Reload UI when idle', exact: true }).click();
  await expect(update).toHaveCount(0);
  await expect(restart).toBeVisible();
  expect(navigations).toBe(0);
  expect(harness.restartRequests).toBe(0);

  const navigation = page.waitForEvent('framenavigated', { predicate: frame => frame === page.mainFrame() });
  await page.keyboard.press('Control+l');
  await navigation;
  expect(navigations).toBe(1);
  expect(harness.restartRequests).toBe(0);
});

// a queued restart owns automatic idle maintenance when both banners were deferred
test('restarts instead of reloading when both actions are queued for automatic entry', async ({ page }) => {
  const start = Date.parse('2026-11-25T12:00:00.000Z');
  await page.clock.install({ time: start });
  await page.clock.pauseAt(start + 5_000);
  const harness = await openScreensaverDashboard(page, {
    dashboard: dashboardFixture({ enabled: true, idleMinutes: 0.01 }),
    settingsStatus: { pending: true, targets: ['rac'], effective: 'unknown', restartAvailable: true },
    viewport: { width: 390, height: 844 }
  });
  const update = await latchUiUpdate(page, harness);
  const restart = page.getByRole('status', { name: 'Restart pending', exact: true });
  await expect(restart).toBeVisible();
  await expect(update.getByRole('button')).toHaveCount(2);
  // keep maintenance actions distinct from the reversible notice disclosure
  await expect(restart.locator('.maintenance-notice-actions').getByRole('button')).toHaveCount(2);
  await expect(restart.getByRole('button', { name: 'Minimize restart notice', exact: true })).toBeVisible();
  await expectActionsInsideNotice(update);
  await expectActionsInsideNotice(restart);
  let navigations = 0;
  // count only replacement documents after the fixture has loaded
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations += 1; });

  await update.getByRole('button', { name: 'Reload UI when idle', exact: true }).click();
  await expect(update).toHaveCount(0);
  await expect(restart).toBeVisible();
  await restart.getByRole('button', { name: 'Restart when idle', exact: true }).click();
  await expect(restart).toHaveCount(0);
  expect(harness.restartRequests).toBe(0);
  expect(navigations).toBe(0);

  await page.clock.runFor(599);
  expect(harness.restartRequests).toBe(0);
  expect(navigations).toBe(0);
  await page.clock.runFor(1);
  const preparing = page.getByRole('alert', { name: 'Preparing restart', exact: true });
  await expect(preparing).toBeVisible();
  // let the fullscreen transition and compositor paint gate finish in real time
  await page.clock.resume();
  await expect.poll(() => harness.restartRequests).toBe(1);
  expect(navigations).toBe(0);
  await expect(page.getByRole('alert', { name: 'Restarting server', exact: true })).toBeVisible();

  const operation = harness.settingsStatus.operation!;
  harness.settingsStatus = {
    pending: false,
    targets: [],
    effective: 'known',
    restartAvailable: true,
    operation: { id: operation.id, state: 'complete', phase: 'Restart complete', restart: { state: 'restarted', recoveryDeadline: Date.now() } }
  };
  harness.uiVersion = '/assets/index-after-idle-restart.js';
  const checks = harness.uiVersionChecks;
  const navigation = page.waitForEvent('framenavigated', { predicate: frame => frame === page.mainFrame() });
  await refreshSettingsStatus(page, harness);
  await navigation;
  expect(navigations).toBe(1);
  expect(harness.uiVersionChecks).toBeGreaterThan(checks);
  expect(harness.restartRequests).toBe(1);
});

// restart-first deferral preserves the independent stale notice and consumes both actions once
test('restores a stale notice without replay when deferred restart finds the current bundle', async ({ page }) => {
  const harness = await openScreensaverDashboard(page, {
    dashboard: dashboardFixture({ enabled: true, idleMinutes: 1 }),
    settingsStatus: { pending: true, targets: ['rac'], effective: 'unknown', restartAvailable: true }
  });
  const loadedUiVersion = await page.evaluate(() => document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.src).then(source => source === undefined ? undefined : new URL(source).pathname);
  expect(loadedUiVersion).toBeTruthy();
  const update = await latchUiUpdate(page, harness);
  const restart = page.getByRole('status', { name: 'Restart pending', exact: true });
  await expect(restart).toBeVisible();
  let navigations = 0;
  // count only replacement documents after the fixture has loaded
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations += 1; });

  await restart.getByRole('button', { name: 'Restart when idle', exact: true }).click();
  await expect(restart).toHaveCount(0);
  await expect(update).toBeVisible();
  await update.getByRole('button', { name: 'Reload UI when idle', exact: true }).click();
  await expect(update).toHaveCount(0);
  await page.keyboard.press('Control+l');
  await expect(page.getByRole('alert', { name: 'Preparing restart', exact: true })).toBeVisible();
  await expect.poll(() => harness.restartRequests).toBe(1);

  const operation = harness.settingsStatus.operation!;
  harness.settingsStatus = {
    pending: false,
    targets: [],
    effective: 'known',
    restartAvailable: true,
    operation: { id: operation.id, state: 'complete', phase: 'Restart complete', restart: { state: 'restarted', recoveryDeadline: Date.now() } }
  };
  harness.uiVersion = loadedUiVersion;
  await refreshSettingsStatus(page, harness);
  await expect(page.locator('.fullscreen-loader')).toHaveCount(0);
  await expect(update).toBeVisible();
  expect(navigations).toBe(0);
  expect(harness.restartRequests).toBe(1);

  const overlay = await enterScreensaver(page);
  await expect.poll(() => harness.restartRequests).toBe(1);
  expect(navigations).toBe(0);
  await page.keyboard.press('Escape');
  await expect(overlay).toHaveCount(0);
});

// transient status loss retains restart precedence only after eligibility recovers
test('retains queued restart through a transient status failure before entry', async ({ page }) => {
  const harness = await openScreensaverDashboard(page, {
    dashboard: dashboardFixture({ enabled: true, idleMinutes: 1 }),
    settingsStatus: { pending: true, targets: ['rac'], effective: 'unknown', restartAvailable: true }
  });
  const update = await latchUiUpdate(page, harness);
  const restart = page.getByRole('status', { name: 'Restart pending', exact: true });
  await expect(restart).toBeVisible();
  await update.getByRole('button', { name: 'Reload UI when idle', exact: true }).click();
  await restart.getByRole('button', { name: 'Restart when idle', exact: true }).click();

  harness.settingsStatusFailures = 1;
  await refreshSettingsStatus(page, harness);
  await expect(page.getByText('Settings status is unavailable.', { exact: true })).toBeVisible();
  expect(harness.restartRequests).toBe(0);
  await refreshSettingsStatus(page, harness);
  await expect(page.getByText('Settings status is unavailable.', { exact: true })).toHaveCount(0);

  await page.keyboard.press('Control+l');
  await expect(page.getByRole('alert', { name: 'Preparing restart', exact: true })).toBeVisible();
  await expect.poll(() => harness.restartRequests).toBe(1);
  await expect(page.getByRole('alert', { name: 'Restarting server', exact: true })).toBeVisible();
});

// routine polling cannot supersede a slow but valid idle confirmation
test('submits once when fresh restart status spans a routine polling tick', async ({ page }) => {
  const start = Date.parse('2026-11-25T14:00:00.000Z');
  await page.clock.install({ time: start });
  await page.clock.pauseAt(start + 5_000);
  const harness = await openScreensaverDashboard(page, {
    dashboard: dashboardFixture({ enabled: true, idleMinutes: 1 }),
    settingsStatus: { pending: true, targets: ['rac'], effective: 'unknown', restartAvailable: true }
  });
  const held = gate();
  const started = gate();
  let holding = true;
  const restart = page.getByRole('status', { name: 'Restart pending', exact: true });
  await expect(restart).toBeVisible();
  const readsBeforePreparation = harness.settingsStatusReads;
  await restart.getByRole('button', { name: 'Restart when idle', exact: true }).click();
  await page.keyboard.press('Control+l');
  await expect(page.getByRole('alert', { name: 'Preparing restart', exact: true })).toBeVisible();
  // settle the restart-pending effect's immediate routine read before selecting preflight
  await expect.poll(() => harness.settingsStatusReads).toBeGreaterThan(readsBeforePreparation);
  // hold only the post-paint confirmation while later reads expose poll races
  harness.beforeSettingsStatus = async () => {
    // release every read after the selected confirmation
    if (!holding) return;
    holding = false;
    started.release();
    await held.promise;
  };
  // resume the cover paint only after the immediate routine read has settled
  await page.clock.resume();
  await started.promise;
  const reads = harness.settingsStatusReads;
  try {
    // cross the restart-pending interval without releasing the valid response
    await page.waitForTimeout(1_100);
    expect(harness.settingsStatusReads).toBe(reads);
    expect(harness.restartRequests).toBe(0);
  } finally {
    // release the held network response even after an assertion failure
    held.release();
  }
  await expect.poll(() => harness.restartRequests).toBe(1);
  await expect(page.getByRole('alert', { name: 'Restarting server', exact: true })).toBeVisible();
  await page.waitForTimeout(2_000);
  expect(harness.restartRequests).toBe(1);
});

// unresolved status consumes both requests without substituting the stale-client reload
test('consumes queued maintenance without replay when restart status stays unavailable at entry', async ({ page }) => {
  const harness = await openScreensaverDashboard(page, {
    dashboard: dashboardFixture({ enabled: true, idleMinutes: 1 }),
    settingsStatus: { pending: true, targets: ['rac'], effective: 'unknown', restartAvailable: true }
  });
  const update = await latchUiUpdate(page, harness);
  const restart = page.getByRole('status', { name: 'Restart pending', exact: true });
  await expect(restart).toBeVisible();
  let navigations = 0;
  // count only replacement documents after the fixture has loaded
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations += 1; });
  await update.getByRole('button', { name: 'Reload UI when idle', exact: true }).click();
  await restart.getByRole('button', { name: 'Restart when idle', exact: true }).click();

  harness.settingsStatusUnavailable = true;
  await refreshSettingsStatus(page, harness);
  await expect(page.getByText('Settings status is unavailable.', { exact: true })).toBeVisible();
  const overlay = await enterScreensaver(page);
  await expect(overlay).toBeVisible();
  expect(harness.restartRequests).toBe(0);
  expect(navigations).toBe(0);
  await page.keyboard.press('Escape');
  await expect(overlay).toHaveCount(0);
  await expect(update).toBeVisible();

  harness.settingsStatusUnavailable = false;
  await refreshSettingsStatus(page, harness);
  await expect(restart).toBeVisible();
  await expect(restart.getByRole('button', { name: 'Restart when idle', exact: true })).toBeVisible();
  const secondEntry = await enterScreensaver(page);
  await expect.poll(() => harness.restartRequests).toBe(0);
  expect(navigations).toBe(0);
  await page.keyboard.press('Escape');
  await expect(secondEntry).toHaveCount(0);
});

// fresh post-paint status prevents an unattended retry after eligibility changes
test('cancels deferred restart when fresh status becomes a failure before POST', async ({ page }) => {
  const start = Date.parse('2026-11-25T13:00:00.000Z');
  await page.clock.install({ time: start });
  await page.clock.pauseAt(start + 5_000);
  const harness = await openScreensaverDashboard(page, {
    dashboard: dashboardFixture({ enabled: true, idleMinutes: 1 }),
    settingsStatus: { pending: true, targets: ['rac'], effective: 'unknown', restartAvailable: true }
  });
  const restart = page.getByRole('status', { name: 'Restart pending', exact: true });
  await expect(restart).toBeVisible();
  await restart.getByRole('button', { name: 'Restart when idle', exact: true }).click();
  await page.keyboard.press('Control+l');
  const preparing = page.getByRole('alert', { name: 'Preparing restart', exact: true });
  await expect(preparing).toBeVisible();

  const reads = harness.settingsStatusReads;
  harness.settingsStatus = {
    pending: true,
    targets: ['rac'],
    effective: 'unknown',
    restartAvailable: true,
    operation: { id: 'failed-before-idle-restart', state: 'failed', error: 'validation-failed' }
  };
  await page.clock.resume();
  await expect.poll(() => harness.settingsStatusReads).toBeGreaterThan(reads);
  await expect(preparing).toHaveCount(0);
  await expect(page.getByRole('alert', { name: 'Restart failed', exact: true })).toBeVisible();
  expect(harness.restartRequests).toBe(0);

  await page.keyboard.press('Control+l');
  await expect(page.getByRole('dialog', { name: 'Screensaver' })).toBeVisible();
  await expect.poll(() => harness.restartRequests).toBe(0);
});

// guarded reloads restore their banner instead of discarding browser-only work
test('restores a deferred reload banner when an unsent prompt blocks idle navigation', async ({ page }) => {
  const harness = await openScreensaverDashboard(page, { dashboard: dashboardFixture({ enabled: true, idleMinutes: 1 }) });
  const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true });
  await page.evaluate(() => {
    const setItem = Storage.prototype.setItem;
    // fail only persisted prompt drafts while preserving other browser state
    Storage.prototype.setItem = function (key, value) {
      // model an owner-local draft that storage cannot preserve
      if (this === localStorage && key.startsWith('remote-agent-console:prompt-draft:')) throw new DOMException('storage full', 'QuotaExceededError');
      return setItem.call(this, key, value);
    };
  });
  await prompt.fill('Keep this browser-only draft');
  const update = await latchUiUpdate(page, harness);
  await expect(update).toContainText('Save or discard your unsaved work, then reload to update.');
  let navigations = 0;
  // count only replacement documents after the fixture has loaded
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations += 1; });

  await update.getByRole('button', { name: 'Reload UI when idle', exact: true }).click();
  await expect(update).toHaveCount(0);
  await page.keyboard.press('Control+l');
  const overlay = page.getByRole('dialog', { name: 'Screensaver' });
  await expect(overlay).toBeVisible();
  expect(navigations).toBe(0);

  await page.keyboard.press('Escape');
  await expect(overlay).toHaveCount(0);
  await expect(update).toBeVisible();
  await expect(update).toContainText('Save or discard your unsaved work, then reload to update.');
  await expect(prompt).toHaveValue('Keep this browser-only draft');
  expect(navigations).toBe(0);
});

// modifier dismissal is fenced before either shortcut dispatch or terminal input
test('a modifier chord dismisses without sending bytes to the focused terminal', async ({ page }) => {
  await openDisabledTerminal(page, true);
  await enterScreensaver(page);
  const bytesBeforeDismissal = await paneInputText(page, '%5');
  await page.keyboard.press('Control+a');
  await expect(page.getByRole('dialog', { name: 'Screensaver' })).toHaveCount(0);
  await expect.poll(() => paneInputText(page, '%5')).toBe(bytesBeforeDismissal);
});

// inventory coverage proves workspace inclusion, sibling agents and content selection
test('manual entry shows every open workspace and every agent without unopened inventory', async ({ page }) => {
  const harness = await openScreensaverDashboard(page);
  const overlay = await enterScreensaver(page);

  // keep a named dialog without a visual header or an opaque backdrop
  await expect(overlay.getByRole('heading', { name: 'Screensaver' })).toHaveCount(0);
  await expect(overlay).toHaveAccessibleDescription('Move the mouse, click or press any key to return');
  await expect(overlay).toHaveCSS('background-color', 'rgba(0, 0, 0, 0.24)');
  await expect(overlay).toHaveCSS('backdrop-filter', 'blur(4px)');

  await expect(overlay.getByRole('region', { name: 'Cora workspace' })).toBeVisible();
  await expect(overlay.getByRole('region', { name: 'Terminal only workspace' })).toBeVisible();
  await expect(overlay.getByRole('region', { name: 'Scratch workspace' })).toBeVisible();
  await expect(overlay.getByRole('region', { name: 'Docs directory workspace' })).toBeVisible();
  await expect(overlay.getByRole('region', { name: 'Unopened workspace' })).toHaveCount(0);
  await expect(overlay.getByRole('article', { name: 'Cora primary' })).toContainText('one\ntwo\nthree\nfour\nfive\nsix\nseven');
  await expect(overlay.getByRole('article', { name: 'Cora review' })).toContainText('The review is complete.');
  await expect(overlay.getByRole('article', { name: 'Scratch helper' }).getByLabel('Live output')).toHaveText('Choose the next step.');
  expect(harness.mutations).toEqual([]);
});

// preserve terminal colors without allowing output to create browser markup
test('live tails use smaller terminal-colored text and update colors safely', async ({ page }) => {
  const text = 'discard\nrecent\nmore\nplain\npalette\ntruecolor\ninverse\n<img data-tail-test onerror="window.tailMarkupRan=true">';
  // address test styles by the same UTF-16 offsets the API uses
  const color = (value: string, style: Record<string, unknown>) => ({ from: text.indexOf(value), to: text.indexOf(value) + value.length, ...style });
  const harness = await openScreensaverDashboard(page, { previews: {
    'cora-primary': { kind: 'output', text, available: true, colors: [
      color('discard', { foreground: 3 }),
      color('palette', { foreground: 1 }),
      color('truecolor', { foreground: '#123456', dim: true }),
      color('inverse', { foreground: 2, background: 4, inverse: true })
    ] },
    'cora-review': { kind: 'response', text: 'The review is complete.', available: true },
    'scratch-agent': { kind: 'output', text: 'Choose the next step.', available: true }
  } });
  const overlay = await enterScreensaver(page);
  const output = overlay.getByRole('article', { name: 'Cora primary' }).getByLabel('Live output');
  const response = overlay.getByLabel('Latest response').first();
  await expect(output).toHaveText('recent\nmore\nplain\npalette\ntruecolor\ninverse\n<img data-tail-test onerror="window.tailMarkupRan=true">');
  const sizes = await Promise.all([output, response].map(locator => locator.evaluate(element => Number.parseFloat(getComputedStyle(element).fontSize))));
  expect(sizes[0]).toBeLessThan(sizes[1]!);
  // resolve theme colors through the same document that supplies the terminal palette
  const palette = await overlay.evaluate(element => {
    const probe = document.createElement('span');
    element.append(probe);
    const colors = Object.fromEntries(['red', 'green', 'blue'].map(token => {
      probe.style.color = `var(--${token})`;
      return [token, getComputedStyle(probe).color];
    }));
    probe.remove();
    return colors;
  });
  await expect(output.getByText('palette', { exact: true })).toHaveCSS('color', palette.red!);
  await expect(output.getByText('truecolor', { exact: true })).toHaveCSS('color', 'rgb(18, 52, 86)');
  await expect(output.getByText('truecolor', { exact: true })).toHaveCSS('opacity', '0.65');
  await expect(output.getByText('inverse', { exact: true })).toHaveCSS('color', palette.blue!);
  await expect(output.getByText('inverse', { exact: true })).toHaveCSS('background-color', palette.green!);
  await expect(output.locator('img[data-tail-test]')).toHaveCount(0);
  expect(await page.evaluate(() => (window as typeof window & { tailMarkupRan?: boolean }).tailMarkupRan)).toBeUndefined();

  harness.previews.set('cora-primary', { kind: 'output', text: 'invalid style', available: true, colors: [{ from: 0, to: 7, foreground: 1 }, { from: 4, to: 9, foreground: 2 }] });
  await expect(output).toHaveText('invalid style', { timeout: 7_000 });
  await expect(output.locator('span')).toHaveCount(0);
  harness.previews.set('cora-primary', { kind: 'output', text: 'fresh green', available: true, colors: [{ from: 6, to: 11, foreground: 2 }] });
  await expect(output).toHaveText('fresh green', { timeout: 7_000 });
  await expect(output.getByText('green', { exact: true })).toHaveCSS('color', palette.green!);
});

// keep the most recent response lines visible and remove only a repeated workspace suffix
test('conversation names are distinct and long answers show their newest lines', async ({ page }) => {
  const dashboard = dashboardFixture();
  const [primary, review] = dashboard.agents as (AgentFixture & { structured: NonNullable<AgentFixture['structured']> & { conversationName?: string } })[];
  primary!.displayLabel = 'Cora primary | notes | cora';
  primary!.home = '/workspaces/cora';
  review!.structured.conversationName = 'Review | Cora';
  const text = ['Beginning of response', ...Array.from({ length: 20 }, (_, row) => `Detail ${row + 1}`), 'End of response'].join('\n');
  await openScreensaverDashboard(page, { dashboard, previews: {
    'cora-primary': { kind: 'output', text: 'fresh output', available: true },
    'cora-review': { kind: 'response', text, available: true }
  } });
  const overlay = await enterScreensaver(page);
  const heading = overlay.getByRole('heading', { name: 'Cora primary | notes', exact: true });
  await expect(heading).toBeVisible();
  await expect(overlay.getByText('Cora primary | notes | cora', { exact: true })).toHaveCount(0);
  await expect(overlay.getByRole('heading', { name: 'Review | Cora', exact: true })).toBeVisible();
  const tail = overlay.getByLabel('Live output');
  await expect(tail).toHaveText('fresh output');
  expect(await heading.evaluate(element => getComputedStyle(element).fontFamily)).not.toBe(await tail.evaluate(element => getComputedStyle(element).fontFamily));
  expect(await tail.evaluate(element => Number.parseFloat(getComputedStyle(element).fontSize))).toBeLessThan(10);

  const answer = overlay.getByRole('article', { name: 'Review | Cora' }).getByLabel('Latest response');
  await expect(answer).toHaveText(text);
  // inspect glyph positions rather than treating offscreen text as visible
  const edges = await answer.evaluate(element => {
    const text = element.firstChild!;
    const bounds = element.parentElement!.getBoundingClientRect();
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 1);
    const first = range.getBoundingClientRect();
    range.setStart(text, text.textContent!.length - 1);
    range.setEnd(text, text.textContent!.length);
    const last = range.getBoundingClientRect();
    return { beginningClipped: first.bottom < bounds.top, endingVisible: last.top >= bounds.top && last.bottom <= bounds.bottom + 1 };
  });
  expect(edges).toEqual({ beginningClipped: true, endingVisible: true });
});

// verify actual palette colors and right alignment rather than class names alone
test('workspace and stack statuses use console colors on two right-aligned lines', async ({ page }) => {
  const harness = await openScreensaverDashboard(page);
  const overlay = await enterScreensaver(page);
  const cora = overlay.getByRole('region', { name: 'Cora workspace' });
  const workspaceState = cora.locator('.screensaver-workspace-state');
  const stackState = cora.locator('.screensaver-stack-status');
  // resolve theme tokens through the browser so either color theme can run these assertions
  const palette = await overlay.evaluate(element => {
    const probe = document.createElement('span');
    probe.hidden = true;
    element.append(probe);
    // normalize each theme color to Chromium's computed color syntax
    const colors = Object.fromEntries(['peach', 'red', 'yellow', 'green', 'subtext-1'].map(token => {
      probe.style.color = `var(--${token})`;
      return [token, getComputedStyle(probe).color];
    }));
    probe.remove();
    return colors;
  });
  await expect(workspaceState).toHaveText('Working');
  await expect(workspaceState).toHaveCSS('color', palette.peach!);
  await expect(overlay.getByRole('region', { name: 'Scratch workspace' }).locator('.screensaver-workspace-state')).toHaveCSS('color', palette.red!);
  await expect(overlay.getByRole('region', { name: 'Terminal only workspace' }).locator('.screensaver-workspace-state')).toHaveCSS('color', palette['subtext-1']!);
  await expect(stackState).toHaveText('Stack: 1 of 2 running');
  await expect(stackState).toHaveCSS('color', palette.yellow!);
  const workspaceBox = (await workspaceState.boundingBox())!;
  const stackBox = (await stackState.boundingBox())!;
  expect(stackBox.y).toBeGreaterThanOrEqual(workspaceBox.y + workspaceBox.height);
  expect(stackBox.x + stackBox.width).toBeCloseTo(workspaceBox.x + workspaceBox.width);

  await expect.poll(() => dashboardSocketReady(page)).toBe(true);
  const worktree = (harness.dashboard.projects as { worktrees: { stack?: ProjectStack }[] }[])[0]!.worktrees[0]!;
  // change stack health through the live dashboard, including a stale healthy tunnel after an exit
  const changes: { stack: ProjectStack; label: string; color: string }[] = [
    { stack: { actions: ['start'], running: true }, label: 'Running', color: 'green' },
    { stack: { tunnel: true, processes: [{ name: 'web', state: 'exited', exitCode: 1 }] }, label: 'Exited', color: 'red' },
    { stack: { operation: 'restart' }, label: 'Restarting', color: 'yellow' }
  ];
  // keep the same card mounted while each newer status arrives
  for (const [index, next] of changes.entries()) {
    worktree.stack = next.stack;
    harness.dashboard.generation = index + 2;
    await emitDashboard(page, harness.dashboard);
    await expect(stackState).toHaveText(`Stack: ${next.label}`);
    await expect(stackState).toHaveCSS('color', palette[next.color]!);
  }
});

// keep cards wide on laptops and cap the desktop layout at two columns
test('cards stack on laptops and use at most two columns on wide screens', async ({ page }) => {
  await openScreensaverDashboard(page, { viewport: { width: 1440, height: 900 } });
  const overlay = await enterScreensaver(page);
  const cards = overlay.locator('.screensaver-workspace');
  await expect(cards).toHaveCount(4);
  const first = (await cards.nth(0).boundingBox())!;
  const second = (await cards.nth(1).boundingBox())!;
  expect(first.width).toBeGreaterThan(1300);
  expect(second.x).toBe(first.x);
  expect(second.y).toBeGreaterThan(first.y);

  await page.setViewportSize({ width: 2560, height: 1000 });
  const left = (await cards.nth(0).boundingBox())!;
  const right = (await cards.nth(1).boundingBox())!;
  const nextRow = (await cards.nth(2).boundingBox())!;
  expect(left.width).toBeGreaterThan(1100);
  expect(right.x).toBeGreaterThan(left.x);
  expect(right.y).toBe(left.y);
  expect(nextRow.x).toBe(left.x);
  expect(nextRow.y).toBeGreaterThan(left.y);
});

// server key tables remap manual entry without a parallel browser preference
test('the remapped hotkey replaces ctrl+l and still enters screensaver', async ({ page }) => {
  const dashboard = { ...dashboardFixture(), keys: { root: { 'C-l': null, 'C-S-l': 'screensaver' } } };
  await openScreensaverDashboard(page, { dashboard });
  await page.keyboard.press('Control+l');
  await expect(page.getByRole('dialog', { name: 'Screensaver' })).toHaveCount(0);
  await enterScreensaver(page, 'Control+Shift+l');
});

// command discovery runs the same guarded action after closing its own modal
test('the command palette starts screensaver when the feature is enabled', async ({ page }) => {
  await openScreensaverDashboard(page);
  await page.keyboard.press('Control+b');
  await page.keyboard.press(':');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await expect(palette).toBeVisible();
  await page.keyboard.type('start screensaver');
  await page.keyboard.press('Enter');
  await expect(palette).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: 'Screensaver' })).toBeVisible();
});

// each dismissal path must consume its event and preserve console selection
for (const dismissal of ['keyboard', 'click', 'mousemove'] as const) {
  test(`${dismissal} dismisses the passive overview without navigating or leaking input`, async ({ page }) => {
    await openScreensaverDashboard(page);
    const selected = page.getByRole('tab', { selected: true });
    const selectedName = await selected.getAttribute('aria-label');
    const overlay = await enterScreensaver(page);

    // trigger the requested dismissal independently
    if (dismissal === 'keyboard') await page.keyboard.press('Shift+ArrowRight');
    else if (dismissal === 'click') await overlay.getByRole('article', { name: 'Cora primary' }).click();
    else {
      const bounds = await overlay.boundingBox();
      // require real geometry before emitting movement
      if (bounds === null) throw new Error('screensaver overlay has no geometry');
      await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    }

    await expect(overlay).toHaveCount(0);
    await expect(page.getByRole('tab', { selected: true })).toHaveAttribute('aria-label', selectedName!);
    await expect(page.getByRole('textbox', { name: 'Prompt' })).toHaveValue('');
  });
}

// mutable preview replies exercise active-only live replacement without workspace remounts
test('live polling switches between working output, completed response and unavailable content', async ({ page }) => {
  const harness = await openScreensaverDashboard(page);
  const overlay = await enterScreensaver(page);
  const primary = overlay.getByRole('article', { name: 'Cora primary' });
  await expect(primary.getByLabel('Live output')).toHaveText('one\ntwo\nthree\nfour\nfive\nsix\nseven');
  await expect(primary.getByLabel('Live output')).not.toContainText('zero');

  const completed = structuredClone(harness.dashboard) as { generation: number; agents: AgentFixture[] };
  const completedAgent = completed.agents.find(candidate => candidate.id === 'cora-primary');
  // require the exact agent before changing its turn state
  if (completedAgent === undefined || completedAgent.structured === undefined) throw new Error('working agent fixture is missing');
  completed.generation += 1;
  completedAgent.attention = 'finished';
  completedAgent.structured.revision += 1;
  harness.dashboard = completed;
  harness.previews.set('cora-primary', { kind: 'response', text: 'Fresh completed answer.', available: true });
  await expect.poll(() => dashboardSocketReady(page)).toBe(true);
  await emitDashboard(page, completed);
  await expect(primary.getByLabel('Latest response')).toHaveText('Fresh completed answer.', { timeout: 5_000 });
  await expect(primary.getByLabel('Live output')).toHaveCount(0);

  harness.previews.set('cora-primary', { kind: 'response', text: '', available: false });
  await expect(primary).toContainText(/unavailable|no .*available/iu, { timeout: 7_000 });
  const readsAtDismissal = harness.previewReads.get('cora-primary') ?? 0;
  await page.keyboard.press('Escape');
  await page.waitForTimeout(1_500);
  expect(harness.previewReads.get('cora-primary') ?? 0).toBe(readsAtDismissal);
});

// the same agent can change conversations without changing the card's identity
test('never retains the prior conversation response after the agent switches', async ({ page }) => {
  const harness = await openScreensaverDashboard(page);
  const overlay = await enterScreensaver(page);
  const review = overlay.getByRole('article', { name: 'Cora review' });
  await expect(review.getByLabel('Latest response')).toHaveText('The review is complete.');
  const snapshot = structuredClone(harness.dashboard) as { generation: number; agents: AgentFixture[] };
  const agent = snapshot.agents.find(candidate => candidate.id === 'cora-review')!;
  await expect.poll(() => dashboardSocketReady(page)).toBe(true);
  // replace the conversation while retaining the same agent key
  agent.conversationId = 'new-conversation';
  agent.previewIdentity = 'cora-review:new-conversation';
  snapshot.generation += 1;
  harness.dashboard = snapshot;
  harness.previews.set('cora-review', { kind: 'response', text: '', available: false });
  await emitDashboard(page, snapshot);
  await expect(review).toHaveText(/No response available/u);
  await expect(review).not.toContainText('The review is complete.');

  // publish the new conversation's own response on its next revision
  agent.structured!.revision += 1;
  snapshot.generation += 1;
  harness.previews.set('cora-review', { kind: 'response', text: 'Answer from the new conversation.', available: true });
  await emitDashboard(page, snapshot);
  await expect(review.getByLabel('Latest response')).toHaveText('Answer from the new conversation.');
});

// require matching response provenance and keep slow sibling reads alive
test('rejects a mismatched preview without restarting an unchanged card', async ({ page }) => {
  const harness = await openScreensaverDashboard(page);
  let release = () => {};
  const stalled = new Promise<void>(resolve => { release = resolve; });
  // hold the first card while the sibling's preview and dashboard advance
  harness.beforePreview = async id => { if (id === 'cora-primary') await stalled; };
  harness.previews.set('cora-review', { kind: 'response', text: 'Another conversation', available: true, identity: 'cora-review:next' });
  const overlay = await enterScreensaver(page);
  const review = overlay.getByRole('article', { name: 'Cora review' });
  await expect(review).toContainText('No response available');
  await expect(review).not.toContainText('Another conversation');
  await expect.poll(() => harness.previewReads.get('cora-primary') ?? 0).toBe(1);

  const dashboard = structuredClone(harness.dashboard) as { generation: number; agents: AgentFixture[] };
  dashboard.generation += 1;
  dashboard.agents.find(candidate => candidate.id === 'cora-review')!.previewIdentity = 'cora-review:next';
  harness.dashboard = dashboard;
  await expect.poll(() => dashboardSocketReady(page)).toBe(true);
  await emitDashboard(page, dashboard);
  await expect(review.getByLabel('Latest response')).toHaveText('Another conversation');
  expect(harness.previewReads.get('cora-primary')).toBe(1);
  release();
  await expect(overlay.getByRole('article', { name: 'Cora primary' }).getByLabel('Live output')).toContainText('seven');
});

// ownership loss on a preview request must go through the normal control screen
test('hands off to Take control when a current preview loses its reservation', async ({ page }) => {
  const harness = await openScreensaverDashboard(page);
  harness.beforePreview = async () => {
    harness.sessionActive = false;
    return 423;
  };
  await page.keyboard.press('Control+l');
  await expect(page.getByRole('button', { name: 'Take control' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Screensaver' })).toHaveCount(0);
});

// browser-only inactivity must ignore preview refreshes but reset on operator activity
test('automatic entry follows operator inactivity and restarts after dismissal', async ({ page }) => {
  // pause browser time so a busy host cannot skip either side of the idle deadline
  const start = Date.parse('2026-11-18T12:00:00.000Z');
  await page.clock.install({ time: start });
  await page.clock.pauseAt(start + 5_000);
  // use an accelerated browser-only interval; server validation owns whole minutes
  const dashboard = dashboardFixture({ enabled: true, idleMinutes: 0.01 });
  const harness = await openScreensaverDashboard(page, { dashboard });
  const overlay = page.getByRole('dialog', { name: 'Screensaver' });
  await page.clock.runFor(400);
  await page.evaluate(() => window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 100, clientY: 100 })));
  await page.clock.runFor(350);
  harness.previews.set('cora-primary', { kind: 'output', text: 'agent activity does not reset idle', available: true });
  await page.clock.runFor(249);
  await expect(overlay).toHaveCount(0);
  await page.clock.runFor(1);
  await expect(overlay).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(overlay).toHaveCount(0);
  await page.clock.runFor(599);
  await expect(overlay).toHaveCount(0);
  await page.clock.runFor(1);
  await expect(overlay).toBeVisible();
});

// a durable restart replaces the passive cover and yields every resource it owned
test('a server restart suppresses screensaver and restores focus and manual entry after recovery', async ({ page }) => {
  const harness = await openScreensaverDashboard(page);
  const prompt = page.getByRole('textbox', { name: 'Prompt' });
  await prompt.focus();
  const overlay = await enterScreensaver(page);
  await expect.poll(() => harness.previewReads.get('cora-primary') ?? 0).toBeGreaterThan(0);

  // publish the same durable operation that owns the production fullscreen loader
  harness.settingsStatus = {
    pending: true,
    targets: ['rac'],
    effective: 'unknown',
    restartAvailable: true,
    operation: { id: 'screensaver-restart', state: 'running', phase: 'Restarting fixture', restart: { state: 'restarting', recoveryDeadline: Date.now() + 60_000 } }
  };
  const readsBeforeRestart = harness.settingsStatusReads;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(() => harness.settingsStatusReads).toBeGreaterThan(readsBeforeRestart);
  const loader = page.getByRole('alert', { name: 'Restarting server', exact: true });
  await expect(loader).toBeVisible();
  await expect(overlay).toHaveCount(0);
  await expect(loader).toBeFocused();
  expect(await page.locator('#root').evaluate(element => (element as HTMLElement).inert)).toBe(true);

  // no preview polling or shortcut entry survives under the higher-priority cover
  const readsAtRestart = harness.previewReads.get('cora-primary') ?? 0;
  await page.keyboard.press('Control+l');
  await page.waitForTimeout(1_200);
  await expect(page.getByRole('dialog', { name: 'Screensaver' })).toHaveCount(0);
  expect(harness.previewReads.get('cora-primary') ?? 0).toBe(readsAtRestart);

  const beforeRestoration = harness.mutations.length;
  const completed = structuredClone(harness.dashboard) as { generation: number; agents: AgentFixture[] };
  completed.generation += 1;
  const selected = completed.agents.find(agent => agent.id === 'cora-primary')!;
  selected.attention = 'finished';
  selected.unread = true;
  selected.completionId = 'completed-under-restart';
  selected.notificationCursor = primaryCursor(1);
  harness.dashboard = completed;
  await expect.poll(() => dashboardSocketReady(page)).toBe(true);
  await emitDashboard(page, completed);

  // a fresh settled status releases inert and restores the pre-screensaver focus
  harness.settingsStatus = {
    pending: false,
    targets: [],
    effective: 'known',
    restartAvailable: true,
    operation: { id: 'screensaver-restart', state: 'complete', phase: 'Restart complete', restart: { state: 'restarted', recoveryDeadline: Date.now() } }
  };
  const readsBeforeRecovery = harness.settingsStatusReads;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(() => harness.settingsStatusReads).toBeGreaterThan(readsBeforeRecovery);
  await expect(loader).toHaveCount(0);
  expect(await page.locator('#root').evaluate(element => (element as HTMLElement).inert)).toBe(false);
  await expect(prompt).toBeFocused();
  await expect(page.getByRole('tab', { selected: true })).toHaveAttribute('aria-label', /Prompt done — Unread/u);
  expect(harness.mutations).toHaveLength(beforeRestoration);
  // even an explicit programmatic focus change carries no operator intent
  await page.getByRole('tab', { selected: true }).focus();
  await prompt.focus();
  expect(harness.mutations).toHaveLength(beforeRestoration);
  // trusted focus after restoration acknowledges the issued completion
  await prompt.blur();
  await prompt.click();
  await expect.poll(() => harness.mutations.slice(beforeRestoration)).toContain('POST /api/agents/cora-primary/notifications/dismiss');
  await expect.poll(() => harness.dismissals).toEqual([
    { protocolVersion: 2, cursor: selected.notificationCursor, completionId: selected.completionId, includeFrontier: true }
  ]);
  await expect(page.getByRole('tab', { selected: true })).toHaveAttribute('aria-label', /Prompt done$/u);
  await enterScreensaver(page);
});

// a warm tmux outage must take input and pause the old dashboard's preview scheduler
test('tmux recovery takes over active screensaver and restarts the idle interval', async ({ page }) => {
  const start = Date.parse('2026-11-21T12:00:00Z');
  await page.clock.install({ time: start });
  await page.clock.pauseAt(start + 5_000);
  const harness = await openScreensaverDashboard(page, { dashboard: dashboardFixture({ enabled: true, idleMinutes: 0.01 }) });
  // let the mocked dashboard socket's zero-delay open run on the paused clock
  await expect.poll(async () => { await page.clock.runFor(1); return dashboardSocketReady(page); }).toBe(true);
  const overlay = await enterScreensaver(page);
  await expect(overlay.getByLabel('Live output').first()).toBeVisible();
  await emitDashboard(page, { ...harness.dashboard, generation: 2, tmuxOutage: { unavailableSockets: 1, since: '2026-11-21T12:00:01Z' } });
  const recovery = page.getByRole('dialog', { name: 'Console recovery' });
  await expect(recovery).toBeVisible();
  await expect(overlay).toHaveCount(0);
  const reads = harness.previewReads.get('cora-primary');
  await page.clock.runFor(1_200);
  expect(harness.previewReads.get('cora-primary')).toBe(reads);

  // the first recovery key can retry instead of being consumed as a saver dismissal
  harness.dashboard = { ...harness.dashboard, generation: 3 };
  await recovery.getByRole('button', { name: 'Retry dashboard' }).focus();
  await page.keyboard.press('Enter');
  await expect(recovery).toHaveCount(0);
  await page.clock.runFor(599);
  await expect(overlay).toHaveCount(0);
  await page.clock.runFor(1);
  await expect(overlay).toBeVisible();
});

// completions arriving under the passive cover remain unread through focus restoration
test('entry and dismissal never acknowledge a completion that arrives underneath screensaver', async ({ page }) => {
  const dashboard = dashboardFixture();
  const primary = (dashboard.agents as AgentFixture[]).find(candidate => candidate.id === 'cora-primary')!;
  const beforeCover = { completionId: 'completion-before-screensaver', notificationCursor: primaryCursor(1) };
  // start with an issued unread turn so the uncovered positive has a real frontier
  Object.assign(primary, beforeCover, { attention: 'finished', unread: true });
  const harness = await openScreensaverDashboard(page, { dashboard });
  const prompt = page.getByRole('textbox', { name: 'Prompt' });
  await prompt.focus();
  expect(harness.mutations).toEqual([]);
  await prompt.blur();
  await prompt.click();
  await expect.poll(() => harness.mutations.filter(entry => entry.includes('/notifications/dismiss')).length).toBe(1);
  const firstReceipt = { protocolVersion: 2, cursor: beforeCover.notificationCursor, completionId: beforeCover.completionId, includeFrontier: true };
  expect(harness.dismissals).toEqual([firstReceipt]);
  await expect(page.getByRole('tab', { selected: true })).toHaveAttribute('aria-label', /Prompt done$/u);
  const mutationsBeforeEntry = [...harness.mutations];
  await enterScreensaver(page);

  const completed = structuredClone(harness.dashboard) as { generation: number; agents: AgentFixture[] };
  const completedAgent = completed.agents.find(candidate => candidate.id === 'cora-primary');
  // require the selected agent before publishing its completed turn
  if (completedAgent === undefined || completedAgent.structured === undefined) throw new Error('selected agent fixture is missing');
  // a focused document under the passive cover must not dismiss a new question either
  await expect.poll(() => dashboardSocketReady(page)).toBe(true);
  const questioned = { ...completed, generation: completed.generation + 1, agents: completed.agents.map(agent => agent.id === 'cora-primary'
    ? { ...agent, attention: 'question', completionId: undefined, notificationCursor: primaryCursor(2) } : agent) };
  harness.dashboard = questioned;
  await emitDashboard(page, questioned);
  await expect(page.getByRole('article', { name: 'Cora primary' })).toContainText('Needs answer');
  expect(harness.mutations).toEqual(mutationsBeforeEntry);
  completed.generation += 2;
  completedAgent.attention = 'finished';
  completedAgent.unread = true;
  completedAgent.completionId = 'completion-under-screensaver';
  completedAgent.notificationCursor = primaryCursor(3);
  completedAgent.structured.revision += 1;
  harness.dashboard = completed;
  harness.previews.set('cora-primary', { kind: 'response', text: 'Completed under cover.', available: true });
  await expect.poll(() => dashboardSocketReady(page)).toBe(true);
  await emitDashboard(page, completed);
  await expect(page.getByRole('dialog', { name: 'Screensaver' }).getByRole('article', { name: 'Cora primary' })).toContainText('Done');
  expect(harness.mutations).toEqual(mutationsBeforeEntry);

  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Screensaver' })).toHaveCount(0);
  await expect(page.getByRole('tab', { selected: true })).toHaveAttribute('aria-label', /Prompt done — Unread/u);
  await expect(prompt).toBeFocused();
  expect(harness.mutations).toEqual(mutationsBeforeEntry);
  // only a fresh operator focus acknowledges the turn issued under the cover
  await prompt.blur();
  await prompt.click();
  await expect.poll(() => harness.dismissals).toEqual([firstReceipt,
    { protocolVersion: 2, cursor: completedAgent.notificationCursor, completionId: completedAgent.completionId, includeFrontier: true }
  ]);
  await expect(page.getByRole('tab', { selected: true })).toHaveAttribute('aria-label', /Prompt done$/u);
});

// phone evidence guards responsive overflow without weakening desktop assertions
test('phone layout keeps all workspace and agent summaries reachable', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-11-18T12:00:00.000Z') });
  const harness = await openScreensaverDashboard(page, { viewport: { width: 390, height: 700 } });
  const prefix = 'wrapping row '.repeat(400);
  harness.previews.set('cora-primary', { kind: 'output', text: prefix + 'NEWEST', available: true, colors: [{ from: prefix.length, to: prefix.length + 6, foreground: 2 }] });
  const overlay = await enterScreensaver(page);
  await expect(overlay.getByRole('article', { name: 'Cora primary' })).toBeVisible();
  await expect(overlay.getByRole('article', { name: 'Cora review' })).toBeVisible();
  await expect(overlay.getByRole('article', { name: 'Scratch helper' })).toBeVisible();
  const tail = overlay.getByLabel('Live output').filter({ hasText: 'NEWEST' });
  await expect(tail).toBeVisible();
  expect(await tail.evaluate(element => {
    const clip = element.parentElement!.getBoundingClientRect();
    const newest = document.createRange();
    const text = element.lastChild!;
    newest.selectNodeContents(text);
    const suffix = [...newest.getClientRects()].at(-1)!;
    return clip.height <= 7 * parseFloat(getComputedStyle(element).lineHeight) + 1 && suffix.bottom <= clip.bottom + 1 && suffix.top >= clip.top - 1;
  })).toBe(true);
  const overflow = await overlay.evaluate(element => element.scrollWidth - element.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  const boxes = await overlay.locator('.screensaver-workspace').evaluateAll(elements => elements.map(element => element.getBoundingClientRect().toJSON()));
  // each phone card starts after the prior card's full height
  for (let index = 1; index < boxes.length; index += 1) expect(boxes[index]!.y).toBeGreaterThanOrEqual(boxes[index - 1]!.y + boxes[index - 1]!.height);
  const grid = overlay.locator('.screensaver-grid');
  await expect.poll(() => grid.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
  expect(await grid.evaluate(element => element.scrollTop)).toBe(0);
  await page.clock.fastForward(10_000);
  expect(await grid.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
});
