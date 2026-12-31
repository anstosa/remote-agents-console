import { expect, test, type Page } from '@playwright/test';

const codex = { launchable: true, program: '/bin/codex', stateSource: 'both', turnCapture: true, bookmarks: true, inlineQuestions: false, commands: true, sandbox: false };
const adapter = { ...codex, transport: 'tmux', transports: { tmux: codex } };
const worktree = { id: 'cora', projectId: 'proj', label: 'Cora', path: '/worktrees/cora', available: true, pinned: false, order: 0, launch: { kind: 'codex', origin: 'worktree' } };
const scratch = { id: 'scratch:/tmp/research', kind: 'scratch', projectId: 'scratch', label: 'Research', home: '/tmp/research', pinned: false };
const startupActionWait = 'Wait for the agent to be ready before running this command.';
const recoveryNotice = 'Prompts from a previous session are waiting here.';

// scope restart fixtures to the same place with distinct agent identities
const mountPreparingPrompts = async (page: Page, mode: 'startup' | 'worktree' | 'scratch', adhoc = false) => {
  const scratchMode = mode === 'scratch';
  const label = scratchMode ? scratch.label : worktree.label;
  // keep the agent labels distinct for recovery navigation
  const agent = (id: string, displayLabel = label, handoverPending?: boolean) => ({
    id, displayLabel, sessionId: `socket:$${id}`, title: 'Ready', kind: 'codex', attention: 'finished', handoverPending,
    ...(scratchMode ? { placeId: scratch.id, home: scratch.home } : { worktreeId: worktree.id, home: worktree.path, worktreeLabel: label, worktreeOrder: 0, launch: worktree.launch })
  });
  let agents = mode === 'startup' ? [] : [agent('source'), agent('sibling', 'Sibling')];
  let placeVisible = true;
  let generation = 1;
  const sent: Array<{ path: string; body: { prompt: string; attachments: Array<{ name: string; data: string }> } }> = [];
  const accepted = new Map<string, Array<{ id: string; text: string; createdAt: string }>>();
  const restartStarted = Promise.withResolvers<void>();
  const restartReceipt = Promise.withResolvers<'failed' | 'placed' | 'transferring'>();
  const launchStarted = Promise.withResolvers<void>();
  const launchReceipt = Promise.withResolvers<void>();
  const launchPath = scratchMode ? '/api/agents/launch' : `/api/worktrees/${worktree.id}/launch`;
  const replacementId = 'confirmed';
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    // control launch receipts and discovery independently
    if (path === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'fixture-token', active: true, deviceName: 'Test device' } });
    if (path === '/api/dashboard') return route.fulfill({ json: {
      generation, agents, adapters: { codex: adapter }, scratchLaunch: { kind: 'codex', origin: 'scratch' },
      projects: !scratchMode && placeVisible ? [{ id: worktree.projectId, label: 'Proj', available: true, worktrees: [{ ...worktree, pinned: mode === 'startup' }] }] : [],
      places: scratchMode && placeVisible ? [{ ...scratch, adhoc }] : []
    } });
    if (path === '/api/panes/ticket') return route.fulfill({ json: { ticket: 'pane-ticket' } });
    if (path === '/api/dashboard/ticket') return route.fulfill({ status: 404 });
    // keep the source pending until the fixture determines its outcome
    if (path === '/api/agents/source/restart' && request.method() === 'POST') {
      restartStarted.resolve();
      const result = await restartReceipt.promise;
      // return the exact replacement with the same pending disposition on both routes
      if (result === 'transferring') return route.fulfill({ status: scratchMode ? 503 : 409,
        json: { agentId: replacementId, handoverPending: true, error: 'The replacement started, but queued work has not finished transferring.' } });
      if (result === 'failed') return route.fulfill({ status: 409, json: { error: 'The test agent could not restart.' } });
      return route.fulfill({ status: 201, json: { agentId: replacementId } });
    }
    // a new launch returns exactly one replacement identity
    if (path === launchPath && request.method() === 'POST') {
      launchStarted.resolve();
      await launchReceipt.promise;
      return route.fulfill({ status: 201, json: { agentId: replacementId } });
    }
    const promptRoute = /^\/api\/agents\/([^/]+)\/prompt$/u.exec(path);
    // record transport writes and publish their accepted queue rows
    if (promptRoute && request.method() === 'POST') {
      const body = request.postDataJSON() as (typeof sent)[number]['body'];
      sent.push({ path, body });
      const promptId = `accepted-${sent.length}`;
      const target = promptRoute[1]!;
      accepted.set(target, [...accepted.get(target) ?? [], { id: promptId, text: body.prompt, createdAt: new Date().toISOString() }]);
      return route.fulfill({ status: 202, headers: { 'x-rac-prompt-id': promptId }, json: { promptId, queued: true } });
    }
    const queueRoute = /^\/api\/agents\/([^/]+)\/queued-prompts$/u.exec(path);
    // expose only rows accepted by the addressed agent
    if (queueRoute) return route.fulfill({ json: { prompts: accepted.get(queueRoute[1]!) ?? [] } });
    return route.fulfill({ json: { prompts: [], notes: [], commands: [], conversations: [], panes: [], skills: [] } });
  });
  await page.goto(mode === 'startup' ? '/' : '/#agent=source');
  return {
    label, agent, sent, restartStarted, restartReceipt, launchStarted, launchReceipt, replacementId,
    // wait for a changed dashboard snapshot to reach the render loop
    refresh: async (next: typeof agents, showPlace: boolean) => {
      agents = next;
      placeVisible = showPlace;
      const expectedGeneration = ++generation;
      const observed = page.waitForResponse(async response => new URL(response.url()).pathname === '/api/dashboard' && response.ok() && (await response.json()).generation === expectedGeneration);
      await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
      await (await observed).finished();
      await page.evaluate(async () => {
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      });
    }
  };
};

// locate only the active composer
const composer = (page: Page) => page.getByRole('region', { name: 'Prompt composer' });
// read or edit the active draft
const draft = (page: Page) => composer(page).getByRole('textbox', { name: 'Prompt', exact: true });
// submit once and confirm the browser accepted the draft
const queue = async (page: Page, text: string) => {
  await draft(page).fill(text);
  await composer(page).getByRole('button', { name: 'Queue', exact: true }).click();
  await expect(draft(page)).toHaveValue('');
};
// attach real bytes to the selected composer
const attach = async (page: Page, name: string, text: string) => {
  await composer(page).locator('input[type=file]').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(text) });
};
// inspect a paused queue without triggering delivery
const openWaiting = async (page: Page, count: number) => {
  await composer(page).getByRole('button', { name: `Queued prompts (${count})` }).click();
  const waiting = page.getByLabel('Queued prompts', { exact: true });
  await expect(waiting.getByRole('status')).toContainText('Delivery paused');
  return waiting;
};
// launch from the selected workspace toolbar
const launch = (page: Page) => page.getByRole('region', { name: 'Workspace toolbar' }).getByRole('button', { name: 'Launch Codex' }).click();
// begin the selected agent restart
const restart = async (page: Page) => {
  await page.getByRole('button', { name: 'Agent power options' }).click();
  await page.getByRole('menuitem', { name: 'Restart', exact: true }).click();
};

// keep a preparing composer refusal separate from lifecycle progress
test('preserves startup progress when a preparing command error is dismissed', async ({ page }) => {
  const harness = await mountPreparingPrompts(page, 'startup');
  await launch(page);
  await harness.launchStarted.promise;
  const region = page.locator('.toast-region');
  const starting = region.getByRole('status');
  await expect(starting).toContainText('Starting Cora');
  await draft(page).fill('/clear');
  await draft(page).press('Enter');
  await expect(region.getByRole('alert')).toContainText(startupActionWait);
  await draft(page).press('Escape');
  await region.getByRole('button', { name: 'Dismiss operation status' }).click();
  await expect(starting).toContainText('Starting Cora');
  expect(harness.sent).toEqual([]);
});

// retain the source composer through a worktree restart discovery gap
test('shows a restart command refusal after the last worktree agent disappears', async ({ page }) => {
  const harness = await mountPreparingPrompts(page, 'worktree');
  await restart(page);
  await harness.restartStarted.promise;
  await harness.refresh([], true);
  await expect(draft(page)).toHaveAttribute('data-prompt-id', 'source');
  await draft(page).fill('/clear');
  await draft(page).press('Enter');
  const error = page.locator('.toast-region').getByRole('alert').filter({ hasText: startupActionWait });
  await expect(error).toBeVisible();
  await draft(page).press('Escape');
  harness.restartReceipt.resolve('placed');
  await harness.refresh([harness.agent(harness.replacementId)], true);
  await expect(draft(page)).toHaveAttribute('data-prompt-id', harness.replacementId);
  await expect(draft(page)).toHaveValue('/clear');
  await expect(error).toHaveCount(0);
  expect(harness.sent).toEqual([]);
});

// surface an actual delivery refusal while retaining the entire startup batch
test('toasts a held startup delivery failure and retries its attached batch in order', async ({ page }) => {
  const harness = await mountPreparingPrompts(page, 'startup');
  await launch(page);
  await harness.launchStarted.promise;
  await attach(page, 'held.txt', 'held attachment');
  await queue(page, 'First held prompt');
  await queue(page, 'Second held prompt');
  const attempts: Array<{ prompt: string; attachments: Array<{ name: string; data: string }> }> = [];
  let refuse = true;
  // reject only the head until the operator explicitly retries
  await page.route(`**/api/agents/${harness.replacementId}/prompt`, async route => {
    attempts.push(route.request().postDataJSON());
    // leave successful admission to the fixture's real queue projection
    if (!refuse) return route.fallback();
    return route.fulfill({ status: 503 });
  });
  harness.launchReceipt.resolve();
  await harness.refresh([harness.agent(harness.replacementId)], true);
  await expect(draft(page)).toHaveAttribute('data-prompt-id', harness.replacementId);
  const toast = page.locator('.toast-region').getByRole('alert');
  await expect(toast).toContainText('Unable to deliver queued prompts.');
  await expect(page.getByLabel('Queued prompts', { exact: true })).toHaveCount(0);
  expect(attempts.map(attempt => attempt.prompt)).toEqual(['First held prompt']);
  // cover the delivery error with a newer independently owned operation error
  await page.route('**/api/worktrees/cora/notes', route => route.fulfill({ status: 503 }));
  await draft(page).fill('A separate note draft');
  await draft(page).press('Control+s');
  await expect(toast).toContainText('Unable to save draft as a note');
  await composer(page).getByRole('button', { name: 'Queued prompts (2)' }).click();
  const waiting = page.getByLabel('Queued prompts', { exact: true });
  await expect(waiting.locator('.queued-prompt-copy > span')).toHaveText(['First held prompt', 'Second held prompt']);
  await expect(waiting).toContainText('held.txt');
  refuse = false;
  await waiting.getByRole('button', { name: 'Retry queued prompts' }).click();
  await expect.poll(() => attempts.map(attempt => attempt.prompt)).toEqual(['First held prompt', 'First held prompt', 'Second held prompt']);
  expect(attempts[1]?.attachments).toEqual(attempts[0]?.attachments);
  expect(attempts[1]?.attachments).toEqual([{ name: 'held.txt', data: Buffer.from('held attachment').toString('base64') }]);
  // successful retry must preserve the newer error and retire the hidden older one
  await expect(toast).toContainText('Unable to save draft as a note');
  await toast.getByRole('button', { name: 'Dismiss operation status' }).click();
  await expect(toast).toHaveCount(0);
});

// keep native action intent outside the startup queue
test('keeps command drafts local until startup has a live command owner', async ({ page }) => {
  const harness = await mountPreparingPrompts(page, 'startup');
  await launch(page);
  await harness.launchStarted.promise;
  const toast = page.locator('.toast-region').getByRole('alert');
  // submit every supported command-shaped draft through the same control
  for (const command of ['/new', '/clear', '/model', '!echo example', '/quit', '/hooks trust']) {
    await draft(page).fill(command);
    await draft(page).press('Enter');
    await expect(draft(page)).toHaveValue(command);
    await expect(toast).toContainText(startupActionWait);
    await expect(composer(page).getByRole('alert')).toHaveCount(0);
    await draft(page).press('Escape');
    await toast.getByRole('button', { name: 'Dismiss operation status' }).click();
  }
  await queue(page, 'Summarize the startup diagnostics.');
  await composer(page).getByRole('button', { name: 'Queued prompts (1)' }).click();
  const waiting = page.getByLabel('Queued prompts', { exact: true });
  // retain the prose row if an edit would turn it into a command
  await waiting.getByRole('button', { name: 'Summarize the startup diagnostics.', exact: true }).click();
  const editor = waiting.getByRole('textbox', { name: 'Edit queued prompt: Summarize the startup diagnostics.' });
  await editor.fill('/clear');
  await waiting.getByRole('button', { name: 'Save queued prompt changes: Summarize the startup diagnostics.' }).click();
  await expect(toast).toContainText(startupActionWait);
  await expect(waiting.getByRole('alert')).toHaveCount(0);
  await waiting.getByRole('button', { name: 'Stop editing queued prompt: Summarize the startup diagnostics.' }).click();
  await expect(waiting.getByRole('button', { name: 'Summarize the startup diagnostics.', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await draft(page).fill('/new');
  expect(harness.sent).toEqual([]);
  harness.launchReceipt.resolve();
  await harness.refresh([harness.agent(harness.replacementId)], true);
  await expect(draft(page)).toHaveAttribute('data-prompt-id', harness.replacementId);
  await expect(draft(page)).toHaveValue('/new');
  await expect.poll(() => harness.sent).toEqual([
    { path: `/api/agents/${harness.replacementId}/prompt`, body: { prompt: 'Summarize the startup diagnostics.', attachments: [] } }
  ]);
});

// exercise recovery while sibling agents and discovery snapshots change
for (const mode of ['worktree', 'scratch'] as const) {
  test(`keeps failed ${mode} restart input reachable despite sibling and discovery changes`, async ({ page }) => {
    const harness = await mountPreparingPrompts(page, mode);
    await restart(page);
    await harness.restartStarted.promise;
    await attach(page, 'queued.txt', 'queued bytes');
    await queue(page, 'First waiting prompt');
    await queue(page, 'Second waiting prompt');
    await draft(page).fill('Unsent draft');
    await attach(page, 'draft.txt', 'draft bytes');
    await harness.refresh([harness.agent('sibling', 'Sibling')], true);
    harness.restartReceipt.resolve('failed');
    await expect(page.getByRole('alert').filter({ hasText: `${harness.label} could not restart` })).toBeVisible();
    await expect(page.getByText(recoveryNotice)).toBeVisible();
    await expect(draft(page)).toHaveValue('Unsent draft');
    await expect(page.getByLabel('Selected attachments')).toContainText('draft.txt');
    // a recovery composer owns its command refusal independently of a live sibling
    await draft(page).fill('/clear');
    await draft(page).press('Enter');
    const commandError = page.locator('.toast-region').getByRole('alert').filter({ hasText: startupActionWait });
    await expect(commandError).toBeVisible();
    await draft(page).press('Escape');
    await page.getByRole('button', { name: 'View Sibling' }).click();
    await expect(commandError).toHaveCount(0);
    await expect(draft(page)).toHaveAttribute('data-prompt-id', 'sibling');
    await expect(draft(page)).toHaveValue('');
    await page.getByRole('button', { name: 'Review waiting prompts' }).click();
    await expect(commandError).toBeVisible();
    await draft(page).fill('Unsent draft');
    // drop the entire workspace from successive snapshots
    for (let snapshot = 0; snapshot < 2; snapshot += 1) {
      await harness.refresh([], false);
      await expect(page.getByRole('tab', { name: new RegExp(`^${harness.label} —`) })).toBeVisible();
      await expect(page.getByText(recoveryNotice)).toBeVisible();
      await expect(draft(page)).toHaveValue('Unsent draft');
      await expect(page.getByLabel('Selected attachments')).toContainText('draft.txt');
    }
    const waiting = await openWaiting(page, 2);
    await expect(waiting).toContainText('First waiting prompt');
    await expect(waiting).toContainText('queued.txt');
    await expect(waiting).toContainText('Second waiting prompt');
    expect(harness.sent).toEqual([]);
    await page.keyboard.press('Escape');
    // rediscover the place and launch a replacement by explicit receipt
    await harness.refresh([], true);
    await launch(page);
    await harness.launchStarted.promise;
    await harness.refresh([harness.agent('unrelated')], true);
    expect(harness.sent).toEqual([]);
    harness.launchReceipt.resolve();
    await harness.refresh([harness.agent('unrelated'), harness.agent(harness.replacementId)], true);
    await expect(draft(page)).toHaveAttribute('data-prompt-id', harness.replacementId);
    await expect(commandError).toHaveCount(0);
    await expect(draft(page)).toHaveValue('Unsent draft');
    await expect(page.getByLabel('Selected attachments')).toContainText('draft.txt');
    const paused = await openWaiting(page, 2);
    await paused.getByRole('button', { name: 'Retry queued prompts' }).click();
    await expect.poll(() => harness.sent).toEqual([
      { path: `/api/agents/${harness.replacementId}/prompt`, body: { prompt: 'First waiting prompt', attachments: [{ name: 'queued.txt', data: Buffer.from('queued bytes').toString('base64') }] } },
      { path: `/api/agents/${harness.replacementId}/prompt`, body: { prompt: 'Second waiting prompt', attachments: [] } }
    ]);
  });
}

// keep browser drafts tied to the exact replacement until its transfer is durable
for (const mode of ['worktree', 'scratch'] as const) {
  test(`holds ${mode} restart drafts until the reported replacement finishes its handover`, async ({ page }) => {
    const harness = await mountPreparingPrompts(page, mode);
    const sibling = harness.agent('sibling', 'Sibling', false);
    await restart(page);
    await harness.restartStarted.promise;
    await attach(page, 'held.txt', 'held bytes');
    await queue(page, 'Send only after transfer');
    await draft(page).fill('Source draft');
    await harness.refresh([sibling], true);
    harness.restartReceipt.resolve('transferring');
    await expect(page.getByRole('alert').filter({ hasText: 'queued work still transferring' })).toBeVisible();
    await expect(draft(page)).toHaveAttribute('data-prompt-id', 'source');
    await expect(draft(page)).toHaveValue('Source draft');

    // seeing the exact replacement confirms launch, while a missing transfer state keeps the draft held
    const replacement = harness.agent(harness.replacementId, 'Replacement');
    await harness.refresh([sibling, replacement], true);
    await expect(draft(page)).toHaveAttribute('data-prompt-id', harness.replacementId);
    await expect(draft(page)).toHaveValue('');
    await page.evaluate(() => { location.hash = '#agent=sibling'; });
    await expect(draft(page)).toHaveAttribute('data-prompt-id', sibling.id);
    await draft(page).fill('Sibling draft');
    await harness.refresh([sibling, { ...replacement, handoverPending: true }], true);
    await expect(draft(page)).toHaveValue('Sibling draft');
    expect(harness.sent).toEqual([]);

    // a transfer state change alone releases exactly one prepared send and preserves sibling selection
    await harness.refresh([sibling, { ...replacement, handoverPending: false }], true);
    await expect(draft(page)).toHaveAttribute('data-prompt-id', sibling.id);
    await expect(draft(page)).toHaveValue('Sibling draft');
    await expect.poll(() => harness.sent).toEqual([{ path: `/api/agents/${harness.replacementId}/prompt`,
      body: { prompt: 'Send only after transfer', attachments: [{ name: 'held.txt', data: Buffer.from('held bytes').toString('base64') }] } }]);
    await page.evaluate(agentId => { location.hash = `#agent=${agentId}`; }, harness.replacementId);
    await expect(draft(page)).toHaveAttribute('data-prompt-id', harness.replacementId);
    await expect(draft(page)).toHaveValue('Source draft');
  });
}

// stopping discovery wait retains queued input for deliberate recovery
test('keeps waiting prompts accessible after stopping a Scratch restart handoff', async ({ page }) => {
  const harness = await mountPreparingPrompts(page, 'scratch', true);
  await restart(page);
  await harness.restartStarted.promise;
  await attach(page, 'held.txt', 'held bytes');
  await queue(page, 'Keep this waiting prompt');
  await harness.refresh([harness.agent('sibling', 'Sibling')], true);
  harness.restartReceipt.resolve('placed');
  await expect(page.getByRole('status').filter({ hasText: `Reconnecting ${harness.label}` })).toBeVisible();
  await page.getByRole('tab', { name: `${harness.label} — Restarting` }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Stop waiting for restart' }).click();
  await expect(page.getByText(recoveryNotice)).toBeVisible();
  await harness.refresh([], false);
  const waiting = await openWaiting(page, 1);
  await expect(waiting).toContainText('Keep this waiting prompt');
  await expect(waiting).toContainText('held.txt');
  await harness.refresh([harness.agent(harness.replacementId)], true);
  await expect(page.getByText(recoveryNotice)).toBeVisible();
  expect(harness.sent).toEqual([]);
});
