import { expect, test } from '@playwright/test';

// cover following, navigating away, and explicitly stopping the handoff
for (const mode of ['follow', 'switch', 'stop'] as const) test(`restarts one scratch conversation with ${mode} behavior`, async ({ page }) => {
  const place = { id: 'scratch:/tmp/research', kind: 'scratch', projectId: 'scratch', label: 'Research', home: '/tmp/research', adhoc: true, pinned: false };
  // give each pane the same place but a distinct agent identity
  const agent = (id: string) => ({ id, placeId: place.id, home: place.home, title: id, displayLabel: place.label, kind: 'codex', attention: 'finished', transport: 'tmux', panel: 'log' });
  const source = agent('scratch-old');
  const sibling = agent('scratch-sibling');
  const replacement = agent('scratch-replacement');
  const arrival = agent('scratch-unrelated');
  let dashboard = { generation: 1, agents: [source, sibling], places: [place], projects: [] };
  const response = Promise.withResolvers<void>();
  let stopRequests = 0;
  // leave the draft memory-only when testing an abandoned wait
  if (mode === 'stop') await page.addInitScript(() => {
    const store = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      // reject draft persistence while preserving ordinary settings writes
      if (key.startsWith('remote-agent-console:prompt-draft:')) throw new DOMException('full', 'QuotaExceededError');
      store.call(this, key, value);
    };
  });
  await page.route('**/api/**', async route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    // serve a controlled client and switch dashboard snapshots on demand
    if (pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (pathname === '/api/dashboard') return route.fulfill({ json: dashboard });
    if (pathname === '/api/panes/ticket') return route.fulfill({ json: { ticket: 'log-ticket' } });
    // stop waiting must not stop an agent
    if (pathname.startsWith('/api/agents/') && (request.method() === 'DELETE' || pathname.endsWith('/deactivate'))) stopRequests += 1;
    if (pathname === '/api/agents/scratch-old/restart') {
      expect(request.method()).toBe('POST');
      expect(request.headers()['content-type']).toBe('application/json');
      expect(request.postDataJSON()).toEqual({});
      await response.promise;
      return route.fulfill({ status: 201, json: { agentId: replacement.id } });
    }
    return route.fulfill({ json: { prompts: [], notes: [], conversations: [], files: [], skills: [] } });
  });

  // request an immediate poll after changing the fixture
  const refresh = async () => await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto('/#agent=scratch-old');
  const tab = page.getByRole('tab', { name: /Research/ });
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  const prompt = page.locator('textarea[data-prompt-id]');
  await prompt.fill('Keep my unsent draft');
  // exercise the lossy attachment confirmation separately from preserving text
  if (mode === 'stop') {
    await page.locator('.agent-composer input[type=file]').setInputFiles({ name: 'draft.txt', mimeType: 'text/plain', buffer: Buffer.from('unsent attachment') });
    await expect(page.getByRole('button', { name: 'Remove draft.txt' })).toBeVisible();
  }
  await page.getByRole('button', { name: 'Agent power options' }).click();
  const requested = page.waitForRequest('**/api/agents/scratch-old/restart');
  await page.getByRole('menuitem', { name: 'Restart', exact: true }).click();
  await requested;

  // an empty snapshot drops even the unpinned ad-hoc place
  dashboard = { ...dashboard, generation: 2, agents: [], places: [] };
  await refresh();
  await expect(page.getByText('Restarting agent…', { exact: true })).toBeVisible();
  await expect(tab).toHaveAttribute('aria-selected', 'true');

  // an unrelated launch at the same place cannot settle the restart
  dashboard = { ...dashboard, generation: 3, agents: [sibling, arrival], places: [place] };
  await refresh();
  await expect(page.getByRole('button', { name: 'Agent power options' })).toBeDisabled();
  await expect(page).not.toHaveURL(/#agent=scratch-unrelated$/u);

  // acknowledge the restart before the replacement is discoverable
  const receipt = page.waitForResponse('**/api/agents/scratch-old/restart');
  response.resolve();
  await receipt;
  await expect(page.getByRole('status').filter({ hasText: 'Reconnecting Research' })).toBeVisible();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('button', { name: 'Agent power options' })).toBeDisabled();

  // explicit navigation after the receipt must win over automatic activation
  if (mode === 'switch') {
    await page.evaluate(() => { location.hash = '#agent=scratch-unrelated'; });
    await expect(prompt).toHaveAttribute('data-prompt-id', arrival.id);
  }
  // cancel only the wait, retaining a memory-only draft through a further empty receipt snapshot
  if (mode === 'stop') {
    await tab.click({ button: 'right' });
    let confirmation = '';
    // accept dropping the file but not the draft text
    page.once('dialog', async dialog => { confirmation = dialog.message(); await dialog.accept(); });
    dashboard = { ...dashboard, generation: 4 };
    const refreshed = page.waitForResponse('**/api/dashboard');
    await page.getByRole('menuitem', { name: 'Stop waiting for restart' }).click();
    await refreshed;
    expect(confirmation).toContain('discard the unsent attachments');
    await expect(tab).not.toHaveAttribute('aria-busy', 'true');
    expect(stopRequests).toBe(0);
  }
  dashboard = { ...dashboard, generation: 5, agents: [sibling, arrival, replacement] };
  await refresh();
  await expect(tab).not.toHaveAttribute('aria-busy', 'true', { timeout: 10_000 });
  // a newer selection stays put but the exact replacement still receives the draft
  if (mode === 'switch') {
    await expect(page).toHaveURL(/#agent=scratch-unrelated$/u);
    await page.evaluate(() => { location.hash = '#agent=scratch-replacement'; });
  } else if (mode === 'stop') {
    await page.evaluate(() => { location.hash = '#agent=scratch-replacement'; });
  } else await expect(page).toHaveURL(/#agent=scratch-replacement$/u);
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  await expect(prompt).toHaveAttribute('data-prompt-id', replacement.id);
  await expect(prompt).toHaveValue('Keep my unsent draft');
});
