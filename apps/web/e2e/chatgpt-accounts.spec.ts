import { expect, test, type Page } from '@playwright/test';
import { mockAccountSocket, openCodexAccounts } from './account-fixture';

test('queries, repairs, switches, and adds ChatGPT accounts from the Codex launcher', async ({ page }) => {
  let activeAccount = 'account-1';
  let accountQueries = 0;
  let addComplete = false;
  let repairComplete = false;
  let failNextAccountQuery = false;
  let manifestQueries = 0;
  const loginBodies: unknown[] = [];
  let switchBody: unknown;
  let switchCsrf = '';
  let resetCsrf = '';
  let personalUsed = 100;
  let personalResets = 2;
  // keep initial startup away from the countdown minute boundary
  const resetAt = Math.floor(Date.now() / 1_000) + 90_090;
  // provide connected dashboard sockets
  await mockAccountSocket(page);
  // provide a successful clipboard write
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => {} } });
  });
  // build the current safe account list
  const accounts = () => [
    { id: 'account-1', label: 'Personal', email: 'personal@example.com', active: activeAccount === 'account-1', planType: 'pro', primary: { usedPercent: personalUsed, windowDurationMins: 300, resetsAt: resetAt }, secondary: { usedPercent: 62, windowDurationMins: 10_080, resetsAt: resetAt + 432_000 }, resetCount: personalResets, ...(repairComplete ? {} : { error: 'Account query failed' }) },
    { id: 'account-2', label: 'Work', email: 'work@example.com', active: activeAccount === 'account-2', planType: 'business', primary: { usedPercent: 4, windowDurationMins: 300, resetsAt: resetAt }, resetCount: 0 },
    { id: 'account-archive', label: 'Archive', email: 'archive@example.com', active: false, planType: 'plus' },
    ...(addComplete ? [{ id: 'account-3', label: 'new@example.com', email: 'new@example.com', active: false, planType: 'plus' }] : [])
  ];
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    // restore one controlled console
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'account-csrf', active: true, deviceName: 'Test device', server: { name: 'Framework', url: 'https://framework.santosa.dev', remotes: [] } } });
    // return one idle worktree agent
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, adapters: { codex: { program: '/usr/local/bin/codex', launchable: true, stateSource: 'title', turnCapture: true, inlineQuestions: false, commands: true, sandbox: false } }, agents: [{ id: 'agent-cora', paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket', home: '/worktrees/cora', worktreeId: 'cora', worktreeLabel: 'Cora', title: 'Ready', unread: false }], projects: [], scratchLaunch: { kind: 'codex', origin: 'default' }, cleanupPending: 0, reviews: [], reviewTour: { available: false, reason: 'generator_unavailable' } } });
    if (url.pathname === '/api/dashboard/ticket') return route.fulfill({ json: { ticket: 'dashboard-ticket' } });
    if (url.pathname === '/api/panes/ticket') return route.fulfill({ json: { ticket: 'log-ticket' } });
    if (url.pathname === '/api/agents/agent-cora/saved-prompts') return route.fulfill({ json: { prompts: [] } });
    if (url.pathname === '/api/agents/agent-cora/queued-prompts') return route.fulfill({ json: { prompts: [] } });
    if (url.pathname === '/api/agents/agent-cora/prompt-history') return route.fulfill({ json: { prompts: [] } });
    if (url.pathname === '/api/agents/agent-cora/commands') return route.fulfill({ json: { commands: [] } });
    if (url.pathname === '/api/worktrees/cora/notes') return route.fulfill({ json: { notes: [] } });
    if (url.pathname === '/api/push/public-key') return route.fulfill({ json: {} });
    // publish a revisioned catalog so active account changes can refresh it
    if (url.pathname === '/api/launch/options') {
      manifestQueries += 1;
      return route.fulfill({ json: { kinds: [{ kind: 'codex', optionsRevision: `accounts-${manifestQueries}`, modelPolicy: { state: 'native-default', allowed: [], defaultSelection: { mode: 'native-default' }, catalog: [], catalogStatus: 'unavailable', message: 'Uses the native default.' }, security: { controls: [], defaults: {}, constraints: [], status: 'unsupported', message: 'Uses Codex native security.' } }] } });
    }
    // query every account on settings open
    if (url.pathname === '/api/codex/accounts' && request.method() === 'GET') {
      accountQueries += 1;
      // prove a repaired row keeps its position without the follow-up reconciliation
      if (failNextAccountQuery) {
        failNextAccountQuery = false;
        return route.fulfill({ status: 503, json: { error: 'Account list temporarily unavailable.' } });
      }
      return route.fulfill({ json: { accounts: accounts() } });
    }
    // switch the selected global account
    if (url.pathname === '/api/codex/accounts/switch') {
      switchBody = request.postDataJSON();
      switchCsrf = request.headers()['x-csrf-token'] ?? '';
      activeAccount = 'account-2';
      return route.fulfill({ json: { account: accounts()[1], restarts: [{ worktreeId: 'cora', status: 'restarted' }] } });
    }
    // redeem one account reset credit
    if (url.pathname === '/api/codex/accounts/account-1/reset' && request.method() === 'POST') {
      resetCsrf = request.headers()['x-csrf-token'] ?? '';
      personalUsed = 0;
      personalResets = 1;
      return route.fulfill({ json: { outcome: 'reset', account: accounts()[0] } });
    }
    // start an add or repair device-code login
    if (url.pathname === '/api/codex/accounts/login' && request.method() === 'POST') {
      const posted = request.postData();
      const payload = posted === null ? undefined : JSON.parse(posted) as unknown;
      loginBodies.push(payload);
      const repairing = payload !== null && typeof payload === 'object' && (payload as { repairAccountId?: unknown }).repairAccountId === 'account-1';
      return route.fulfill({ status: 201, json: { login: { loginId: repairing ? 'login-repair' : 'login-add', verificationUrl: 'https://auth.openai.com/device', userCode: repairing ? 'FIX-WORK' : 'ABCD-EFGH' } } });
    }
    // complete repair only after the test authorizes it
    if (url.pathname === '/api/codex/accounts/login/login-repair') {
      // overlap successful polls to prove completion invalidation is idempotent
      if (repairComplete) {
        await new Promise(resolve => setTimeout(resolve, 1_100));
        return route.fulfill({ json: { status: 'succeeded', account: accounts()[0], activeChanged: true } });
      }
      return route.fulfill({ json: { status: 'pending' } });
    }
    // complete account addition only after the test authorizes it
    if (url.pathname === '/api/codex/accounts/login/login-add') {
      return route.fulfill({ json: addComplete ? { status: 'succeeded', account: { id: 'account-3', label: 'new@example.com', email: 'new@example.com', active: false, planType: 'plus' } } : { status: 'pending' } });
    }
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });

  const accountsMenu = await openCodexAccounts(page);
  const personal = accountsMenu.getByRole('radio', { name: /personal@example\.com/u });
  const work = accountsMenu.getByRole('radio', { name: /work@example\.com/u });
  await expect(personal).toHaveAttribute('aria-checked', 'true');
  await expect.poll(() => manifestQueries).toBeGreaterThan(0);
  // display saved names alongside provider identity
  await expect(personal).toContainText('Personal (Pro)');
  await expect(personal).toContainText('personal@example.com');
  await expect(work).toContainText('Work');
  await expect(personal).toContainText('100% consumed');
  await expect(personal).toContainText('7d limit');
  await expect(personal.getByRole('progressbar', { name: '5h limit consumed' })).toHaveAttribute('value', '100');
  await expect(personal.getByRole('progressbar', { name: '7d limit consumed' })).toHaveAttribute('value', '62');
  await expect(personal).toContainText('2 resets available');
  await expect(work).not.toContainText('resets available');
  const countdown = personal.locator('.chatgpt-limit-reset').first();
  await expect(countdown).toContainText(/Resets in 1d 01h 01m \d{2}s/u);
  const initialCountdown = await countdown.textContent();
  await expect.poll(async () => await countdown.textContent(), { timeout: 2_500 }).not.toBe(initialCountdown);
  expect(accountQueries).toBe(1);

  const useReset = accountsMenu.getByRole('button', { name: 'Use reset for Personal' });
  await useReset.click();
  await expect(personal.getByRole('progressbar', { name: '5h limit consumed' })).toHaveAttribute('value', '0');
  await expect(personal).toContainText('1 reset available');
  await expect(useReset).toHaveCount(0);
  await expect(accountsMenu.getByRole('status')).toContainText('Used one reset for Personal.');
  expect(resetCsrf).toBe('account-csrf');

  const relogin = accountsMenu.getByRole('button', { name: 'Re-login to Personal' });
  await relogin.click();
  const repairDialog = page.getByRole('dialog', { name: 'Re-login to ChatGPT' });
  await expect(repairDialog.getByLabel('API key', { exact: true })).toHaveCount(0);
  await expect(repairDialog.getByRole('link', { name: /Open activation page/u })).toHaveAttribute('href', 'https://auth.openai.com/device');
  await expect(repairDialog.getByText('DEVICE CODE')).toBeVisible();
  const repairCode = repairDialog.getByRole('button', { name: 'FIX-WORK' });
  await expect(repairCode).toBeVisible();
  await repairCode.click();
  await expect(repairDialog.getByText('Copied!')).toBeVisible();
  await expect(repairDialog).toContainText('Waiting for authorization…');
  // release provider completion after exercising the device code
  const manifestsBeforeRepair = manifestQueries;
  failNextAccountQuery = true;
  repairComplete = true;
  await expect(repairDialog).toHaveCount(0, { timeout: 5_000 });
  await expect(accountsMenu).toBeVisible();
  await expect(accountsMenu.getByRole('status')).toContainText('Re-login complete for Personal.');
  await expect(personal).toHaveAttribute('aria-checked', 'true');
  await expect(work).toHaveAttribute('aria-checked', 'false');
  const orderedRows = accountsMenu.getByRole('radiogroup', { name: 'ChatGPT accounts' }).getByRole('radio');
  await expect(orderedRows.nth(0)).toContainText('Personal');
  await expect(personal).not.toContainText('Account query failed');
  await expect.poll(() => manifestQueries).toBe(manifestsBeforeRepair + 1);
  await page.waitForTimeout(1_200);
  expect(manifestQueries).toBe(manifestsBeforeRepair + 1);
  expect(loginBodies[0]).toEqual({ repairAccountId: 'account-1' });

  const manifestsBeforeSwitch = manifestQueries;
  await work.click();
  await expect(work).toHaveAttribute('aria-checked', 'true');
  await expect(accountsMenu.getByRole('status')).toContainText('Restarted 1 idle worktree.');
  await expect.poll(() => manifestQueries).toBe(manifestsBeforeSwitch + 1);
  expect(switchBody).toEqual({ id: 'account-2' });
  expect(switchCsrf).toBe('account-csrf');

  await accountsMenu.getByRole('button', { name: 'Edit accounts', exact: true }).click();
  await accountsMenu.getByRole('button', { name: '+ Add account' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add ChatGPT account' });
  await expect(dialog.getByRole('link', { name: /Open activation page/u })).toHaveAttribute('href', 'https://auth.openai.com/device');
  await expect(dialog.getByRole('button', { name: 'ABCD-EFGH' })).toBeVisible();
  // release provider completion after the code is visible
  const manifestsBeforeAdd = manifestQueries;
  addComplete = true;
  await expect(dialog).toHaveCount(0, { timeout: 5_000 });
  await expect(accountsMenu).toBeVisible();
  await expect(accountsMenu.getByRole('status')).toContainText('new@example.com added.');
  const added = accountsMenu.getByRole('radio', { name: /new@example.com/u });
  await expect(added).toBeVisible();
  await expect(added).toHaveAttribute('aria-checked', 'false');
  await expect(work).toHaveAttribute('aria-checked', 'true');
  await page.waitForTimeout(1_200);
  expect(manifestQueries).toBe(manifestsBeforeAdd);
  expect(loginBodies[1]).toBeUndefined();
  expect(accountQueries).toBeGreaterThanOrEqual(3);
});

test('refreshes once when an active repair completes after its dialog closes', async ({ page }) => {
  const pendingAccount = { id: 'account-1', label: 'Personal', email: 'personal@example.com', active: true, error: 'Account query failed' };
  const repairedAccount = { id: 'account-1', label: 'Personal', email: 'personal@example.com', active: true };
  let finalizing = false;
  let completed = false;
  let cancelRequests = 0;
  let statusQueries = 0;
  let manifestQueries = 0;
  // advance the detached browser observer without a real thirty-second wait
  await page.clock.install({ time: new Date('2026-11-29T12:00:00.000Z') });
  // provide connected fixture sockets
  await mockAccountSocket(page);
  await page.route('**/api/**', route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    // restore one controlled console
    if (path === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'account-csrf', active: true, deviceName: 'Test device', server: { name: 'Framework', url: 'https://framework.santosa.dev', remotes: [] } } });
    // expose one configured Codex launcher
    if (path === '/api/dashboard') return route.fulfill({ json: { generation: 1, adapters: { codex: { program: '/usr/local/bin/codex', launchable: true, stateSource: 'title', turnCapture: true, inlineQuestions: false, commands: true, sandbox: false } }, agents: [], projects: [], scratchLaunch: { kind: 'codex', origin: 'default' }, cleanupPending: 0, reviews: [], reviewTour: { available: false, reason: 'generator_unavailable' } } });
    // authorize the inert dashboard socket
    if (path === '/api/dashboard/ticket') return route.fulfill({ json: { ticket: 'dashboard-ticket' } });
    // keep unrelated update state empty
    if (path === '/api/agents/updates') return route.fulfill({ json: { agents: [] } });
    // keep push setup inert
    if (path === '/api/push/public-key') return route.fulfill({ json: {} });
    // expose the repaired row only after completion
    if (path === '/api/codex/accounts' && request.method() === 'GET') return route.fulfill({ json: { accounts: [completed ? repairedAccount : pendingAccount] } });
    // start one repair session
    if (path === '/api/codex/accounts/login' && request.method() === 'POST') return route.fulfill({ status: 201, json: { login: { loginId: 'repair-race', verificationUrl: 'https://auth.openai.com/device', userCode: 'REPAIR-CODE' } } });
    if (path === '/api/codex/accounts/login/repair-race') {
      // reject cancellation after finalization owns the login
      if (request.method() === 'DELETE') {
        cancelRequests += 1;
        return route.fulfill(finalizing ? { status: 404, json: { error: 'ChatGPT login unavailable.' } } : { status: 204 });
      }
      // publish the active repair after cancellation already lost
      statusQueries += 1;
      return route.fulfill({ json: completed ? { status: 'succeeded', account: repairedAccount, activeChanged: true } : { status: 'pending' } });
    }
    // revision every catalog read
    if (path === '/api/launch/options') {
      manifestQueries += 1;
      return route.fulfill({ json: { kinds: [{ kind: 'codex', optionsRevision: `repair-${manifestQueries}`, modelPolicy: { state: 'native-default', allowed: [], defaultSelection: { mode: 'native-default' }, catalog: [], catalogStatus: 'unavailable', message: 'Uses the native default.' }, security: { controls: [], defaults: {}, constraints: [], status: 'unsupported', message: 'Uses Codex native security.' } }] } });
    }
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });

  const accountsMenu = await openCodexAccounts(page);
  await expect.poll(() => manifestQueries).toBeGreaterThan(0);
  await accountsMenu.getByRole('button', { name: 'Re-login to Personal' }).click();
  const dialog = page.getByRole('dialog', { name: 'Re-login to ChatGPT' });
  await expect(dialog.getByRole('button', { name: 'REPAIR-CODE' })).toBeVisible();
  finalizing = true;
  await dialog.getByRole('button', { name: 'Close account login' }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => cancelRequests).toBe(1);

  const manifestsBeforeCompletion = manifestQueries;
  // remain pending beyond the removed client cutoff
  await page.clock.runFor(31_000);
  expect(statusQueries).toBeGreaterThan(1);
  expect(manifestQueries).toBe(manifestsBeforeCompletion);
  completed = true;
  await page.clock.runFor(5_000);
  await expect.poll(() => manifestQueries).toBe(manifestsBeforeCompletion + 1);
  await page.clock.runFor(5_000);
  expect(manifestQueries).toBe(manifestsBeforeCompletion + 1);
  await expect(dialog).toHaveCount(0);
  await accountsMenu.getByRole('button', { name: /Back to agents/u }).click();
  await expect(page.getByRole('menu', { name: 'Choose agent', exact: true }).getByRole('group', { name: 'Codex agent' })).toBeVisible();
});

test('cancels a device login that starts after its dialog closes', async ({ page }) => {
  let finishLogin!: () => void;
  const loginReady = new Promise<void>(resolve => { finishLogin = resolve; });
  let cancelledLoginId = '';
  // provide inert fixture sockets
  await mockAccountSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    // restore one controlled console
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'account-csrf', active: true, deviceName: 'Test device', server: { name: 'Framework', url: 'https://framework.santosa.dev', remotes: [] } } });
    // return one idle worktree agent
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, adapters: { codex: { program: '/usr/local/bin/codex', launchable: true, stateSource: 'title', turnCapture: true, inlineQuestions: false, commands: true, sandbox: false } }, agents: [{ id: 'agent-cora', paneId: '%1', sessionId: 'socket:$1', socketFingerprint: 'socket', home: '/worktrees/cora', worktreeId: 'cora', worktreeLabel: 'Cora', title: 'Ready', unread: false }], projects: [], scratchLaunch: { kind: 'codex', origin: 'default' }, cleanupPending: 0, reviews: [], reviewTour: { available: false, reason: 'generator_unavailable' } } });
    // authorize the dashboard socket
    if (url.pathname === '/api/dashboard/ticket') return route.fulfill({ json: { ticket: 'dashboard-ticket' } });
    // authorize the log socket
    if (url.pathname === '/api/panes/ticket') return route.fulfill({ json: { ticket: 'log-ticket' } });
    // return no saved prompts
    if (url.pathname === '/api/agents/agent-cora/saved-prompts') return route.fulfill({ json: { prompts: [] } });
    // return no queued prompts
    if (url.pathname === '/api/agents/agent-cora/queued-prompts') return route.fulfill({ json: { prompts: [] } });
    // return no prompt history
    if (url.pathname === '/api/agents/agent-cora/prompt-history') return route.fulfill({ json: { prompts: [] } });
    // return no skills
    if (url.pathname === '/api/agents/agent-cora/commands') return route.fulfill({ json: { commands: [] } });
    // return no worktree notes
    if (url.pathname === '/api/worktrees/cora/notes') return route.fulfill({ json: { notes: [] } });
    // return no push key
    if (url.pathname === '/api/push/public-key') return route.fulfill({ json: {} });
    // return no configured accounts
    if (url.pathname === '/api/codex/accounts' && request.method() === 'GET') return route.fulfill({ json: { accounts: [] } });
    // hold login startup until after the dialog closes
    if (url.pathname === '/api/codex/accounts/login' && request.method() === 'POST') {
      await loginReady;
      return route.fulfill({ status: 201, json: { login: { loginId: 'late-login', verificationUrl: 'https://auth.openai.com/device', userCode: 'LATE-CODE' } } });
    }
    // record late-session cancellation
    if (url.pathname === '/api/codex/accounts/login/late-login' && request.method() === 'DELETE') {
      cancelledLoginId = 'late-login';
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });

  const accountsMenu = await openCodexAccounts(page);
  await accountsMenu.getByRole('button', { name: 'Edit accounts', exact: true }).click();
  await accountsMenu.getByRole('button', { name: '+ Add account' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add ChatGPT account' });
  await expect(dialog).toContainText('Starting secure ChatGPT login…');
  await dialog.getByRole('button', { name: 'Close account login' }).click();
  finishLogin();

  await expect(dialog).toHaveCount(0);
  await expect.poll(() => cancelledLoginId).toBe('late-login');
});
