import { expect, test, type Page } from '@playwright/test';

type TurnOffScope = 'worktree' | 'scratch';
type CapturedTransport = { method: string; contentType: string | undefined; body: string | null };
const recoveryProcessKey = 'A'.repeat(43);

// allow the first browser load to transform the large dashboard bundle
test.describe.configure({ timeout: 60_000 });

// mount one agent behind a json-enforcing transport
const mountTurnOffTransport = async (page: Page, scope: TurnOffScope, { disconnected = false, pendingClear = false, pendingClearReason = '', missingKey = false, reconnectBeforeClose = false, managedShell = false } = {}) => {
  let running = true;
  const requests: CapturedTransport[] = [];
  let shellStops = 0;
  const agentId = `agent-${scope}`;
  const configured = scope === 'worktree';
  const label = configured ? 'Cora' : '~ Scratch';
  const endpoint = configured ? `/api/agents/${agentId}/deactivate` : `/api/agents/${agentId}`;
  const method = configured ? 'POST' : 'DELETE';
  const requiresKey = disconnected || pendingClear;
  const expectedRequest = { method, contentType: 'application/json', body: JSON.stringify(requiresKey ? { recoveryProcessKey } : {}) };
  const agent = {
    id: agentId,
    sessionId: 'socket:$synthetic',
    home: configured ? '/worktrees/cora' : '/tmp/scratch',
    title: 'Ready',
    attention: requiresKey ? 'working' : 'finished',
    ...(requiresKey ? { kind: 'omx', transport: 'structured', panel: 'transcript', ...(missingKey ? {} : { recoveryProcessKey }), structured: { lifecycle: 'failed', ...(pendingClear ? { pendingClearClose: true, ...(pendingClearReason === '' ? {} : { reason: pendingClearReason }) } : { nativeHolderReconnect: true }), revision: 1 } } : {}),
    queuedPromptCount: 0,
    displayLabel: label,
    ...(configured ? { worktreeId: 'cora', worktreeLabel: 'Cora', worktreeOrder: 0, projectId: 'proj', launch: { kind: 'codex', origin: 'worktree' } } : {})
  };
  const projects = configured
    ? [{ id: 'proj', label: 'Proj', available: true, worktrees: [{ id: 'cora', projectId: 'proj', label: 'Cora', path: '/worktrees/cora', available: true, pinned: true, order: 0, launch: { kind: 'codex', origin: 'worktree' } }] }]
    : [];

  // intercept only this synthetic api surface
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    // authenticate the browser
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    // expose the agent until a valid turn-off request lands
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: running ? 1 : 2, agents: running ? [agent] : [], projects, places: [] } });
    // disable push setup
    if (url.pathname === '/api/push/public-key') return route.fulfill({ json: {} });
    // provide the live agent ticket
    if (url.pathname === '/api/panes/ticket') return route.fulfill({ json: { ticket: 'log-ticket' } });
    // provide empty agent collections
    if (new RegExp(`^/api/agents/${agentId}/(?:saved-prompts|queued-prompts|prompt-history)$`, 'u').test(url.pathname)) return route.fulfill({ json: { prompts: [] } });
    // retain transcript access after a native connection is lost
    if (url.pathname === `/api/agents/${agentId}/transcript`) return route.fulfill({ json: { items: [], earlier: 0 } });
    // surface a managed shell when verifying that declined workspace shutdown is inert
    if (url.pathname === '/api/worktrees/cora/panes') return route.fulfill({ json: { panes: managedShell ? [{ paneId: '%5', session: '$1', window: '@1', role: 'shell', name: 'build', command: 'zsh', path: '/worktrees/cora', title: '', agent: false, busy: false }] : [] } });
    // observe shell shutdown separately from the agent mutation
    if (url.pathname.startsWith('/api/worktrees/cora/panes/') && request.method() === 'DELETE') {
      shellStops += 1;
      return route.fulfill({ status: 204 });
    }
    // model the chunked tunnel parser's explicit-json requirement
    if (url.pathname === endpoint && request.method() === method) {
      const transport = { method: request.method(), contentType: request.headers()['content-type'], body: request.postData() };
      requests.push(transport);
      // reject missing json framing or a missing holder precondition
      if (transport.contentType !== expectedRequest.contentType || transport.body !== expectedRequest.body) return route.fulfill({ status: 415, json: { error: 'Invalid shutdown payload' } });
      // model a conflict when the displayed holder reconnects before close
      if (reconnectBeforeClose) return route.fulfill({ status: 409, json: { error: 'The holder has reconnected. Refresh before closing it.' } });
      running = false;
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  await page.goto('/');
  // expose every mutation so duplicate and declined requests are visible
  return { requests: () => requests, shellStops: () => shellStops, expectedRequest, label };
};

// choose turn off from the rendered power menu
const turnOff = async (page: Page) => {
  await page.getByRole('button', { name: 'Agent power options' }).click();
  await page.getByRole('menu', { name: 'Agent power options' }).getByRole('menuitem', { name: 'Turn off' }).click();
};

// verify configured deactivation sends empty json and preserves the worktree
test('turns off a configured worktree agent with an empty json request', async ({ page }) => {
  const harness = await mountTurnOffTransport(page, 'worktree');
  await turnOff(page);

  await expect.poll(harness.requests).toEqual([harness.expectedRequest]);
  await expect(page.getByRole('tab', { name: 'Cora — Agent closed' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Empty workspace' })).toBeVisible();
});

// verify scratch removal sends empty json and closes its transient workspace
test('turns off a scratch agent with an empty json request', async ({ page }) => {
  const harness = await mountTurnOffTransport(page, 'scratch');
  await turnOff(page);

  await expect.poll(harness.requests).toEqual([harness.expectedRequest]);
  await expect(page.getByRole('heading', { name: 'No sessions' })).toBeVisible();
});

// exercise both exact close routes with the server's unresolved working attention
for (const scope of ['worktree', 'scratch'] as const) {
  // closing a disconnected holder must not depend on interrupting its lost connection
  test(`closes a disconnected working ${scope} agent through its exact endpoint`, async ({ page }) => {
    const harness = await mountTurnOffTransport(page, scope, { disconnected: true });
    const close = page.locator('.transcript-disconnected').getByRole('button', { name: 'Close', exact: true });
    const confirmations: string[] = [];
    let consent = false;
    // decline first and accept only the second attempt
    page.on('dialog', async dialog => {
      confirmations.push(dialog.message());
      // keep the agent untouched on cancellation
      if (consent) await dialog.accept();
      else await dialog.dismiss();
    });
    await close.click();
    expect(confirmations).toHaveLength(1);
    expect(confirmations[0]).toContain(harness.label);
    expect(confirmations[0]).toMatch(/unfinished work/u);
    expect(harness.requests()).toEqual([]);
    await expect(close).toBeVisible();
    consent = true;
    await close.click();

    await expect.poll(harness.requests).toEqual([harness.expectedRequest]);
    expect(confirmations).toHaveLength(2);
    // retain pinned worktrees while removing transient scratch tabs
    if (scope === 'worktree') await expect(page.getByRole('tab', { name: 'Cora — Agent closed' })).toBeVisible();
    else await expect(page.getByRole('heading', { name: 'No sessions' })).toBeVisible();
  });
}

// an interrupted clear can retry retirement without offering reconnect or resume
test('closes a holder after an interrupted clear', async ({ page }) => {
  const pendingClearReason = 'New shutdown lifecycle evidence is damaged. Its recovery record was retained.';
  const harness = await mountTurnOffTransport(page, 'worktree', { pendingClear: true, pendingClearReason });
  const recovery = page.locator('.transcript-disconnected');
  await expect(recovery).toContainText(pendingClearReason);
  await expect(recovery.getByRole('button', { name: /reconnect|resume/iu })).toHaveCount(0);
  const confirmations: string[] = [];
  // approve the displayed holder before sending its close request
  page.once('dialog', async dialog => { confirmations.push(dialog.message()); await dialog.accept(); });
  await recovery.getByRole('button', { name: 'Close', exact: true }).click();
  await expect.poll(harness.requests).toEqual([harness.expectedRequest]);
  expect(confirmations).toEqual([expect.stringContaining('unfinished work')]);
  await expect(page.getByRole('tab', { name: 'Cora — Agent closed' })).toBeVisible();
});

// the tab's shutdown action must share the disconnected holder exception
test('turns off a workspace whose only agent lost its native connection', async ({ page }) => {
  const harness = await mountTurnOffTransport(page, 'worktree', { disconnected: true, managedShell: true });
  const tab = page.getByRole('tab', { name: /^Cora —/u });
  const confirmations: string[] = [];
  let consent = false;
  // require one workspace decision before ending either session
  page.on('dialog', async dialog => {
    confirmations.push(dialog.message());
    // keep the managed shell and agent on cancellation
    if (consent) await dialog.accept();
    else await dialog.dismiss();
  });
  await tab.click({ button: 'middle' });
  expect(confirmations).toHaveLength(1);
  expect(confirmations[0]).toContain('Cora');
  expect(confirmations[0]).toMatch(/unfinished work/u);
  expect(harness.requests()).toEqual([]);
  expect(harness.shellStops()).toBe(0);
  consent = true;
  await tab.click({ button: 'middle' });
  await expect.poll(harness.requests).toEqual([harness.expectedRequest]);
  expect(harness.shellStops()).toBe(1);
  expect(confirmations).toHaveLength(2);
  await expect(page.getByRole('tab', { name: 'Cora — Agent closed' })).toBeVisible();
});

// a failed close must retain the holder and explain the server's refusal
test('keeps the holder open when its close precondition is stale', async ({ page }) => {
  const harness = await mountTurnOffTransport(page, 'worktree', { disconnected: true, reconnectBeforeClose: true });
  // approve the exact disconnected holder before the server rechecks its state
  page.once('dialog', dialog => dialog.accept());
  const close = page.locator('.transcript-disconnected').getByRole('button', { name: 'Close', exact: true });
  await close.click();
  await expect.poll(harness.requests).toEqual([harness.expectedRequest]);
  await expect(page.getByRole('alert').filter({ hasText: 'could not be turned off' })).toContainText('The holder has reconnected');
  await expect(close).toBeVisible();
});

// do not turn an unidentifiable disconnected holder into an ordinary idle close
test('refuses individual and workspace shutdown without a holder key', async ({ page }) => {
  const harness = await mountTurnOffTransport(page, 'worktree', { disconnected: true, missingKey: true, managedShell: true });
  let confirmations = 0;
  // missing authority must be refused before asking to shut anything down
  page.on('dialog', async dialog => { confirmations += 1; await dialog.dismiss(); });
  const close = page.locator('.transcript-disconnected').getByRole('button', { name: 'Close', exact: true });
  await close.click();
  const feedback = page.getByRole('alert').filter({ hasText: 'could not be turned off' });
  await expect(feedback).toContainText('holder identity is unavailable');
  await feedback.getByRole('button', { name: 'Dismiss operation status' }).click();
  await expect(feedback).toHaveCount(0);
  await page.getByRole('tab', { name: /^Cora —/u }).click({ button: 'middle' });
  await expect(feedback).toContainText('holder identity is unavailable');
  expect(confirmations).toBe(0);
  expect(harness.requests()).toEqual([]);
  expect(harness.shellStops()).toBe(0);
});
