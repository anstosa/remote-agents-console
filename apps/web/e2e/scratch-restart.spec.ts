import { expect, test } from '@playwright/test';
import { filesFeedback } from './files-panel-fixture.js';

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
  const filesResponse = Promise.withResolvers<void>();
  const filesStarted = Promise.withResolvers<void>();
  let stopRequests = 0;
  const promptWrites: Array<{ path: string; body: unknown }> = [];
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
    // record exactly which agent receives held follow-ups
    if (pathname.endsWith('/prompt') && request.method() === 'POST') {
      promptWrites.push({ path: pathname, body: request.postDataJSON() });
      return route.fulfill({ status: 204 });
    }
    // provide valid Files metadata for the scratch workspace
    if (pathname.endsWith('/file-favorites') && request.method() === 'GET') return route.fulfill({ json: { favorites: [] } });
    // list one renameable file for the competing pending operation
    if (pathname.endsWith('/files/list')) return route.fulfill({ json: {
      path: place.home,
      parent: '/tmp',
      destinationDirectoryToken: 'directory:/tmp/research',
      directoryEntry: { name: 'research', hostPath: place.home, kind: 'directory', owner: { uid: 1000, label: 'ubuntu' }, permissions: 'drwxr-xr-x', mode: 0o40755, modifiedAt: '2026-10-06T12:34:00.000Z', size: 4096, objectToken: 'object-token:research-directory:00000000' },
      entries: [{ name: 'alpha.txt', hostPath: `${place.home}/alpha.txt`, kind: 'file', owner: { uid: 1000, label: 'ubuntu' }, permissions: '-rw-r--r--', mode: 0o100644, modifiedAt: '2026-10-06T12:34:00.000Z', size: 1536, objectToken: 'object-token:alpha.txt:00000000' }],
      inaccessibleEntries: 0,
      limits: { maxEntries: 10_000 }
    } });
    // prepare one deterministic rename operation
    if (pathname.endsWith('/files/operations/prepare')) return route.fulfill({ json: { operationId: 'operation-0000000000000001', kind: 'rename', totalItems: 1, conflicts: [] } });
    // hold the newer Files pending feedback across Stop waiting
    if (pathname.endsWith('/files/operations/operation-0000000000000001/execute')) {
      filesStarted.resolve();
      await filesResponse.promise;
      return route.fulfill({ status: 202, json: { operationId: 'operation-0000000000000001', kind: 'rename', state: 'completed', phase: 'complete', completedItems: 1, totalItems: 1, bytesCompleted: 0, bytesTotal: 0, results: [] } });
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
  // preserve source ownership when only its sibling and an unrelated arrival remain
  if (mode === 'follow') {
    await expect(prompt).toHaveAttribute('data-prompt-id', source.id);
    await prompt.fill('First restart follow-up');
    await page.locator('.agent-composer input[type=file]').setInputFiles({ name: 'context.txt', mimeType: 'text/plain', buffer: Buffer.from('context') });
    await page.getByRole('button', { name: 'Queue', exact: true }).click();
    await prompt.fill('Second restart follow-up');
    await page.getByRole('button', { name: 'Queue', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Queued prompts (2)' })).toBeVisible();
    expect(promptWrites).toEqual([]);
    await prompt.fill('Keep my unsent draft');
  }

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
    // replace the reconnect notice with a newer same-workspace Files pending item
    await page.getByRole('region', { name: 'Workspace toolbar' }).getByRole('button', { name: 'Files', exact: true }).click();
    const filesPanel = page.getByRole('region', { name: 'Files' });
    await expect(filesPanel.getByRole('grid')).toBeVisible();
    const alpha = filesPanel.locator('.files-row').filter({ hasText: 'alpha.txt' });
    const alphaActions = alpha.getByRole('button', { name: 'Actions for alpha.txt' });
    await alphaActions.focus();
    await alphaActions.press('Space');
    const renameAction = page.getByRole('menu', { name: 'Actions for alpha.txt' }).getByRole('menuitem', { name: 'Rename', exact: true });
    await renameAction.focus();
    await renameAction.press('Enter');
    const rename = page.getByRole('dialog', { name: 'Rename alpha.txt' });
    await rename.getByRole('textbox', { name: 'Name' }).fill('held.txt');
    await rename.getByRole('button', { name: 'Rename', exact: true }).click();
    await filesStarted.promise;
    const filesPending = filesFeedback(page, 'pending');
    await expect(filesPending).toContainText('Working on 1 item…');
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
    await expect(filesPending).toContainText('Working on 1 item…');
    filesResponse.resolve();
    await expect(filesFeedback(page, 'success')).toContainText('1 of 1 items completed.');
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
  // deliver fifo only to the receipt-confirmed replacement
  if (mode === 'follow') await expect.poll(() => promptWrites).toEqual([
    { path: `/api/agents/${replacement.id}/prompt`, body: { prompt: 'First restart follow-up', attachments: [{ name: 'context.txt', data: Buffer.from('context').toString('base64') }] } },
    { path: `/api/agents/${replacement.id}/prompt`, body: { prompt: 'Second restart follow-up', attachments: [] } }
  ]);
  // let the newer terminal workspace feedback expire after follow and stop
  if (mode !== 'switch') {
    await page.waitForTimeout(5_200);
    const staleRestart = page.locator('body > .toast-region .operation-feedback.pending').filter({ hasText: 'Restarting Research…' });
    await expect(staleRestart).toHaveCount(0);
  }
});
