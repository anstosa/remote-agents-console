import { expect, test, type Page } from '@playwright/test';
import { mockAccountSocket, openCodexAccounts } from './account-fixture';

type Spend = { status: 'available'; todayUsd: number; weekUsd: number; asOf: number } | { status: 'unconfigured' | 'unavailable' };
type Account = {
  id: string;
  label: string;
  active: boolean;
  logoutVersion?: string;
  authMode?: 'apikey';
  spend?: Spend;
  email?: string;
  planType?: string;
  primary?: { usedPercent: number; windowDurationMins?: number; resetsAt?: number };
  secondary?: { usedPercent: number; windowDurationMins?: number; resetsAt?: number };
  resetCount?: number;
  error?: string;
};
type RenameFailure = 'http' | 'network';

// publish the transport envelope used by live dashboards
const tmuxAdapter = (capability: Record<string, unknown>) => ({ ...capability, transport: 'tmux', transports: { tmux: capability } });

// allow first-load compilation on shared CI hosts
test.describe.configure({ timeout: 180_000 });

// create one isolated settings backend
async function setupAccountSettings(page: Page, initialAccounts: Account[], renameFailures: RenameFailure[] = [], usagePace = true) {
  const state = {
    accounts: structuredClone(initialAccounts).map((account, index) => ({ ...account, logoutVersion: account.logoutVersion ?? (index + 1).toString(16).padStart(64, '0') })),
    accountQueries: 0,
    revisionedManifests: false,
    manifestQueries: 0,
    patches: [] as Array<{ id: string; body: unknown; csrf: string }>,
    orders: [] as Array<{ body: unknown; csrf: string }>,
    deletes: [] as Array<{ id: string; csrf: string; ifMatch: string }>,
    renameFailures: [...renameFailures],
  };
  // keep fixture sockets connected without a real backend
  await mockAccountSocket(page);
  // provide only synthetic local responses
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    // restore one controlling browser
    if (path === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'account-settings-csrf', active: true, deviceName: 'Test device', usagePace, server: { name: 'Test server', url: 'https://agents.example.com', remotes: [] } } });
    // expose configured Codex without live agents
    if (path === '/api/dashboard') return route.fulfill({ json: { generation: 1, adapters: { codex: { program: '/usr/local/bin/codex', launchable: true, stateSource: 'title', turnCapture: true, inlineQuestions: false, commands: true, sandbox: false } }, agents: [], projects: [], scratchLaunch: { kind: 'codex', origin: 'default' }, cleanupPending: 0, reviews: [], reviewTour: { available: false, reason: 'generator_unavailable' } } });
    // authorize the inert dashboard socket
    if (path === '/api/dashboard/ticket') return route.fulfill({ json: { ticket: 'dashboard-ticket' } });
    // avoid unrelated update indicators
    if (path === '/api/agents/updates') return route.fulfill({ json: { agents: [] } });
    // provide a revisioned launch manifest so account tests can observe invalidation
    if (state.revisionedManifests && path === '/api/launch/options' && request.method() === 'POST') {
      state.manifestQueries += 1;
      return route.fulfill({ json: { kinds: [{ kind: 'codex', optionsRevision: `accounts-${state.manifestQueries}`, modelPolicy: { state: 'native-default', allowed: [], defaultSelection: { mode: 'native-default' }, catalog: [], catalogStatus: 'unavailable', message: 'Uses the native default.' }, security: { controls: [], defaults: {}, constraints: [], status: 'unsupported', message: 'Uses Codex native security.' } }] } });
    }
    // reload the server-owned labels whenever settings opens
    if (path === '/api/codex/accounts' && request.method() === 'GET') {
      state.accountQueries += 1;
      return route.fulfill({ json: { accounts: state.accounts } });
    }
    // persist one adjacent move against the current fixture order
    if (path === '/api/codex/accounts/order' && request.method() === 'PUT') {
      const body = request.postDataJSON() as { id?: unknown; neighborId?: unknown; direction?: unknown };
      state.orders.push({ body, csrf: request.headers()['x-csrf-token'] ?? '' });
      // reject malformed fixture requests
      if (typeof body.id !== 'string' || typeof body.neighborId !== 'string' || body.direction !== 'up' && body.direction !== 'down') return route.fulfill({ status: 400, json: { error: 'Invalid account order.' } });
      const index = state.accounts.findIndex(account => account.id === body.id);
      const neighborIndex = state.accounts.findIndex(account => account.id === body.neighborId);
      const expectedNeighbor = index + (body.direction === 'up' ? -1 : 1);
      // expose stale adjacency as a retryable conflict
      if (index < 0 || neighborIndex !== expectedNeighbor) return route.fulfill({ status: 409, json: { error: 'Account order changed.' } });
      [state.accounts[index], state.accounts[neighborIndex]] = [state.accounts[neighborIndex], state.accounts[index]];
      return route.fulfill({ json: { ids: state.accounts.map(account => account.id) } });
    }
    const renameMatch = path.match(/^\/api\/codex\/accounts\/([^/]+)$/u);
    // remove one local account without provider interaction
    if (renameMatch !== null && request.method() === 'DELETE') {
      const id = decodeURIComponent(renameMatch[1]);
      state.deletes.push({ id, csrf: request.headers()['x-csrf-token'] ?? '', ifMatch: request.headers()['if-match'] ?? '' });
      const index = state.accounts.findIndex(account => account.id === id);
      // reject missing fixture accounts explicitly
      if (index < 0) return route.fulfill({ status: 404, json: { error: 'Account not found.' } });
      const account = state.accounts[index]!;
      // require the exact identity version shown by the confirmation
      if (request.headers()['if-match'] !== `"${account.logoutVersion}"`) return route.fulfill({ status: 409, json: { error: 'Account changed. Review it and try again.', activeChanged: false } });
      const [removed] = state.accounts.splice(index, 1);
      return route.fulfill({ json: { activeChanged: removed?.active === true } });
    }
    // handle one account-label update
    if (renameMatch !== null && request.method() === 'PATCH') {
      const id = decodeURIComponent(renameMatch[1]);
      const body = request.postDataJSON() as { label?: unknown };
      state.patches.push({ id, body, csrf: request.headers()['x-csrf-token'] ?? '' });
      const failure = state.renameFailures.shift();
      // return one controlled HTTP failure
      if (failure === 'http') return route.fulfill({ status: 503, json: { error: 'Rename denied.' } });
      // simulate one lost transport
      if (failure === 'network') return route.abort('failed');
      const account = state.accounts.find(candidate => candidate.id === id);
      // reject fixture mistakes explicitly
      if (account === undefined || typeof body.label !== 'string') return route.fulfill({ status: 404, json: { error: 'Account unavailable.' } });
      account.label = body.label;
      // invert selection to prove the client merges only the returned label
      return route.fulfill({ json: { account: { id: account.id, label: account.label, active: !account.active, ...(account.authMode === undefined ? {} : { authMode: account.authMode }) } } });
    }
    return route.fulfill({ json: {} });
  });
  return state;
}

// show account identity and every usage field as skeletons until the provider read settles
test('skeletonizes account and usage rows during initial and refreshed provider reads', async ({ page }) => {
  let releaseInitial!: () => void;
  let releaseRefresh!: () => void;
  let queries = 0;
  const initialFinished = new Promise<void>(resolve => { releaseInitial = resolve; });
  const refreshFinished = new Promise<void>(resolve => { releaseRefresh = resolve; });
  await mockAccountSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    // restore one controlling browser
    if (path === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'account-settings-csrf', active: true, deviceName: 'Test device' } });
    // expose configured Codex without live agents
    if (path === '/api/dashboard') return route.fulfill({ json: { generation: 1, adapters: { codex: { program: '/usr/local/bin/codex', launchable: true, stateSource: 'title', turnCapture: true, inlineQuestions: false, commands: true, sandbox: false } }, agents: [], projects: [], scratchLaunch: { kind: 'codex', origin: 'default' } } });
    if (path === '/api/dashboard/ticket') return route.fulfill({ json: { ticket: 'dashboard-ticket' } });
    if (path === '/api/agents/updates') return route.fulfill({ json: { agents: [] } });
    // hold each account refresh independently
    if (path === '/api/codex/accounts' && request.method() === 'GET') {
      queries += 1;
      await (queries === 1 ? initialFinished : refreshFinished);
      return route.fulfill({ json: { accounts: [{ id: 'paid-key', label: 'Production API', authMode: 'apikey', active: true, spend: { status: 'available', todayUsd: 12.35, weekUsd: 80.1, asOf: Math.floor(Date.now() / 1_000) } }] } });
    }
    return route.fulfill({ json: {} });
  });

  await page.goto('/');
  const toolbar = page.getByRole('region', { name: 'Workspace toolbar' });
  await toolbar.getByRole('button', { name: /^(Choose agent|Launch agent)$/u }).click();
  let menu = page.getByRole('menu', { name: 'Choose agent', exact: true });
  await menu.getByRole('menuitem', { name: 'Codex accounts', exact: true }).click();
  let accounts = menu.getByRole('group', { name: 'Codex accounts', exact: true });
  try {
    await expect(accounts.getByRole('status', { name: 'Loading accounts and usage' })).toBeVisible();
    await expect(accounts.locator('.account-skeleton')).toHaveCount(3);
    await expect(accounts.getByRole('radio')).toHaveCount(0);
    await expect(accounts).not.toContainText('$0.00');
    await expect(accounts).not.toContainText('Unavailable');
    await expect(accounts.locator('.progress-border')).toHaveCount(0);
    // capture the held account loading state on demand
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/accounts-desktop.png` });
  } finally {
    // release the first provider read during failed assertions too
    releaseInitial();
  }
  await expect(accounts.getByRole('radio').filter({ hasText: 'Production API' })).toContainText('$80.10');

  await page.keyboard.press('Escape');
  await toolbar.getByRole('button', { name: /^(Choose agent|Launch agent)$/u }).click();
  menu = page.getByRole('menu', { name: 'Choose agent', exact: true });
  await menu.getByRole('menuitem', { name: 'Codex accounts', exact: true }).click();
  accounts = menu.getByRole('group', { name: 'Codex accounts', exact: true });
  try {
    await expect.poll(() => queries).toBe(2);
    await expect(accounts.getByRole('status', { name: 'Loading accounts and usage' })).toBeVisible();
    await expect(accounts.locator('.account-skeleton')).toHaveCount(3);
    await expect(accounts).not.toContainText('Production API');
    await expect(accounts).not.toContainText('$80.10');
  } finally {
    // release the refreshed provider read during failed assertions too
    releaseRefresh();
  }
  await expect(accounts.getByRole('radio').filter({ hasText: 'Production API' })).toContainText('$80.10');
});

// treat a valid empty Claude response as settled rather than permanent loading
test('clears Claude account skeletons after a valid empty response', async ({ page }) => {
  let releaseClaude!: () => void;
  const claudeFinished = new Promise<void>(resolve => { releaseClaude = resolve; });
  await mockAccountSocket(page);
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    // restore one controlling browser
    if (path === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'account-settings-csrf', active: true, deviceName: 'Test device' } });
    // expose both configured providers
    if (path === '/api/dashboard') return route.fulfill({ json: { generation: 1, adapters: { codex: { program: '/usr/local/bin/codex', launchable: true, stateSource: 'title', turnCapture: true, inlineQuestions: false, commands: true, sandbox: false }, claude: { program: '/usr/local/bin/claude', launchable: true, stateSource: 'reported', turnCapture: true, inlineQuestions: true, commands: true, sandbox: false } }, agents: [], projects: [], scratchLaunch: { kind: 'claude', origin: 'default' } } });
    if (path === '/api/dashboard/ticket') return route.fulfill({ json: { ticket: 'dashboard-ticket' } });
    if (path === '/api/agents/updates') return route.fulfill({ json: { agents: [] } });
    if (path === '/api/codex/accounts') return route.fulfill({ json: { accounts: [] } });
    if (path === '/api/claude/accounts') {
      await claudeFinished;
      return route.fulfill({ json: { accounts: [] } });
    }
    return route.fulfill({ json: {} });
  });

  await page.goto('/');
  await page.getByRole('region', { name: 'Workspace toolbar' }).getByRole('button', { name: /^(Choose agent|Launch agent)$/u }).click();
  const menu = page.getByRole('menu', { name: 'Choose agent', exact: true });
  await menu.getByRole('menuitem', { name: 'Claude accounts', exact: true }).click();
  const accounts = menu.getByRole('group', { name: 'Claude accounts', exact: true });
  try {
    await expect(accounts.getByRole('status', { name: 'Loading accounts and usage' })).toBeVisible();
    await expect(accounts.locator('.account-skeleton')).toHaveCount(3);
  } finally {
    // release the valid empty read during failed assertions too
    releaseClaude();
  }
  await expect(accounts.locator('.account-skeleton')).toHaveCount(0);
  await expect(accounts).toContainText('No Claude account information available.');
});

// cover physical outside presses at both persistent-toolbar layouts
for (const viewport of [{ label: 'desktop', width: 1280, height: 800 }, { label: 'phone', width: 390, height: 844 }]) {
  test.describe(`${viewport.label} account submenu input`, () => {
    test.use({ hasTouch: viewport.label === 'phone' });
    test(`blocks ${viewport.label} toolbar actions behind the account submenu`, async ({ page }) => {
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      let shellStarts = 0;
      const worktreeId = 'repo:/repo/wts/cora';
      // collect uncaught and console-level browser failures
      page.on('pageerror', error => pageErrors.push(error.message));
      page.on('console', message => {
        // retain only actual console errors
        if (message.type() === 'error') consoleErrors.push(message.text());
      });
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await setupAccountSettings(page, [{ id: 'personal-account', label: 'Personal', email: 'personal@example.com', active: true, planType: 'pro' }]);
      // expose one idle worktree with a directly actionable terminal control
      await page.route('**/api/dashboard', route => route.fulfill({ json: {
        generation: 1,
        adapters: { codex: { program: '/usr/local/bin/codex', launchable: true, stateSource: 'title', turnCapture: true, inlineQuestions: false, commands: true, sandbox: false } },
        agents: [],
        projects: [{ id: 'repo', label: 'Repo', available: true, worktrees: [{ id: worktreeId, projectId: 'repo', label: 'Cora', path: '/repo/wts/cora', available: true, pinned: true, order: 1, launch: { kind: 'codex', origin: 'default' } }] }],
        scratchLaunch: { kind: 'codex', origin: 'default' },
        cleanupPending: 0,
        reviews: [],
        reviewTour: { available: false, reason: 'generator_unavailable' },
      } }));
      // record real shell creation without starting a host process
      await page.route('**/api/**', async route => {
        const request = route.request();
        const path = decodeURIComponent(new URL(request.url()).pathname);
        // create one synthetic shell
        if (path === `/api/worktrees/${worktreeId}/shells` && request.method() === 'POST') {
          shellStarts += 1;
          return route.fulfill({ status: 201, json: { paneId: '%12' } });
        }
        // keep the direct-create branch free of existing panes
        if (path === `/api/worktrees/${worktreeId}/panes`) return route.fulfill({ json: { panes: [] } });
        return route.fallback();
      });

      await page.goto('/');
      const toolbar = page.getByRole('region', { name: 'Workspace toolbar' });
      const chooser = toolbar.getByRole('button', { name: /^(Choose agent|Launch agent)$/u });
      const terminal = toolbar.getByRole('button', { name: 'Open a terminal' });
      const terminalBounds = await terminal.boundingBox();
      // require a physical target before coordinate input
      if (terminalBounds === null) throw new Error('terminal toolbar button has no bounds');
      const terminalPoint = { x: terminalBounds.x + terminalBounds.width / 2, y: terminalBounds.y + terminalBounds.height / 2 };
      // use the active device's physical coordinate input
      const pressTerminal = () => viewport.label === 'phone' ? page.touchscreen.tap(terminalPoint.x, terminalPoint.y) : page.mouse.click(terminalPoint.x, terminalPoint.y);

      await chooser.click();
      const menu = page.getByRole('menu', { name: 'Choose agent', exact: true });
      await menu.getByRole('menuitem', { name: 'Codex accounts', exact: true }).click();
      const accounts = menu.getByRole('group', { name: 'Codex accounts', exact: true });
      await expect(accounts).toBeVisible();

      await pressTerminal();
      await expect(menu).toHaveCount(0);
      expect(shellStarts).toBe(0);

      await pressTerminal();
      await expect.poll(() => shellStarts).toBe(1);
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    });
  });
}

test('shows API-key spend and persists trimmed account and API-key names', async ({ page }) => {
  const pageErrors: string[] = [];
  // collect uncaught browser failures
  page.on('pageerror', error => pageErrors.push(error.message));
  const longKeyName = 'Production API key for the extraordinarily long west-coast autonomous research workspace';
  const resetAt = Math.floor(Date.now() / 1_000) + 86_400;
  const spendAsOf = Math.floor(Date.now() / 1_000);
  const state = await setupAccountSettings(page, [
    { id: 'chatgpt-account', label: 'Personal', email: 'personal@example.com', active: true, planType: 'pro', primary: { usedPercent: 41, windowDurationMins: 300, resetsAt: resetAt }, secondary: { usedPercent: 62, windowDurationMins: 10_080, resetsAt: resetAt + 432_000 }, resetCount: 2 },
    { id: 'paid-key', label: 'Production API', active: false, authMode: 'apikey', spend: { status: 'available', todayUsd: 12.345, weekUsd: 80.1, asOf: spendAsOf } },
    { id: 'zero-key', label: 'Zero API', active: false, authMode: 'apikey', spend: { status: 'available', todayUsd: 0, weekUsd: 0, asOf: spendAsOf } },
    { id: 'missing-key', label: 'Unconfigured API', active: false, authMode: 'apikey', spend: { status: 'unconfigured' } },
    { id: 'unknown-key', label: 'Unknown billing API', active: false, authMode: 'apikey' },
    { id: 'failed-key', label: 'Unavailable API', active: false, authMode: 'apikey', spend: { status: 'unavailable' } },
  ]);
  let settings = await openCodexAccounts(page);
  const chatgpt = settings.getByRole('radio').filter({ hasText: 'personal@example.com' });
  const paid = settings.getByRole('radio').filter({ hasText: 'Production API' });
  const zero = settings.getByRole('radio').filter({ hasText: 'Zero API' });
  const unconfigured = settings.getByRole('radio').filter({ hasText: 'Unconfigured API' });
  const unknown = settings.getByRole('radio').filter({ hasText: 'Unknown billing API' });
  const unavailable = settings.getByRole('radio').filter({ hasText: 'Unavailable API' });

  await expect(paid.getByText('Production API (API Key)', { exact: true })).toBeVisible();
  await expect(settings).not.toContainText('API-key spend is in USD');
  await expect(paid.getByText('Spent today', { exact: true })).toBeVisible();
  await expect(paid.getByText('Spent this week', { exact: true })).toBeVisible();
  await expect(paid.getByText('$12.35', { exact: true })).toBeVisible();
  await expect(paid.getByText('$80.10', { exact: true })).toBeVisible();
  await expect(paid).toContainText(/As of .+ UTC/u);
  await expect(zero.getByText('$0.00', { exact: true })).toHaveCount(2);
  await expect(unconfigured.getByText('Unavailable', { exact: true })).toHaveCount(2);
  await expect(unconfigured).toContainText('OpenAI billing is not configured for this key.');
  await expect(unknown.getByText('Unavailable', { exact: true })).toHaveCount(2);
  await expect(unknown).toContainText('Billing totals unavailable. Reopen settings to refresh.');
  await expect(unknown).not.toContainText('not configured');
  await expect(unavailable.getByText('Unavailable', { exact: true })).toHaveCount(2);
  await expect(unavailable).toContainText('Billing query failed. Reopen settings to retry.');
  await expect(unavailable).not.toContainText('$0.00');

  await settings.getByRole('button', { name: 'Edit accounts', exact: true }).click();
  await settings.getByRole('button', { name: 'Rename Personal', exact: true }).click();
  let rename = page.getByRole('dialog', { name: 'Rename account', exact: true });
  const accountName = rename.getByLabel('account name', { exact: true });
  await expect(accountName).toHaveValue('Personal');
  await rename.getByRole('button', { name: 'Close rename account' }).focus();
  await page.keyboard.press('Shift+Tab');
  await expect(rename.getByRole('button', { name: 'Save', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(rename).toHaveCount(0);
  expect(state.patches).toEqual([]);

  await settings.getByRole('button', { name: 'Rename Personal', exact: true }).click();
  rename = page.getByRole('dialog', { name: 'Rename account', exact: true });
  await rename.getByLabel('account name', { exact: true }).fill('   ');
  await expect(rename.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await rename.getByLabel('account name', { exact: true }).fill('  Family Workspace  ');
  await rename.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(rename).toHaveCount(0);
  await expect(chatgpt).toContainText('Family Workspace (Pro)');
  await expect(chatgpt).toContainText('personal@example.com');
  await expect(chatgpt).toContainText('41% consumed');
  await expect(chatgpt).toHaveAttribute('aria-checked', 'true');
  await expect(settings.getByRole('status')).toContainText('Renamed to Family Workspace.');

  await settings.getByRole('button', { name: 'Rename Production API', exact: true }).click();
  rename = page.getByRole('dialog', { name: 'Rename API key', exact: true });
  const keyName = rename.getByLabel('API key name', { exact: true });
  await expect(keyName).toHaveValue('Production API');
  await keyName.fill(`  ${longKeyName}  `);
  await rename.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(rename).toHaveCount(0);
  await expect(paid).toContainText(`${longKeyName} (API Key)`);
  await expect(paid.getByText('$12.35', { exact: true })).toBeVisible();
  await expect(paid.getByText('$80.10', { exact: true })).toBeVisible();
  await expect(paid).toHaveAttribute('aria-checked', 'false');
  expect(state.patches).toEqual([
    { id: 'chatgpt-account', body: { label: 'Family Workspace' }, csrf: 'account-settings-csrf' },
    { id: 'paid-key', body: { label: longKeyName }, csrf: 'account-settings-csrf' },
  ]);
  await page.screenshot({ path: '/tmp/remoteagents-account-settings-desktop.png' });

  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);
  settings = await openCodexAccounts(page, false);
  await expect(settings.getByRole('radio').filter({ hasText: 'Family Workspace' })).toContainText('personal@example.com');
  await expect(settings.getByRole('radio').filter({ hasText: `${longKeyName} (API Key)` })).toContainText('$80.10');
  await expect.poll(() => state.accountQueries).toBe(2);

  await page.setViewportSize({ width: 320, height: 640 });
  await expect(page.getByRole('region', { name: 'Workspace toolbar' }).getByRole('button', { name: 'Launch agent' })).toBeVisible();
  const mobileLongName = settings.getByText(`${longKeyName} (API Key)`, { exact: true });
  await mobileLongName.evaluate(element => element.scrollIntoView({ block: 'nearest' }));
  await expect(mobileLongName).toBeInViewport();
  const horizontalMetrics = await page.evaluate(() => ({ viewport: window.innerWidth, document: document.documentElement.scrollWidth, body: document.body.scrollWidth }));
  expect(horizontalMetrics.document).toBeLessThanOrEqual(horizontalMetrics.viewport);
  expect(horizontalMetrics.body).toBeLessThanOrEqual(horizontalMetrics.viewport);
  await page.screenshot({ path: '/tmp/remoteagents-account-settings-mobile.png' });
  expect(pageErrors).toEqual([]);
});

test('keeps rename drafts through cancel, HTTP failure, network failure, and retry', async ({ page }) => {
  const pageErrors: string[] = [];
  // collect uncaught browser failures
  page.on('pageerror', error => pageErrors.push(error.message));
  const state = await setupAccountSettings(page, [
    { id: 'retry-key', label: 'Retry API', active: true, authMode: 'apikey', spend: { status: 'available', todayUsd: 1.25, weekUsd: 4.5, asOf: Math.floor(Date.now() / 1_000) }, error: 'Retained provider warning' },
  ], ['http', 'network']);
  const settings = await openCodexAccounts(page);

  await settings.getByRole('button', { name: 'Edit accounts', exact: true }).click();
  await settings.getByRole('button', { name: 'Rename Retry API', exact: true }).click();
  let rename = page.getByRole('dialog', { name: 'Rename API key', exact: true });
  await rename.getByLabel('API key name', { exact: true }).fill('Cancelled name');
  await rename.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(rename).toHaveCount(0);
  await expect(settings.getByRole('radio').filter({ hasText: 'Retry API' })).toBeVisible();
  expect(state.patches).toEqual([]);

  await settings.getByRole('button', { name: 'Rename Retry API', exact: true }).click();
  rename = page.getByRole('dialog', { name: 'Rename API key', exact: true });
  const input = rename.getByLabel('API key name', { exact: true });
  await input.fill('  Durable retry name  ');
  await rename.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(rename.getByRole('alert')).toHaveText('Rename denied.');
  await expect(input).toHaveValue('  Durable retry name  ');
  await expect(rename.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();

  await rename.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(rename.getByRole('alert')).toHaveText('Console unavailable');
  await expect(input).toHaveValue('  Durable retry name  ');
  await expect(rename.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();

  await rename.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(rename).toHaveCount(0);
  const renamed = settings.getByRole('radio').filter({ hasText: 'Durable retry name' });
  await expect(renamed).toHaveAttribute('aria-checked', 'true');
  await expect(renamed).toContainText('$1.25');
  await expect(renamed).toContainText('$4.50');
  await expect(renamed).toContainText('Retained provider warning');
  await expect(settings.getByRole('status')).toContainText('Renamed to Durable retry name.');
  expect(state.patches).toEqual([
    { id: 'retry-key', body: { label: 'Durable retry name' }, csrf: 'account-settings-csrf' },
    { id: 'retry-key', body: { label: 'Durable retry name' }, csrf: 'account-settings-csrf' },
    { id: 'retry-key', body: { label: 'Durable retry name' }, csrf: 'account-settings-csrf' },
  ]);
  expect(pageErrors).toEqual([]);
});

test('gates local account management and persists account order and logout', async ({ page }) => {
  const state = await setupAccountSettings(page, [
    { id: 'personal', label: 'Personal', email: 'personal@example.com', active: true },
    { id: 'work', label: 'Work', email: 'work@example.com', active: false },
    { id: 'backup', label: 'Backup API', authMode: 'apikey', active: false },
  ]);
  state.revisionedManifests = true;
  let settings = await openCodexAccounts(page);
  let rows = settings.getByRole('radiogroup', { name: 'ChatGPT accounts' }).getByRole('radio');

  await expect(settings.getByRole('button', { name: 'Edit accounts', exact: true })).toBeVisible();
  await expect(settings.getByRole('button', { name: '+ Add account', exact: true })).toHaveCount(0);
  await expect(settings.getByRole('button', { name: /^Rename /u })).toHaveCount(0);
  await expect(settings.getByRole('button', { name: /^Move /u })).toHaveCount(0);
  await expect(settings.getByRole('button', { name: /^Log out /u })).toHaveCount(0);

  await settings.getByRole('button', { name: 'Edit accounts', exact: true }).click();
  await expect(settings.getByRole('button', { name: 'Done', exact: true })).toBeVisible();
  await expect(settings.getByRole('button', { name: '+ Add account', exact: true })).toBeVisible();
  await expect(settings.getByRole('button', { name: 'Rename Personal', exact: true })).toBeVisible();
  await expect(settings.getByRole('button', { name: 'Move Personal up', exact: true })).toBeDisabled();
  await expect(settings.getByRole('button', { name: 'Move Backup API down', exact: true })).toBeDisabled();

  await settings.getByRole('button', { name: 'Move Work up', exact: true }).click();
  await expect(rows.nth(0)).toContainText('Work');
  await expect(rows.nth(1)).toContainText('Personal');
  await settings.getByRole('button', { name: 'Move Work down', exact: true }).click();
  await expect(rows.nth(0)).toContainText('Personal');
  await expect(rows.nth(1)).toContainText('Work');
  expect(state.orders).toEqual([
    { body: { id: 'work', neighborId: 'personal', direction: 'up' }, csrf: 'account-settings-csrf' },
    { body: { id: 'work', neighborId: 'personal', direction: 'down' }, csrf: 'account-settings-csrf' },
  ]);

  await settings.getByRole('button', { name: /Back to agents/u }).click();
  const menu = page.getByRole('menu', { name: 'Choose agent', exact: true });
  await menu.getByRole('menuitem', { name: 'Codex accounts', exact: true }).click();
  settings = menu.getByRole('group', { name: 'Codex accounts', exact: true });
  await expect(settings.getByRole('button', { name: 'Edit accounts', exact: true })).toBeVisible();
  await expect(settings.getByRole('button', { name: /^Rename /u })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);
  settings = await openCodexAccounts(page, false);
  rows = settings.getByRole('radiogroup', { name: 'ChatGPT accounts' }).getByRole('radio');
  await expect(rows.nth(0)).toContainText('Personal');
  await expect(rows.nth(1)).toContainText('Work');
  await expect.poll(() => state.accountQueries).toBe(2);
  await settings.getByRole('button', { name: 'Edit accounts', exact: true }).click();

  await settings.getByRole('button', { name: 'Log out Personal', exact: true }).click();
  let logout = page.getByRole('dialog', { name: 'Log out of account', exact: true });
  await expect(logout).toContainText('Personal');
  await expect(logout.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();
  await logout.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(logout).toHaveCount(0);
  await expect(settings.getByRole('button', { name: 'Log out Personal', exact: true })).toBeFocused();
  await expect(settings.getByRole('radio').filter({ hasText: 'Personal' })).toBeVisible();
  expect(state.deletes).toEqual([]);

  await settings.getByRole('button', { name: 'Log out Personal', exact: true }).click();
  logout = page.getByRole('dialog', { name: 'Log out of account', exact: true });
  const manifestsBeforeLogout = state.manifestQueries;
  await logout.getByRole('button', { name: 'Log out', exact: true }).click();
  await expect(logout).toHaveCount(0);
  await expect(rows).toHaveCount(2);
  await expect(settings.getByRole('radio').filter({ hasText: 'Personal' })).toHaveCount(0);
  await expect(settings.getByRole('status')).toContainText('Logged out of Personal on this console.');
  await expect.poll(() => state.manifestQueries).toBeGreaterThan(manifestsBeforeLogout);
  expect(state.deletes).toEqual([{ id: 'personal', csrf: 'account-settings-csrf', ifMatch: `"${'1'.padStart(64, '0')}"` }]);

  await settings.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(settings.getByRole('button', { name: 'Edit accounts', exact: true })).toBeVisible();
  await expect(settings.getByRole('button', { name: /^Rename /u })).toHaveCount(0);
  await expect(settings.getByRole('button', { name: /^Move /u })).toHaveCount(0);
  await expect(settings.getByRole('button', { name: /^Log out /u })).toHaveCount(0);
});

test('refreshes stale account moves and logout confirmations before retry', async ({ page }) => {
  const state = await setupAccountSettings(page, [
    { id: 'one', label: 'One', active: true },
    { id: 'two', label: 'Two', active: false },
    { id: 'three', label: 'Three', active: false },
  ]);
  const settings = await openCodexAccounts(page);
  await settings.getByRole('button', { name: 'Edit accounts', exact: true }).click();
  const rows = settings.getByRole('radiogroup', { name: 'ChatGPT accounts' }).getByRole('radio');

  // simulate another editor acknowledging a move before this stale click arrives
  [state.accounts[1], state.accounts[2]] = [state.accounts[2], state.accounts[1]];
  await settings.getByRole('button', { name: 'Move Two down', exact: true }).click();
  await expect.poll(() => state.accountQueries).toBe(2);
  await expect(rows.nth(1)).toContainText('Three');
  await expect(rows.nth(2)).toContainText('Two');
  await expect(settings.getByRole('status')).toContainText('Account order changed.');

  await settings.getByRole('button', { name: 'Log out Two', exact: true }).click();
  const logout = page.getByRole('dialog', { name: 'Log out of account', exact: true });
  const two = state.accounts.find(account => account.id === 'two')!;
  // replace the confirmed identity version before the destructive request
  two.logoutVersion = 'f'.repeat(64);
  await logout.getByRole('button', { name: 'Log out', exact: true }).click();
  await expect(logout).toHaveCount(0);
  await expect.poll(() => state.accountQueries).toBe(3);
  await expect(settings.getByRole('radio').filter({ hasText: 'Two' })).toBeVisible();
  await expect(settings.getByRole('status')).toContainText('Account changed. Review it and try again.');
  await expect(settings.getByRole('button', { name: 'Done', exact: true })).toBeFocused();
});

test('rejects a malformed API-key spend contract instead of showing zero dollars', async ({ page }) => {
  const malformed = { id: 'malformed-key', label: 'Malformed API', active: true, authMode: 'apikey' as const, spend: { status: 'available', todayUsd: 0, asOf: 1_800_000_000 } };
  await setupAccountSettings(page, [malformed as unknown as Account]);
  const settings = await openCodexAccounts(page);
  await expect(settings.getByRole('status')).toHaveText('Unable to load ChatGPT accounts.');
  await expect(settings.getByRole('radiogroup', { name: 'ChatGPT accounts' }).getByRole('radio')).toHaveCount(0);
  await expect(settings).not.toContainText('$0.00');
});

test('stops labeling yesterday totals as today and requeries after UTC rollover', async ({ page }) => {
  const startingTime = new Date('2026-09-11T23:50:00.000Z');
  const rolloverTime = new Date('2026-09-11T23:59:59.500Z');
  const spendAsOf = Math.floor(rolloverTime.valueOf() / 1_000);
  await page.clock.install({ time: startingTime });
  const state = await setupAccountSettings(page, [
    { id: 'rollover-key', label: 'Rollover API', active: true, authMode: 'apikey', spend: { status: 'available', todayUsd: 7, weekUsd: 21, asOf: spendAsOf } },
  ]);
  const settings = await openCodexAccounts(page);
  const row = settings.getByRole('radio').filter({ hasText: 'Rollover API' });
  await expect(row.getByText('$7.00', { exact: true })).toBeVisible();
  expect(state.accountQueries).toBe(1);

  await page.clock.pauseAt(rolloverTime);
  await page.clock.runFor(1_000);
  await expect.poll(() => state.accountQueries).toBeGreaterThanOrEqual(2);
  await expect(row.getByText('Unavailable', { exact: true })).toHaveCount(2);
  await expect(row).toContainText('Previous-day totals hidden. Reopen settings to refresh.');
  await expect(row).not.toContainText('$7.00');
});

test('keeps ChatGPT account actions usable at desktop and mobile widths', async ({ page }) => {
  await setupAccountSettings(page, [
    { id: 'action-account', label: 'Action account', email: 'actions@example.com', active: true, planType: 'pro', primary: { usedPercent: 100 }, resetCount: 1, error: 'Account query failed' },
  ]);
  const settings = await openCodexAccounts(page);
  const actions = settings.getByRole('group', { name: 'Actions for Action account', exact: true });
  await expect(actions.getByRole('button', { name: 'Rename Action account', exact: true })).toHaveCount(0);
  await expect(actions.getByRole('button')).toHaveText(['Use reset', 'Re-login']);
  await settings.getByRole('button', { name: 'Edit accounts', exact: true }).click();
  const rename = actions.getByRole('button', { name: 'Rename Action account', exact: true });
  const reset = actions.getByRole('button', { name: 'Use reset for Action account', exact: true });
  const relogin = actions.getByRole('button', { name: 'Re-login to Action account', exact: true });
  await expect(rename).toBeVisible();
  await expect(settings.getByRole('button', { name: 'Log out Action account', exact: true })).toBeVisible();
  await actions.scrollIntoViewIfNeeded();
  await expect(actions).toBeInViewport();

  const desktopRename = await rename.boundingBox();
  const desktopReset = await reset.boundingBox();
  const desktopRelogin = await relogin.boundingBox();
  expect(desktopRename).not.toBeNull();
  expect(desktopReset).not.toBeNull();
  expect(desktopRelogin).not.toBeNull();
  expect(Math.abs(desktopRename!.y - desktopReset!.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(desktopReset!.y - desktopRelogin!.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(desktopRename!.height - desktopReset!.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(desktopReset!.height - desktopRelogin!.height)).toBeLessThanOrEqual(1);
  expect(desktopRename!.x + desktopRename!.width).toBeLessThan(desktopReset!.x);
  expect(desktopReset!.x + desktopReset!.width).toBeLessThan(desktopRelogin!.x);

  await settings.getByRole('button', { name: 'Done', exact: true }).click();
  await page.setViewportSize({ width: 320, height: 640 });
  await expect(page.getByRole('region', { name: 'Workspace toolbar' }).getByRole('button', { name: 'Launch agent' })).toBeVisible();
  await actions.evaluate(element => element.scrollIntoView({ block: 'nearest' }));
  await expect(actions).toBeInViewport();
  await expect(reset).toBeVisible();
  await expect(relogin).toBeVisible();
  await expect(rename).toHaveCount(0);
  await settings.getByRole('button', { name: 'Edit accounts', exact: true }).click();
  await expect(rename).toBeVisible();
  await expect(settings.getByRole('button', { name: 'Log out Action account', exact: true })).toBeVisible();
  await actions.evaluate(element => element.scrollIntoView({ block: 'nearest' }));
  await expect(actions).toBeInViewport();
  const horizontalMetrics = await page.evaluate(() => ({ viewport: window.innerWidth, document: document.documentElement.scrollWidth, body: document.body.scrollWidth }));
  expect(horizontalMetrics.document).toBeLessThanOrEqual(horizontalMetrics.viewport);
  expect(horizontalMetrics.body).toBeLessThanOrEqual(horizontalMetrics.viewport);
});

// verify active account identity beside the installed Codex version
test('shows the active Codex account beside its version in launch menus', async ({ page }) => {
  const longName = 'Autonomous research workspace account with an intentionally long saved display name';
  const versionLabel = 'v0.153.2 → v0.154.0';
  const state = await setupAccountSettings(page, [
    { id: 'personal-account', label: 'Personal', email: 'personal@example.com', active: true, planType: 'pro' },
    { id: 'work-account', label: 'Work', email: 'work@example.com', active: false, planType: 'business' },
  ]);
  state.revisionedManifests = true;
  let switchBody: unknown;
  let switchCsrf = '';
  // publish current and available Codex versions for the launch row
  await page.route('**/api/agents/updates*', route => route.fulfill({ json: { agents: [{ kind: 'codex', currentVersion: '0.153.2', latestVersion: '0.154.0', updateAvailable: true }] } }));
  // switch the selected account without changing the shared settings fixture
  await page.route('**/api/codex/accounts/switch', route => {
    const request = route.request();
    switchBody = request.postDataJSON();
    switchCsrf = request.headers()['x-csrf-token'] ?? '';
    const id = (switchBody as { id?: unknown }).id;
    // select only the requested fixture account
    for (const account of state.accounts) account.active = account.id === id;
    const account = state.accounts.find(candidate => candidate.active);
    // reject a malformed fixture request
    if (account === undefined) return route.fulfill({ status: 404, json: { error: 'Account unavailable.' } });
    return route.fulfill({ json: { account, restarts: [] } });
  });

  await page.goto('/');
  const toolbar = page.getByRole('region', { name: 'Workspace toolbar' });
  await toolbar.getByRole('button', { name: /^(Choose agent|Launch agent)(?: — update available)?$/u }).click();
  const menu = page.getByRole('menu', { name: 'Choose agent', exact: true });
  let codex = menu.getByRole('group', { name: 'Codex agent' });
  const versionLine = codex.locator('.launch-agent-details');
  const version = versionLine.getByText(versionLabel, { exact: true });
  let activeName = versionLine.getByText('Personal', { exact: true });
  await expect(version).toBeVisible();
  await expect(activeName).toBeVisible();
  await expect(codex.getByText('personal@example.com', { exact: true })).toHaveCount(0);
  await expect.poll(() => state.accountQueries).toBe(1);
  const versionBounds = await version.boundingBox();
  const activeBounds = await activeName.boundingBox();
  expect(versionBounds).not.toBeNull();
  expect(activeBounds).not.toBeNull();
  expect(activeBounds!.x).toBeGreaterThan(versionBounds!.x + versionBounds!.width);
  expect(Math.abs((activeBounds!.y + activeBounds!.height / 2) - (versionBounds!.y + versionBounds!.height / 2))).toBeLessThanOrEqual(1);
  const [activeColor, codexColor] = await Promise.all([
    activeName.evaluate(element => getComputedStyle(element).color),
    codex.locator('.launch-kind-codex').evaluate(element => getComputedStyle(element).color),
  ]);
  expect(activeColor).toBe(codexColor);

  await codex.getByRole('menuitem', { name: 'Codex accounts', exact: true }).click();
  let accounts = menu.getByRole('group', { name: 'Codex accounts', exact: true });
  const work = accounts.getByRole('radio').filter({ hasText: 'Work' });
  await expect(work).toHaveAttribute('aria-checked', 'false');
  const manifestsBeforeSwitch = state.manifestQueries;
  await work.click();
  await expect(work).toHaveAttribute('aria-checked', 'true');
  await expect.poll(() => state.manifestQueries).toBe(manifestsBeforeSwitch + 1);
  expect(switchBody).toEqual({ id: 'work-account' });
  expect(switchCsrf).toBe('account-settings-csrf');
  expect(state.accountQueries).toBe(1);
  await accounts.getByRole('button', { name: /Back to agents/u }).click();
  codex = menu.getByRole('group', { name: 'Codex agent' });
  await expect(codex.locator('.launch-agent-account')).toHaveText('Work');

  await codex.getByRole('menuitem', { name: 'Codex accounts', exact: true }).click();
  accounts = menu.getByRole('group', { name: 'Codex accounts', exact: true });
  await accounts.getByRole('button', { name: 'Edit accounts', exact: true }).click();
  await accounts.getByRole('button', { name: 'Rename Work', exact: true }).click();
  const rename = page.getByRole('dialog', { name: 'Rename account', exact: true });
  await rename.getByLabel('account name', { exact: true }).fill(longName);
  await rename.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(rename).toHaveCount(0);
  await expect(accounts.getByRole('status')).toContainText(`Renamed to ${longName}.`);
  await accounts.getByRole('button', { name: /Back to agents/u }).click();
  codex = menu.getByRole('group', { name: 'Codex agent' });
  activeName = codex.locator('.launch-agent-account');
  await expect(activeName).toHaveText(longName);
  await expect(activeName).toHaveAttribute('title', longName);
  expect(state.accountQueries).toBe(1);
  await page.screenshot({ path: '/tmp/remoteagents-launch-account-desktop.png' });

  await page.setViewportSize({ width: 320, height: 640 });
  await expect(activeName).toBeVisible();
  await expect(activeName).toHaveCSS('overflow', 'hidden');
  await expect(activeName).toHaveCSS('text-overflow', 'ellipsis');
  await expect(activeName).toHaveCSS('white-space', 'nowrap');
  const [mobileVersionBounds, mobileAccountBounds, mobileLineBounds] = await Promise.all([
    codex.getByText(versionLabel, { exact: true }).boundingBox(),
    activeName.boundingBox(),
    codex.locator('.launch-agent-details').boundingBox(),
  ]);
  expect(mobileVersionBounds).not.toBeNull();
  expect(mobileAccountBounds).not.toBeNull();
  expect(mobileLineBounds).not.toBeNull();
  expect(mobileAccountBounds!.x).toBeGreaterThan(mobileVersionBounds!.x + mobileVersionBounds!.width);
  expect(mobileAccountBounds!.x + mobileAccountBounds!.width).toBeLessThanOrEqual(mobileLineBounds!.x + mobileLineBounds!.width + 1);
  const mobileControls = codex.getByLabel('Codex launch options');
  const mobileAccounts = mobileControls.getByRole('menuitem', { name: 'Codex accounts', exact: true });
  const mobileSecurity = mobileControls.getByRole('button', { name: /^Codex security/u });
  const [mobileLaunchBounds, mobileControlsBounds, mobileAccountsBounds, mobileSecurityBounds] = await Promise.all([
    codex.locator('.launch-card-summary').boundingBox(),
    mobileControls.boundingBox(),
    mobileAccounts.boundingBox(),
    mobileSecurity.boundingBox(),
  ]);
  expect(mobileLaunchBounds).not.toBeNull();
  expect(mobileControlsBounds).not.toBeNull();
  expect(mobileAccountsBounds).not.toBeNull();
  expect(mobileSecurityBounds).not.toBeNull();
  // the compact header sits above the full-width controls rail
  expect(mobileLaunchBounds!.y + mobileLaunchBounds!.height).toBeLessThanOrEqual(mobileControlsBounds!.y + 1);
  expect(mobileAccountsBounds!.x).toBeGreaterThanOrEqual(mobileControlsBounds!.x);
  expect(mobileAccountsBounds!.x + mobileAccountsBounds!.width).toBeLessThanOrEqual(mobileControlsBounds!.x + mobileControlsBounds!.width + 1);
  expect(mobileAccountsBounds!.width).toBeCloseTo(mobileSecurityBounds!.width, 0);
  expect(mobileAccountsBounds!.height).toBeCloseTo(mobileSecurityBounds!.height, 0);
  await expect(codex.getByRole('menuitemradio', { name: /^Make .+ default$/u })).toHaveCount(0);
  const mobileAccountWidths = await activeName.evaluate(element => ({ client: element.clientWidth, scroll: element.scrollWidth }));
  expect(mobileAccountWidths.scroll).toBeGreaterThan(mobileAccountWidths.client);
  const horizontalMetrics = await page.evaluate(() => ({ viewport: window.innerWidth, document: document.documentElement.scrollWidth, body: document.body.scrollWidth }));
  expect(horizontalMetrics.document).toBeLessThanOrEqual(horizontalMetrics.viewport);
  expect(horizontalMetrics.body).toBeLessThanOrEqual(horizontalMetrics.viewport);
  await page.screenshot({ path: '/tmp/remoteagents-launch-account-mobile.png' });

  // refresh the menu with no selected account and keep the version honest
  for (const account of state.accounts) account.active = false;
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await toolbar.getByRole('button', { name: /^(Choose agent|Launch agent)(?: — update available)?$/u }).click();
  await expect.poll(() => state.accountQueries).toBe(2);
  codex = page.getByRole('menu', { name: 'Choose agent', exact: true }).getByRole('group', { name: 'Codex agent' });
  await expect(codex.getByText(versionLabel, { exact: true })).toBeVisible();
  await expect(codex.locator('.launch-agent-account')).toHaveCount(0);
  expect(state.patches).toEqual([{ id: 'work-account', body: { label: longName }, csrf: 'account-settings-csrf' }]);
});

// verify the signed-in Claude account and its usage reuse the Codex launcher slot
test('shows the Claude account and usage in launch menus', async ({ page }) => {
  await setupAccountSettings(page, []);
  let claudeQueries = 0;
  const resetsAt = Math.floor(Date.now() / 1000) + 3 * 3600;
  // configure Claude beside Codex
  await page.route('**/api/dashboard', route => route.fulfill({ json: { generation: 1, adapters: { codex: { program: '/usr/local/bin/codex', launchable: true, stateSource: 'title', turnCapture: true, inlineQuestions: false, commands: true, sandbox: false }, claude: { program: '/usr/local/bin/claude', launchable: true, stateSource: 'reported', turnCapture: true, inlineQuestions: true, commands: true, sandbox: false } }, agents: [], projects: [], scratchLaunch: { kind: 'claude', origin: 'default' }, cleanupPending: 0, reviews: [], reviewTour: { available: false, reason: 'generator_unavailable' } } }));
  // report one signed-in account with both usage windows
  await page.route('**/api/claude/accounts', route => {
    claudeQueries += 1;
    return route.fulfill({ json: { accounts: [{ id: 'claude', label: 'tony@example.com', active: true, email: 'tony@example.com', planType: 'max_20x', primary: { usedPercent: 37, windowDurationMins: 300, resetsAt }, secondary: { usedPercent: 82, windowDurationMins: 10_080 } }] } });
  });

  await page.goto('/');
  await page.getByRole('region', { name: 'Workspace toolbar' }).getByRole('button', { name: /^(Choose agent|Launch agent)(?: — update available)?$/u }).click();
  const menu = page.getByRole('menu', { name: 'Choose agent', exact: true });
  const claude = menu.getByRole('group', { name: 'Claude agent' });
  await expect(claude.locator('.launch-agent-account')).toHaveText('tony@example.com');
  expect(claudeQueries).toBe(1);

  await claude.getByRole('menuitem', { name: 'Claude accounts', exact: true }).click();
  const accounts = menu.getByRole('group', { name: 'Claude accounts', exact: true });
  await expect(accounts.getByRole('heading', { name: 'Account' })).toBeVisible();
  await expect(accounts.getByText('tony@example.com (Max 20x)', { exact: true })).toBeVisible();
  await expect(accounts.getByRole('progressbar', { name: '5h limit consumed' })).toHaveAttribute('value', '37');
  await expect(accounts.getByRole('progressbar', { name: '7d limit consumed' })).toHaveAttribute('value', '82');
  await expect(accounts.getByText(/^Resets in 0d 0[23]h/u)).toBeVisible();
  await expect(accounts.locator('.chatgpt-limit-pace')).toHaveCount(1);
  await expect(accounts.getByRole('radio')).toHaveCount(0);
  await accounts.getByRole('button', { name: /Back to agents/u }).click();
  await expect(menu.getByRole('group', { name: 'Codex agent' }).getByRole('menuitem', { name: 'Codex accounts', exact: true })).toBeVisible();
});

// compare the default pace display with the server setting disabled
for (const disabled of [false, true]) {
  test(`${disabled ? 'hides' : 'shows'} usage pace ${disabled ? 'when disabled' : 'by default'}`, async ({ page }) => {
    await setupAccountSettings(page, [], [], !disabled);
    const now = Math.floor(Date.now() / 1000);
    await page.route('**/api/dashboard', route => route.fulfill({ json: { generation: 1, adapters: { claude: { program: '/usr/local/bin/claude', launchable: true, stateSource: 'reported', turnCapture: true, inlineQuestions: true, commands: true, sandbox: false } }, agents: [], projects: [], scratchLaunch: { kind: 'claude', origin: 'default' }, cleanupPending: 0, reviews: [], reviewTour: { available: false, reason: 'generator_unavailable' } } }));
    // 40% through the 5h window with 37% used, half way through the 7d window with 82% used
    await page.route('**/api/claude/accounts', route => route.fulfill({ json: { accounts: [{ id: 'claude', label: 'tony@example.com', active: true, primary: { usedPercent: 37, windowDurationMins: 300, resetsAt: now + 3 * 3600 }, secondary: { usedPercent: 82, windowDurationMins: 10_080, resetsAt: now + 84 * 3600 } }] } }));

    await page.goto('/');
    await page.getByRole('region', { name: 'Workspace toolbar' }).getByRole('button', { name: /^(Choose agent|Launch agent)(?: — update available)?$/u }).click();
    const menu = page.getByRole('menu', { name: 'Choose agent', exact: true });
    await menu.getByRole('group', { name: 'Claude agent' }).getByRole('menuitem', { name: 'Claude accounts', exact: true }).click();
    const pace = menu.getByRole('group', { name: 'Claude accounts', exact: true }).locator('.chatgpt-limit-pace');
    // hide every pace annotation only for the explicit opt-out
    if (disabled) {
      await expect(pace).toHaveCount(0);
      return;
    }
    await expect(pace).toHaveCount(2);
    await expect(pace.nth(0).locator('[aria-hidden="true"]')).toHaveText('-3%');
    await expect(pace.nth(0)).toHaveAttribute('title', '3% under an even pace to reset');
    await expect(pace.nth(0)).not.toHaveClass(/\bover\b/u);
    await expect(pace.nth(1).locator('[aria-hidden="true"]')).toHaveText('+32%');
    await expect(pace.nth(1)).toHaveAttribute('title', '32% over an even pace to reset');
    await expect(pace.nth(1)).toHaveClass(/\bover\b/u);
  });
}

// keep restart choices independent from toolbar-only account state
test('keeps Restart as choice-only and defers account loading to the toolbar', async ({ page }) => {
  const state = await setupAccountSettings(page, [
    { id: 'personal-account', label: 'Personal', email: 'personal@example.com', active: true, planType: 'pro' },
  ]);
  // provide one ready configured Agent and its worktree
  await page.route('**/api/dashboard', route => route.fulfill({ json: {
    generation: 1,
    adapters: {
      codex: tmuxAdapter({ program: '/usr/local/bin/codex', launchable: true, stateSource: 'title', turnCapture: true, inlineQuestions: false, commands: true, sandbox: false }),
      claude: tmuxAdapter({ program: '/usr/local/bin/claude', launchable: true, stateSource: 'reported', turnCapture: false, inlineQuestions: false, commands: true, sandbox: false }),
    },
    agents: [{ id: 'agent-cora', sessionId: 'socket:$1', home: '/worktrees/cora', projectId: 'project', worktreeId: 'cora', worktreeLabel: 'Cora', worktreeOrder: 1, title: 'Ready', kind: 'codex', attention: 'finished', queuedPromptCount: 0, launch: { kind: 'codex', origin: 'worktree' } }],
    projects: [{ id: 'project', label: 'Project', available: true, worktrees: [{ id: 'cora', projectId: 'project', label: 'Cora', path: '/worktrees/cora', available: true, pinned: true, order: 1, launch: { kind: 'codex', origin: 'worktree' } }] }],
    scratchLaunch: { kind: 'codex', origin: 'default' },
    cleanupPending: 0,
    reviews: [],
    reviewTour: { available: false, reason: 'generator_unavailable' },
  } }));
  // keep toolbar-only version and update state available
  await page.route('**/api/agents/updates*', route => route.fulfill({ json: { agents: [{ kind: 'codex', currentVersion: '0.153.2', latestVersion: '0.154.0', updateAvailable: true }] } }));

  await page.goto('/');
  expect(state.accountQueries).toBe(0);
  const desktopViewportWidth = page.viewportSize()?.width ?? 1280;
  await page.getByRole('button', { name: 'Agent power options' }).click();
  const menu = page.getByRole('menu', { name: 'Agent power options' });
  const compactBounds = await menu.boundingBox();
  expect(compactBounds).not.toBeNull();
  expect(compactBounds!.x).toBeGreaterThanOrEqual(8);
  expect(compactBounds!.x + compactBounds!.width).toBeLessThanOrEqual(desktopViewportWidth - 8);
  await menu.getByRole('menuitem', { name: 'Restart as…', exact: true }).click();
  const pickerBounds = await menu.boundingBox();
  expect(pickerBounds).not.toBeNull();
  expect(pickerBounds!.x).toBeGreaterThanOrEqual(8);
  expect(pickerBounds!.x + pickerBounds!.width).toBeLessThanOrEqual(desktopViewportWidth - 8);
  // let the richer picker grow beyond the short power actions
  expect(pickerBounds!.width).toBeGreaterThan(compactBounds!.width);
  const codex = menu.getByRole('group', { name: 'Codex agent' });
  await expect(codex.getByRole('menuitem', { name: 'Restart Codex', exact: true })).toBeVisible();
  await expect(menu.locator('.launch-agent-details, .launch-agent-accounts, .launch-agent-update, .launch-menu-error')).toHaveCount(0);
  await expect(menu.getByRole('menuitemradio', { name: /^Make .+ default$/u })).toHaveCount(0);
  expect(state.accountQueries).toBe(0);
  await page.screenshot({ path: '/tmp/remoteagents-restart-choices-desktop.png' });

  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 320, height: 640 });
  await page.getByRole('button', { name: 'Agent power options' }).click();
  const mobileCompactBounds = await menu.boundingBox();
  expect(mobileCompactBounds).not.toBeNull();
  expect(mobileCompactBounds!.x).toBeGreaterThanOrEqual(8);
  expect(mobileCompactBounds!.x + mobileCompactBounds!.width).toBeLessThanOrEqual(312);
  await menu.getByRole('menuitem', { name: 'Restart as…', exact: true }).click();
  const [mobileMenuBounds, mobileRowBounds] = await Promise.all([menu.boundingBox(), codex.locator('.launch-card-summary').boundingBox()]);
  expect(mobileMenuBounds).not.toBeNull();
  expect(mobileRowBounds).not.toBeNull();
  expect(mobileMenuBounds!.x).toBeGreaterThanOrEqual(8);
  expect(mobileMenuBounds!.x + mobileMenuBounds!.width).toBeLessThanOrEqual(312);
  expect(mobileRowBounds!.x).toBeGreaterThanOrEqual(mobileMenuBounds!.x);
  expect(mobileRowBounds!.x + mobileRowBounds!.width).toBeLessThanOrEqual(mobileMenuBounds!.x + mobileMenuBounds!.width);
  await expect(menu.locator('.launch-agent-details, .launch-agent-accounts, .launch-agent-update, .launch-menu-error')).toHaveCount(0);
  await expect(menu.getByRole('menuitemradio', { name: /^Make .+ default$/u })).toHaveCount(0);
  expect(state.accountQueries).toBe(0);
  const mobileHorizontalMetrics = await page.evaluate(() => ({ viewport: window.innerWidth, document: document.documentElement.scrollWidth, body: document.body.scrollWidth }));
  expect(mobileHorizontalMetrics.document).toBeLessThanOrEqual(mobileHorizontalMetrics.viewport);
  expect(mobileHorizontalMetrics.body).toBeLessThanOrEqual(mobileHorizontalMetrics.viewport);
  await page.screenshot({ path: '/tmp/remoteagents-restart-choices-mobile.png' });

  await page.keyboard.press('Escape');
  const toolbar = page.getByRole('region', { name: 'Workspace toolbar' });
  await toolbar.getByRole('button', { name: /^(Choose agent|Launch agent)(?: — update available)?$/u }).click();
  await expect.poll(() => state.accountQueries).toBe(1);
  const toolbarCodex = page.getByRole('menu', { name: 'Choose agent' }).getByRole('group', { name: 'Codex agent' });
  await expect(toolbarCodex.locator('.launch-agent-version')).toHaveText('v0.153.2 → v0.154.0');
  await expect(toolbarCodex.locator('.launch-agent-account')).toHaveText('Personal');
  await expect(toolbarCodex.getByRole('menuitem', { name: 'Codex accounts' })).toBeVisible();
  await expect(toolbarCodex.getByRole('menuitem', { name: 'Update Codex to 0.154.0' })).toBeVisible();
  await expect(toolbarCodex.getByRole('menuitemradio', { name: /^Make .+ default$/u })).toHaveCount(0);
});

// keep + choices detached from toolbar-only account state
test('defers account loading through + choices until the toolbar opens', async ({ page }) => {
  const state = await setupAccountSettings(page, [
    { id: 'personal-account', label: 'Personal', email: 'personal@example.com', active: true, planType: 'pro' },
  ]);

  await page.goto('/');
  expect(state.accountQueries).toBe(0);
  const plusTrigger = page.getByRole('tablist', { name: 'Agents and worktrees' }).getByRole('button', { name: 'Launch agent', exact: true });
  await plusTrigger.click();
  const launcher = page.getByRole('group', { name: 'Agent launcher' });
  const scratch = launcher.locator('.launcher-row').filter({ hasText: 'Scratch' });
  await scratch.getByRole('button', { name: 'More workspace actions' }).click();
  const choices = page.getByRole('menu', { name: 'More workspace actions' });
  const plusCodex = choices.getByRole('group', { name: 'Codex agent' });
  await expect(plusCodex.getByRole('menuitem', { name: 'Launch Codex', exact: true })).toBeVisible();
  await expect(choices.locator('.launch-agent-details, .launch-agent-accounts, .launch-agent-update, .launch-menu-error')).toHaveCount(0);
  await expect(choices.getByRole('menuitemradio', { name: /^Make .+ default$/u })).toHaveCount(0);
  expect(state.accountQueries).toBe(0);

  await page.keyboard.press('Escape');
  await expect(choices).toHaveCount(0);
  await expect(launcher).toHaveCount(0);
  const toolbar = page.getByRole('region', { name: 'Workspace toolbar' });
  await toolbar.getByRole('button', { name: /^(Choose agent|Launch agent)(?: — update available)?$/u }).click();
  await expect.poll(() => state.accountQueries).toBe(1);
  const toolbarCodex = page.getByRole('menu', { name: 'Choose agent' }).getByRole('group', { name: 'Codex agent' });
  await expect(toolbarCodex.locator('.launch-agent-account')).toHaveText('Personal');
  await expect(toolbarCodex.getByText('personal@example.com', { exact: true })).toHaveCount(0);
  expect(state.accountQueries).toBe(1);
});
