import { expect, test, type Page } from '@playwright/test';
import { dashboardSocketReady, emitDashboard, installDashboardSocket } from './dashboard-socket-fixture';

// separate display metadata from opaque analytics keys
const worktreeA = 'W'.repeat(43);
const worktreeB = 'X'.repeat(43);
const agentA = 'Y'.repeat(43);
const agentB = 'Z'.repeat(43);
const secret = 'Sentinel custom label';
const rawWorktreeA = 'repo:/checkout/alpha';
const rawWorktreeB = 'repo:/checkout/bravo';
const rawAgentA = 'native:alpha-agent';
const rawAgentB = 'native:bravo-agent';

// provide two similar agents and their distinct dashboard contexts
function dashboard(generation = 1) {
  return {
    generation, analytics: true as const,
    agents: [
      { id: rawAgentA, analyticsScopeId: agentA, home: '/checkout/alpha', title: 'Ready', panel: 'terminal', kind: 'codex', worktreeId: rawWorktreeA, placeId: rawWorktreeA, projectId: 'repo', newTaskConfigured: true, queuedPromptCount: 0 },
      { id: rawAgentB, analyticsScopeId: agentB, home: '/checkout/bravo', title: 'Ready', panel: 'terminal', kind: 'codex', worktreeId: rawWorktreeB, placeId: rawWorktreeB, projectId: 'repo', queuedPromptCount: 0 },
    ],
    projects: [{ id: 'repo', label: 'Repo', available: true, manageWorktrees: true, worktrees: [
      { id: rawWorktreeA, analyticsScopeId: worktreeA, projectId: 'repo', label: 'Alpha', path: '/checkout/alpha', available: true, pinned: true, order: 0, main: false, detached: false, locked: false },
      { id: rawWorktreeB, analyticsScopeId: worktreeB, projectId: 'repo', label: secret, path: '/checkout/bravo', available: true, pinned: true, order: 1, main: false, detached: false, locked: false },
    ] }],
  };
}

// expose exact lifecycle counts and an unsupported terminal category
const values = (prompts: number) => ({
  prompts: { value: prompts, quality: 'observed', samples: prompts },
  queuedPrompts: { value: 3, quality: 'observed', samples: 3 },
  pendingPrompts: { value: 2, quality: 'observed', samples: 2 },
  pendingQuestions: { value: 1, quality: 'partial', samples: 1 },
  dismissedQuestions: { value: 1, quality: 'observed', samples: 1 },
  unansweredQuestions: { value: null, quality: 'unavailable', samples: 0 },
  tools: { value: 0, quality: 'observed', samples: 0 },
  humanResponseMs: { value: null, quality: 'unavailable', samples: 0 },
  firstResponseMs: { value: 1_800, quality: 'partial', samples: 3, p50: 1_000, p90: 5_000, approximate: true },
  turnDurationMs: { value: 12_000, quality: 'observed', samples: 4, p50: 10_000, p90: 20_000 },
  nativeUnavailable: { value: 99, quality: 'unavailable', samples: 0 },
  timingUnavailable: { value: 98, quality: 'observed', samples: 1 },
});

// build a response keyed to the request instead of the active dashboard selection
function summary(url: URL) {
  const from = url.searchParams.get('from')!;
  const to = url.searchParams.get('to')!;
  const kind = url.searchParams.get('group');
  const requested = url.searchParams.get(kind ?? '');
  const ids = kind === 'worktree' ? [worktreeA, worktreeB] : kind === 'agent' ? [agentA, agentB] : [];
  const sortedIds = url.searchParams.get('direction') === 'desc' ? [...ids].reverse() : ids;
  const scoped = sortedIds.filter(id => requested === null || requested === id);
  const prompts = requested === worktreeA || requested === agentA ? 1 : requested === worktreeB || requested === agentB ? 4 : 5;
  return {
    version: 1,
    collectionStartedAt: Date.parse(from),
    window: { from: Date.parse(from), to: Date.parse(to), detailFrom: Date.now() - 89 * 86_400_000, summaryFrom: Date.now() - 364 * 86_400_000, timezone: 'UTC' },
    status: 'partial', reasons: ['coverage-gap'], retention: { detailDays: 90, summaryDays: 365 },
    totals: values(prompts), days: [{ day: from, metrics: values(prompts) }],
    rows: scoped.map(id => ({ id, label: secret, metrics: values(id === worktreeA || id === agentA ? 1 : 4) })),
    scopes: { worktrees: [worktreeA, worktreeB].map(id => ({ id, label: secret })), agents: [agentA, agentB].map(id => ({ id, label: secret })) },
    ...(url.searchParams.get('kind') === 'pi' && !url.searchParams.has('cursor') ? { nextCursor: 'fixture-next-page' } : {}),
  };
}

// route existing browser session and read endpoints without sending real prompts
async function mount(page: Page, initial = dashboard()) {
  let payload = initial;
  const analyticsRequests: URL[] = [];
  const analyticsMethods: string[] = [];
  const mutationPaths: string[] = [];
  let responseStatus = 200;
  let staleCursor = false;
  let holdKind: { key: string; ready: Promise<void>; release: () => void } | undefined;
  let finishTask: (() => void) | undefined;
  const taskWait = new Promise<void>(resolve => { finishTask = resolve; });
  await installDashboardSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = decodeURIComponent(url.pathname);
    // preserve the regular console session and push subscription lease fixtures
    if (path === '/api/auth/session') return route.fulfill({ json: { active: true, csrfToken: 'csrf-token', deviceName: 'Test device' } });
    // send one authoritative generation at a time
    if (path === '/api/dashboard') return route.fulfill({ json: payload });
    // enable test-controlled live inventory changes
    if (path === '/api/dashboard/ticket') return route.fulfill({ json: { ticket: 'dashboard-ticket' } });
    // keep the synthetic analytics server observable
    if (path.startsWith('/api/analytics/')) {
      analyticsRequests.push(url);
      analyticsMethods.push(request.method());
      // allow a filter result to arrive after its successor
      if (url.searchParams.get('kind') === holdKind?.key) await holdKind?.ready;
      // reject a stale pagination cursor once
      if (url.searchParams.has('cursor') && staleCursor) {
        staleCursor = false;
        return route.fulfill({ status: 400, json: { error: 'stale cursor' } });
      }
      // permit explicit unauthorized and unavailable tests
      if (responseStatus !== 200) return route.fulfill({ status: responseStatus, json: {} });
      // preserve only the requested entity's projected detail
      if (path.endsWith('/details')) {
        const first = url.searchParams.get('worktree') === worktreeA || url.searchParams.get('agent') === agentA;
        return route.fulfill({ json: { version: 1, status: 'ready', reasons: [], generation: 1, events: [
          { id: 'event-1', metric: 'prompts', value: first ? 1 : 4, at: Date.now(), worktree: first ? worktreeA : worktreeB, agent: first ? agentA : agentB },
          { id: 'internal-marker', metric: 'timingUnavailable', value: 98, at: Date.now() },
        ] } });
      }
      return route.fulfill({ json: summary(url) });
    }
    // simulate a handoff that retains the selected worktree while its agent is absent
    if (path === `/api/agents/${rawAgentA}/new-task`) {
      // allow the configured power-menu entry
      if (request.method() === 'GET') return route.fulfill({ json: { enabled: true } });
      mutationPaths.push(path);
      await taskWait;
      return route.fulfill({ status: 202, body: '' });
    }
    // infrastructure reads do not model an analytics mutation
    if (path === '/api/push/public-key') return route.fulfill({ json: {} });
    // panes remain mounted behind the dialog
    if (path === '/api/panes/ticket') return route.fulfill({ json: { ticket: 'pane-ticket' } });
    // keep secondary reads inert
    if (path.endsWith('/saved-prompts')) return route.fulfill({ json: { prompts: [] } });
    // preserve workspace menu shape
    if (path.endsWith('/panes')) return route.fulfill({ json: { panes: [] } });
    // ordinary shell bootstrap and deliberate workspace selection have their own receipts
    if (path === '/api/console/theme' || path === '/api/push/receipts' || path.endsWith('/notifications/dismiss')) return route.fulfill({ status: 204, body: '' });
    // notify the test of any unexpected mutation
    if (request.method() !== 'GET') mutationPaths.push(path);
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/');
  return {
    analyticsRequests, analyticsMethods, mutationPaths,
    // send discovery updates without starting a real socket
    publish: async (next: typeof initial) => { payload = next; await expect.poll(() => dashboardSocketReady(page)).toBe(true); await emitDashboard(page, next); },
    // toggle isolated read failure
    status: (status: number) => { responseStatus = status; },
    // simulate a stale cursor without altering scope
    expireCursor: () => { staleCursor = true; },
    // delay one filter result
    hold: (key: string) => {
      let release!: () => void;
      const ready = new Promise<void>(resolve => { release = resolve; });
      holdKind = { key, ready, release };
      return release;
    },
    // unblock the synthetic handoff
    finishTask: () => finishTask?.(),
  };
}

// identify only the selected workspace toolbar
const toolbar = (page: Page) => page.getByRole('region', { name: 'Workspace toolbar' }).getByRole('button', { name: 'More options' });
// identify the single modal stats screen
const dialog = (page: Page) => page.getByRole('dialog', { name: 'Analytics' });

// preserve live control state while navigating exact metrics
test('opens global, worktree and agent analytics without leaking display names', async ({ page }) => {
  const harness = await mount(page);
  const bravo = page.getByRole('tab', { name: new RegExp(secret, 'u') });
  await bravo.click();
  await expect(bravo).toHaveAttribute('aria-selected', 'true');
  await toolbar(page).click();
  await page.getByRole('button', { name: 'View worktree analytics' }).click();
  await expect(dialog(page).getByRole('tab', { name: 'Worktrees' })).toHaveAttribute('aria-selected', 'true');
  await expect(dialog(page).getByRole('combobox', { name: 'Worktree', exact: true })).toHaveValue(worktreeB);
  await expect(dialog(page).getByRole('rowheader', { name: `Worktree ${worktreeB.slice(0, 10)}` })).toBeVisible();
  await expect(dialog(page).getByRole('rowheader', { name: `Worktree ${worktreeA.slice(0, 10)}` })).toHaveCount(0);
  await dialog(page).getByRole('button', { name: 'View observations' }).click();
  const detail = dialog(page).getByRole('region', { name: 'Observation details table' });
  await expect(detail).toContainText(`Agent ${agentB.slice(0, 10)}`);
  await expect(detail).not.toContainText(`Agent ${agentA.slice(0, 10)}`);
  await expect(detail.getByRole('row')).toHaveCount(2);
  await expect(dialog(page)).not.toContainText(secret);
  await expect(dialog(page)).not.toContainText('/checkout');
  expect(harness.analyticsRequests.at(-1)?.searchParams.get('worktree')).toBe(worktreeB);
  // modal shortcuts must not switch the current workspace
  await page.keyboard.press('Shift+ArrowLeft');
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  await expect(toolbar(page)).toBeFocused();
  await expect(bravo).toHaveAttribute('aria-selected', 'true');
  await toolbar(page).click();
  await page.getByRole('button', { name: 'View agent analytics' }).click();
  await expect(dialog(page).getByRole('tab', { name: 'Agents' })).toHaveAttribute('aria-selected', 'true');
  await expect(dialog(page).getByRole('combobox', { name: 'Agent', exact: true })).toHaveValue(agentB);
  await expect(dialog(page).getByRole('rowheader', { name: `Agent ${agentB.slice(0, 10)}` })).toBeVisible();
  await expect(dialog(page).getByRole('rowheader', { name: `Agent ${agentA.slice(0, 10)}` })).toHaveCount(0);
  await dialog(page).getByRole('button', { name: 'Close analytics' }).click();
  await page.getByRole('tab', { name: /^Alpha /u }).click();
  await toolbar(page).click();
  await page.getByRole('button', { name: 'View agent analytics' }).click();
  await expect(dialog(page).getByRole('combobox', { name: 'Agent', exact: true })).toHaveValue(agentA);
  await expect(dialog(page).getByRole('rowheader', { name: `Agent ${agentA.slice(0, 10)}` })).toBeVisible();
  await dialog(page).getByRole('button', { name: 'Close analytics' }).click();
  const global = page.getByRole('button', { name: 'Analytics', exact: true });
  await global.click();
  await expect(dialog(page).getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
  await expect(dialog(page).getByRole('region', { name: 'Daily activity chart' })).toBeVisible();
  await expect(dialog(page).getByText('Partial coverage')).toBeVisible();
  await expect(dialog(page).locator('.analytics-cards').getByText('0', { exact: true })).toBeVisible();
  await expect(dialog(page).getByText('Unavailable', { exact: true }).first()).toBeVisible();
  await expect(dialog(page).locator('.analytics-cards').getByText('Median · p90 ≈ 5 s')).toBeVisible();
  const duration = dialog(page).locator('.analytics-card').filter({ hasText: 'Agent turn duration' });
  await expect(duration).toContainText('10 s');
  await expect(duration).toContainText('Median · p90 20 s');
  await dialog(page).getByText('All metrics and definitions', { exact: true }).click();
  await expect(dialog(page)).not.toContainText('nativeUnavailable');
  await expect(dialog(page)).not.toContainText('timingUnavailable');
  const guide = dialog(page).locator('.analytics-metric-guide');
  const pendingPrompts = guide.getByText('Pending prompts', { exact: true }).locator('..');
  await expect(pendingPrompts.locator('strong')).toHaveText('2');
  await expect(pendingPrompts.locator('small')).toHaveText('At last refresh');
  const pendingQuestions = guide.getByText('Pending questions', { exact: true }).locator('..');
  await expect(pendingQuestions.locator('strong')).toHaveText('1');
  await expect(pendingQuestions.locator('small')).toHaveText('Partial · At last refresh');
  await expect(guide.getByText('Dismissed questions', { exact: true }).locator('..').locator('strong')).toHaveText('1');
  await expect(guide.getByText('Unanswered questions', { exact: true }).locator('..')).toContainText('Unavailable');
  await dialog(page).getByRole('tab', { name: 'Worktrees' }).click();
  await expect(dialog(page).getByRole('table').getByRole('rowheader')).toHaveCount(2);
  await dialog(page).getByRole('button', { name: 'Prompts', exact: true }).click();
  await expect.poll(() => harness.analyticsRequests.at(-1)?.searchParams.get('direction')).toBe('asc');
  await expect(dialog(page).getByRole('rowheader').first()).toHaveText(`Worktree ${worktreeA.slice(0, 10)}`);
  await expect(dialog(page)).not.toContainText(secret);
  for (const request of harness.analyticsRequests) {
    // requests contain date and opaque filters only
    expect(decodeURIComponent(request.href)).not.toMatch(/Sentinel|checkout|native:/u);
  }
  expect(harness.analyticsMethods.every(method => method === 'GET')).toBe(true);
  expect(harness.mutationPaths).toEqual([]);
});

// hide the top-row entry only at mobile widths
test('hides top-row analytics on mobile and restores it on desktop', async ({ page }) => {
  await mount(page);
  const trigger = page.locator('.tab-row-lead .analytics-trigger');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(trigger).toBeHidden();
  await page.setViewportSize({ width: 600, height: 844 });
  await expect(trigger).toBeHidden();
  await page.setViewportSize({ width: 601, height: 844 });
  await expect(trigger).toBeVisible();
});

// reject unsupported filters, show stale page recovery and keep mobile layout bounded
test('renders responsive coverage, pagination and superseded filter states', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const harness = await mount(page);
  const release = harness.hold('claude');
  await toolbar(page).click();
  await page.getByRole('button', { name: 'View worktree analytics' }).click();
  await dialog(page).getByRole('tab', { name: 'Worktrees' }).click();
  await expect(dialog(page).getByText('Partial coverage')).toBeVisible();
  expect(await dialog(page).evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  const kind = dialog(page).getByLabel('Agent kind');
  await kind.selectOption('claude');
  await expect.poll(() => harness.analyticsRequests.some(request => request.searchParams.get('kind') === 'claude')).toBe(true);
  await kind.selectOption('pi');
  await expect(dialog(page).getByRole('button', { name: 'Next page' })).toBeVisible();
  release();
  harness.expireCursor();
  await dialog(page).getByRole('button', { name: 'Next page' }).click();
  await expect(dialog(page).getByText('The results changed. Showing the first page.')).toBeVisible();
  await expect(kind).toHaveValue('pi');
  await dialog(page).getByLabel('Date range (UTC)').selectOption('custom');
  await dialog(page).getByLabel('Start date').fill('2020-01-02');
  await expect(dialog(page).getByText(/Choose a valid UTC date range/u)).toBeVisible();
  await dialog(page).getByLabel('Date range (UTC)').selectOption('1');
  await expect.poll(() => {
    const request = harness.analyticsRequests.at(-1);
    return Date.parse(request?.searchParams.get('to') ?? '') - Date.parse(request?.searchParams.get('from') ?? '');
  }).toBe(86_400_000);
  harness.status(503);
  await dialog(page).getByRole('button', { name: 'Refresh' }).click();
  await expect(dialog(page).getByRole('alert')).toContainText('Analytics is currently unavailable');
  harness.status(401);
  await dialog(page).getByRole('button', { name: 'Refresh' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Log in', exact: true })).toBeVisible();
});

// retain a previously opened opaque cohort while refusing a locally retained placeholder
test('does not let a retained Worktree placeholder claim a live analytics scope', async ({ page }) => {
  const harness = await mount(page);
  await page.getByRole('tab', { name: /^Alpha /u }).click();
  const power = page.getByRole('button', { name: 'Agent power options' });
  await power.click();
  await page.getByRole('menu', { name: 'Agent power options' }).getByRole('menuitem', { name: 'New Task', exact: true }).click();
  await expect.poll(() => harness.mutationPaths).toContain(`/api/agents/${rawAgentA}/new-task`);
  const next = dashboard(2);
  next.agents.shift();
  next.projects[0]!.worktrees.shift();
  await harness.publish(next);
  // the pending handoff retains the old worktree row locally while the live row is gone
  await expect(page.getByRole('tab', { name: /^Alpha — Starting new task/u })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('button', { name: 'Agent power options' })).toHaveCount(0);
  await toolbar(page).click();
  await expect(page.getByRole('button', { name: 'View worktree analytics' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'View agent analytics' })).toHaveCount(0);
  expect(harness.analyticsRequests).toEqual([]);
  harness.finishTask();
});

// allow a known idle worktree to stay selected as history after retiring
test('keeps an opened idle worktree cohort exact after retirement', async ({ page }) => {
  const initial = dashboard();
  initial.agents.pop();
  const harness = await mount(page, initial);
  await page.getByRole('tab', { name: new RegExp(secret, 'u') }).click();
  await toolbar(page).click();
  await expect(page.getByRole('button', { name: 'View agent analytics' })).toHaveCount(0);
  await page.getByRole('button', { name: 'View worktree analytics' }).click();
  const scope = dialog(page).getByRole('combobox', { name: 'Worktree', exact: true });
  await expect(scope).toHaveValue(worktreeB);
  await expect(dialog(page).getByRole('rowheader', { name: `Worktree ${worktreeB.slice(0, 10)}` })).toBeVisible();
  const next = dashboard(2);
  next.agents.pop();
  next.projects[0]!.worktrees.pop();
  await harness.publish(next);
  await expect(scope).toHaveValue(worktreeB);
  await dialog(page).getByRole('button', { name: 'Refresh' }).click();
  await expect.poll(() => harness.analyticsRequests.at(-1)?.searchParams.get('worktree')).toBe(worktreeB);
  await expect(dialog(page).getByRole('rowheader', { name: `Worktree ${worktreeB.slice(0, 10)}` })).toBeVisible();
});
