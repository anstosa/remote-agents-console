import { expect, test, type Page } from '@playwright/test';

const gpt = { id: 'openai/gpt-5.6', name: 'GPT-5.6', provider: 'openai', inputPrice: 1.25, outputPrice: 10, contextWindow: 400_000, efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'] };
const opus = { id: 'openrouter/~anthropic/claude-opus-latest', name: 'Claude Opus', provider: 'openrouter', contextWindow: 200_000, efforts: ['off', 'low', 'medium', 'high'] };
const backgroundTerminals = [
  { itemId: 'terminal-build', processId: '41', generation: '00000000-0000-7000-8000-000000000001' },
  { itemId: 'terminal-test', processId: '42', generation: '00000000-0000-7000-8000-000000000002' }
] as const;
const stopOperationId = '00000000-0000-7000-8000-000000000003';
const inventoryAction = { actionId: 'native:literal:stop', actionRevision: 'a'.repeat(43) };
const commitAction = { actionId: 'native:literal:stop', actionRevision: 'b'.repeat(43) };

type Structured = { model?: { id: string; name?: string; effort?: string }; switchable: boolean; nativeCapabilities?: Record<string, boolean>; pendingModel?: { model: string; effort?: string }; collaborationMode?: { conversationId: string; turnId?: string; status: 'available' | 'target-unavailable'; source?: 'active-turn' | 'settled-rollout' | 'settings-event' | 'selected-settings' | 'resumed-settings'; observationRevision?: string; mode?: 'plan' | 'default' }; pendingCollaborationMode?: string; pendingReasoningSummary?: string; observedReasoningSummary?: string; goal?: { status: string; objective: string } };

// a console whose Worktree holds one live Pi Agent; every switch and new Conversation it is asked for is recorded
async function mockConsole(page: Page, { attention = 'finished', kind = 'pi', structured = { model: { id: gpt.id, name: gpt.name, effort: 'medium' }, switchable: true }, transcript = [], stopExpiresInMs = 120_000 }: { attention?: 'working' | 'finished'; kind?: 'pi' | 'omx'; structured?: Structured; transcript?: unknown[]; stopExpiresInMs?: number } = {}) {
  const posted: Array<{ path: string; body: unknown }> = [];
  let previewedTerminals: readonly (typeof backgroundTerminals)[number][] = [];
  await page.route('**/api/**', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'POST' && url.pathname.startsWith('/api/agents/')) posted.push({ path: url.pathname, body: request.postDataJSON() as unknown });
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') {
      const worktree = { id: 'cora', projectId: 'app', label: 'Cora', path: '/worktrees/cora', main: false, detached: false, locked: false, branch: 'cora', available: true, pinned: true, order: 0 };
      const agent = { id: 'agent-1', transport: 'structured', panel: 'transcript', home: '/worktrees/cora', worktreeId: 'cora', projectId: 'app', worktreeLabel: 'Cora', worktreeOrder: 0, title: '', branch: 'cora', gitStatus: { files: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 }, kind, attention, structured: { lifecycle: 'live', revision: 1, ...structured }, queuedPromptCount: 0 };
      return route.fulfill({ json: { generation: 1, agents: [agent], projects: [{ id: 'app', label: 'App', available: true, worktrees: [worktree] }] } });
    }
    if (url.pathname === '/api/push/public-key') return route.fulfill({ json: {} });
    if (url.pathname === '/api/agents/agent-1/transcript') return route.fulfill({ json: { items: transcript } });
    // provide negotiated commands and an exact native operator submit
    if (url.pathname === '/api/agents/agent-1/commands') return route.fulfill({ json: { commands: [
      { value: '/approve', unavailable: 'No verified native action.' },
      { value: '/goal', description: 'View goal', actionRevision: 'goal-revision', descriptor: { rowId: 'literal:goal', actionId: 'native:literal:goal', actionKind: 'read', effectScope: 'conversation', authority: 'operator', precondition: 'idle-or-read', confirmation: 'none' } },
      { value: '/plan', description: 'Select native collaboration mode', actionRevision: 'plan-revision', descriptor: { rowId: 'literal:plan', actionId: 'native:literal:plan', actionKind: 'mutation', effectScope: 'conversation', authority: 'operator', precondition: 'idle', confirmation: 'none' } },
      { value: '/recap', description: 'Create a native recap', actionRevision: 'recap-revision', descriptor: { rowId: 'literal:recap', actionId: 'native:literal:recap', actionKind: 'mutation', effectScope: 'conversation', authority: 'operator', precondition: 'idle', confirmation: 'none' } },
      { value: '/memories', description: 'Read or configure native memory', actionRevision: 'memories-revision', descriptor: { rowId: 'literal:memories', actionId: 'native:literal:memories', actionKind: 'mutation', effectScope: 'conversation', authority: 'operator', precondition: 'idle', confirmation: 'none' } },
      { value: '/stop', description: 'Stop native background terminals', actionRevision: 'stop-revision', descriptor: { rowId: 'literal:stop', actionId: 'native:literal:stop', actionKind: 'mutation', effectScope: 'conversation', authority: 'operator-confirmation', precondition: 'idle', confirmation: 'explicit' } },
      { value: '$plan', description: 'Plan work', actionRevision: 'skill-revision', descriptor: { rowId: 'skill:$plan', actionId: 'native:skill:$plan', actionKind: 'prompt', effectScope: 'conversation', authority: 'operator', precondition: 'idle', confirmation: 'none' } }
    ] } });
    if (url.pathname === '/api/agents/agent-1/native-background-terminals' && request.method() === 'GET') return route.fulfill({ json: { conversationId: 'thread-1', terminals: backgroundTerminals, canPreviewStop: true, nativeAction: inventoryAction } });
    if (url.pathname === '/api/agents/agent-1/native-background-terminals/stop-preview') {
      const body = request.postDataJSON() as { all: boolean; terminals: readonly (typeof backgroundTerminals)[number][] };
      previewedTerminals = body.terminals;
      return route.fulfill({ json: { preview: { conversationId: 'thread-1', all: body.all, terminals: body.terminals, operationId: stopOperationId, expiresInMs: stopExpiresInMs, canCommit: true }, nativeAction: commitAction } });
    }
    if (url.pathname === '/api/agents/agent-1/native-background-terminals/stop-commit') return route.fulfill({ json: { conversationId: 'thread-1', operationId: stopOperationId, terminal: true, complete: true, outcomes: previewedTerminals.map(terminal => ({ terminal, status: 'exit-observed' })) } });
    if (url.pathname === '/api/agents/agent-1/prompt') return route.fulfill({ status: 204 });
    if (url.pathname === '/api/agents/agent-1/models') return route.fulfill({ json: { models: [gpt, opus], current: { model: gpt.id, effort: 'medium' } } });
    if (url.pathname === '/api/agents/agent-1/model' || url.pathname === '/api/agents/agent-1/conversations/new') return route.fulfill({ status: 204 });
    if (url.pathname === '/api/agents/agent-1/conversations') return route.fulfill({ json: { conversations: [], canResume: true } });
    if (url.pathname === '/api/agents/agent-1/prompt-history' || url.pathname === '/api/agents/agent-1/queued-prompts') return route.fulfill({ json: { prompts: [] } });
    if (url.pathname === '/api/agents/agent-1/conversation') return route.fulfill({ json: {} });
    if (url.pathname === '/api/worktrees/cora/notes') return route.fulfill({ json: { notes: [] } });
    if (url.pathname === '/api/worktrees/cora/panes') return route.fulfill({ json: { panes: [] } });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  return posted;
}

const panelTitle = (page: Page) => page.locator('.log-split > .log-output .panel-header-title');

test('the model chip opens a picker of Allowed models and switches model and Effort', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const posted = await mockConsole(page);
  await page.goto('/');
  const chip = panelTitle(page).getByRole('button', { name: 'GPT-5.6 · medium' });
  await expect(chip).toBeVisible();

  await chip.click();
  const picker = page.getByRole('dialog', { name: 'Model and Effort' });
  const rows = picker.locator('.model-row');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('GPT-5.6');
  await expect(rows.nth(0)).toContainText('$1.25 in · $10 out per 1M · 400k context');
  await expect(rows.nth(1)).toContainText('Claude Opus');
  await expect(rows.nth(1)).toContainText('openrouter');
  // unknown pricing is left out, not shown as '?'
  await expect(rows.nth(1).locator('span')).toHaveText('200k context');
  // Effort offers only the current model's levels
  await expect(picker.getByRole('group', { name: 'Effort' }).getByRole('button')).toHaveText(gpt.efforts);
  await expect(picker.getByRole('button', { name: 'medium', exact: true })).toHaveAttribute('aria-pressed', 'true');

  await picker.getByRole('button', { name: 'high', exact: true }).click();
  await expect.poll(() => posted.map(post => post.body)).toEqual([{ model: gpt.id, effort: 'high' }]);
  await chip.click();
  await page.getByRole('dialog', { name: 'Model and Effort' }).locator('.model-row').nth(1).click();
  await expect.poll(() => posted.map(post => post.body)).toEqual([{ model: gpt.id, effort: 'high' }, { model: opus.id }]);
});

test('the picker says to cancel the turn while the Agent works, and switches nothing', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const posted = await mockConsole(page, { attention: 'working' });
  await page.goto('/');
  await panelTitle(page).getByRole('button', { name: 'GPT-5.6 · medium' }).click();
  const picker = page.getByRole('dialog', { name: 'Model and Effort' });
  await expect(picker.getByText('Cancel the turn to switch')).toBeVisible();
  await expect(picker.locator('.model-row').nth(1)).toBeDisabled();
  await expect(picker.getByRole('button', { name: 'high', exact: true })).toBeDisabled();
  expect(posted).toEqual([]);
});

test('with no Allowed models the chip only shows the model', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await mockConsole(page, { structured: { model: { id: 'openai/gpt-5.6', effort: 'off' }, switchable: false } });
  await page.goto('/');
  await expect(panelTitle(page).locator('.model-chip')).toHaveText('openai/gpt-5.6 · off');
  await expect(panelTitle(page).getByRole('button', { name: /gpt-5\.6/u })).toHaveCount(0);
});

test('a Pi Agent starts a new Conversation from the Conversations menu, and its transcript marks a model switch', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const posted = await mockConsole(page, { transcript: [{ id: 'notice-1', kind: 'notice', text: 'Model → Claude Opus, effort medium', tone: 'info' }] });
  await page.goto('/');
  await expect(page.locator('.transcript-notice')).toContainText('Model → Claude Opus, effort medium');

  await page.locator('.log-split > .log-output').getByRole('button', { name: 'Conversations (0)', exact: true }).click();
  await page.getByRole('button', { name: 'New conversation' }).click();
  await expect.poll(() => posted.map(post => post.path)).toEqual(['/api/agents/agent-1/conversations/new']);
  await expect(page.getByRole('button', { name: 'New conversation' })).toHaveCount(0);
});

// native goal and model state are separate from model-generated prose and the current setting
test('native pending model and paused goal are truthful and unsupported commands are disabled', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockConsole(page, { kind: 'omx', structured: {
    model: { id: gpt.id, name: gpt.name, effort: 'medium' }, switchable: true,
    pendingModel: { model: opus.id, effort: 'high' },
    goal: { status: 'paused', objective: 'Finish the current change' },
    nativeCapabilities: { threadGoalSet: true, modelList: true, turnStartModel: true }
  } });
  await page.goto('/');
  await expect(panelTitle(page).getByRole('button', { name: 'GPT-5.6 · medium' })).toBeVisible();
  await expect(panelTitle(page).getByText('Next: ' + opus.id + ' · high')).toBeVisible();
  await expect(panelTitle(page).getByText('Goal · paused')).toBeVisible();
  await expect(page.getByRole('group', { name: 'Suggested replies' }).getByRole('button', { name: '/goal resume', exact: true })).toBeVisible();
  const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true });
  await prompt.fill('/app');
  const command = page.getByRole('option', { name: /approve/ });
  await expect(command).toBeDisabled();
  await expect(command).toContainText('No verified native action.');
});

test('native collaboration chips distinguish settled current mode from the staged next mode', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockConsole(page, { kind: 'omx', structured: {
    model: { id: gpt.id, name: gpt.name, effort: 'medium' }, switchable: true,
    collaborationMode: { conversationId: 'thread-1', turnId: 'turn-1', status: 'available', source: 'settled-rollout', observationRevision: 'mode-revision', mode: 'default' },
    pendingCollaborationMode: 'Plan'
  } });
  await page.goto('/');
  const title = panelTitle(page);
  await expect(title.getByText('Mode · default', { exact: true })).toHaveAttribute('title', 'Mode on the last settled native turn');
  await expect(title.getByText('Next mode · Plan', { exact: true })).toBeVisible();
});

test('native settings-event collaboration mode stays observed beside the staged next mode', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockConsole(page, { kind: 'omx', structured: {
    model: { id: gpt.id, name: gpt.name, effort: 'medium' }, switchable: true,
    collaborationMode: { conversationId: 'thread-1', turnId: 'settings-1', status: 'available', source: 'settings-event', observationRevision: 'settings-revision', mode: 'plan' },
    pendingCollaborationMode: 'Default'
  } });
  await page.goto('/');
  const title = panelTitle(page);
  await expect(title.getByText('Observed mode · plan', { exact: true })).toHaveAttribute('title', 'Observed from a native settings event; this does not prove a settled or resumed turn mode');
  await expect(title.getByText('Mode · plan', { exact: true })).toHaveCount(0);
  await expect(title.getByText('Next mode · Default', { exact: true })).toBeVisible();
});

test('an unavailable native collaboration target is never presented as the current mode', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockConsole(page, { kind: 'omx', structured: {
    model: { id: gpt.id, name: gpt.name, effort: 'medium' }, switchable: true,
    collaborationMode: { conversationId: 'thread-1', turnId: 'missing-turn', status: 'target-unavailable', mode: 'plan' }
  } });
  await page.goto('/');
  await expect(panelTitle(page).getByText(/^Mode ·/u)).toHaveCount(0);
});

// selected and resumed stock settings are effective for subsequent turns, not an invented settled turn
test('native effective Plan and reasoning-summary badges report exact settings evidence', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockConsole(page, { kind: 'codex', structured: {
    model: { id: gpt.id, name: gpt.name, effort: 'medium' }, switchable: true,
    collaborationMode: { conversationId: 'thread-1', status: 'available', source: 'resumed-settings', mode: 'plan' },
    observedReasoningSummary: 'concise', pendingReasoningSummary: 'none'
  } });
  await page.goto('/');
  const title = panelTitle(page);
  await expect(title.getByText('Effective mode · plan', { exact: true })).toHaveAttribute('title', 'Effective subsequent-turn mode reported by native resume');
  await expect(title.getByText('Observed summary · concise', { exact: true })).toBeVisible();
  await expect(title.getByText('Next summary · none', { exact: true })).toBeVisible();
  await expect(title.getByText('Mode · plan', { exact: true })).toHaveCount(0);
});

test('exact native operator rows carry their loaded action token while typed skills stay prompts', async ({ page }) => {
  const posted = await mockConsole(page, { kind: 'omx' });
  await page.goto('/');
  const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true });
  await prompt.fill('/goal');
  await prompt.press('Enter');
  await prompt.press('Enter');
  await expect.poll(() => posted.filter(post => post.path === '/api/agents/agent-1/prompt').map(post => post.body)).toEqual([{ prompt: '/goal', attachments: [], nativeAction: { actionId: 'native:literal:goal', actionRevision: 'goal-revision' } }]);
  await prompt.fill('$plan');
  await prompt.press('Enter');
  await prompt.press('Enter');
  await expect.poll(() => posted.filter(post => post.path === '/api/agents/agent-1/prompt').map(post => post.body)).toEqual([
    { prompt: '/goal', attachments: [], nativeAction: { actionId: 'native:literal:goal', actionRevision: 'goal-revision' } },
    { prompt: '$plan', attachments: [] }
  ]);
});

test('plan recap and memory commands carry only their exact loaded native action token', async ({ page }) => {
  const posted = await mockConsole(page, { kind: 'omx' });
  await page.goto('/');
  const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true });
  // arguments remain server-validated while the browser binds the catalog row identity
  for (const command of ['/plan on', '/recap', '/memories enabled']) {
    await prompt.fill(command);
    await prompt.press('Enter');
    await prompt.press('Enter');
  }
  await expect.poll(() => posted.filter(post => post.path === '/api/agents/agent-1/prompt').map(post => post.body)).toEqual([
    { prompt: '/plan on', attachments: [], nativeAction: { actionId: 'native:literal:plan', actionRevision: 'plan-revision' } },
    { prompt: '/recap', attachments: [], nativeAction: { actionId: 'native:literal:recap', actionRevision: 'recap-revision' } },
    { prompt: '/memories enabled', attachments: [], nativeAction: { actionId: 'native:literal:memories', actionRevision: 'memories-revision' } }
  ]);
});

test('stop requires an empty initial selection, exact preview, and separate confirmation', async ({ page }) => {
  const posted = await mockConsole(page, { kind: 'omx' });
  const stopPosts = () => posted.filter(call => call.path.includes('/native-background-terminals/'));
  await page.goto('/');
  const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true });
  await prompt.fill('/stop');
  await prompt.press('Enter');
  await prompt.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Stop background terminals' });
  await expect(dialog).toBeVisible();
  const choices = dialog.getByRole('checkbox');
  await expect(choices).toHaveCount(3);
  // the all row and every exact terminal start unchecked
  await expect(choices.nth(0)).not.toBeChecked();
  await expect(choices.nth(1)).not.toBeChecked();
  await expect(choices.nth(2)).not.toBeChecked();
  await expect(dialog.getByRole('button', { name: 'Preview stop' })).toBeDisabled();
  expect(stopPosts()).toEqual([]);

  await choices.nth(1).check();
  await dialog.getByRole('button', { name: 'Preview stop' }).click();
  await expect(dialog.getByRole('heading', { name: 'Confirm exact stop' })).toBeVisible();
  await expect.poll(stopPosts).toEqual([{ path: '/api/agents/agent-1/native-background-terminals/stop-preview', body: { all: false, terminals: [backgroundTerminals[0]], nativeAction: inventoryAction } }]);
  await dialog.getByRole('button', { name: 'Confirm stop of 1 terminal' }).click();
  await expect(dialog.getByText('Stopped 1 background terminal.')).toBeVisible();
  await expect.poll(stopPosts).toEqual([
    { path: '/api/agents/agent-1/native-background-terminals/stop-preview', body: { all: false, terminals: [backgroundTerminals[0]], nativeAction: inventoryAction } },
    { path: '/api/agents/agent-1/native-background-terminals/stop-commit', body: { operationId: stopOperationId, confirmed: true, nativeAction: commitAction } }
  ]);
  expect(posted.some(call => call.path === '/api/agents/agent-1/prompt')).toBe(false);
});

test('an expired stop preview disables confirmation without retrying or committing', async ({ page }) => {
  const posted = await mockConsole(page, { kind: 'omx', stopExpiresInMs: 25 });
  const stopPosts = () => posted.filter(call => call.path.includes('/native-background-terminals/'));
  await page.goto('/');
  const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true });
  await prompt.fill('/stop');
  await prompt.press('Enter');
  await prompt.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Stop background terminals' });
  await dialog.getByRole('checkbox').nth(1).check();
  await dialog.getByRole('button', { name: 'Preview stop' }).click();
  await expect(dialog.getByText('This preview expired. Close the dialog and load a new terminal inventory.')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Confirm stop of 1 terminal' })).toBeDisabled();
  expect(stopPosts()).toHaveLength(1);
  expect(stopPosts()[0]?.path).toBe('/api/agents/agent-1/native-background-terminals/stop-preview');
});
