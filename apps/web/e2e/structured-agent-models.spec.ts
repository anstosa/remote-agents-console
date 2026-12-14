import { expect, test, type Locator, type Page } from '@playwright/test';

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
type TranscriptStatus = { extension: string[]; contextTokens: number; contextPercent: number; cost: number };

// a console whose Worktree holds one live Pi Agent; every switch and new Conversation it is asked for is recorded
async function mockConsole(page: Page, { attention = 'finished', kind = 'pi', structured = { model: { id: gpt.id, name: gpt.name, effort: 'medium' }, switchable: true }, transcript = [], status, flyoutMarkers = false, stopExpiresInMs = 120_000 }: { attention?: 'working' | 'finished'; kind?: 'pi' | 'omx' | 'codex'; structured?: Structured; transcript?: unknown[]; status?: TranscriptStatus; flyoutMarkers?: boolean; stopExpiresInMs?: number } = {}) {
  const posted: Array<{ path: string; body: unknown }> = [];
  let previewedTerminals: readonly (typeof backgroundTerminals)[number][] = [];
  // serve console fixtures and capture agent mutations
  await page.route('**/api/**', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'POST' && url.pathname.startsWith('/api/agents/')) posted.push({ path: url.pathname, body: request.postDataJSON() as unknown });
    // let the server session control whether the browser shows markers
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device', flyoutMarkers } });
    if (url.pathname === '/api/dashboard') {
      const worktree = { id: 'cora', projectId: 'app', label: 'Cora', path: '/worktrees/cora', main: false, detached: false, locked: false, branch: 'cora', available: true, pinned: true, order: 0 };
      const agent = { id: 'agent-1', transport: 'structured', panel: 'transcript', home: '/worktrees/cora', worktreeId: 'cora', projectId: 'app', worktreeLabel: 'Cora', worktreeOrder: 0, title: '', branch: 'cora', gitStatus: { files: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 }, kind, attention, structured: { lifecycle: 'live', revision: 1, ...structured }, queuedPromptCount: 0 };
      return route.fulfill({ json: { generation: 1, agents: [agent], projects: [{ id: 'app', label: 'App', available: true, worktrees: [worktree] }] } });
    }
    if (url.pathname === '/api/push/public-key') return route.fulfill({ json: {} });
    // expose optional usage and extension details beside the model
    if (url.pathname === '/api/agents/agent-1/transcript') return route.fulfill({ json: { items: transcript, status } });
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
    // native model controls complete without creating a user transcript row
    if (url.pathname === '/api/agents/agent-1/prompt') return route.fulfill({ status: 204, headers: { 'x-rac-prompt-handled': 'true' } });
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
// scope moved controls to the right side of the status line
const statusControls = (page: Page) => page.getByRole('status', { name: 'Status line', exact: true }).locator('.transcript-status-controls');

// measure the painted caret against the actual separator glyph or the pill center
async function expectTopModelMarker(chip: Locator, anchor: 'dot' | 'pill') {
  const marker = chip.locator('.flyout-caret');
  await expect(marker).toBeVisible();
  await expect(marker).toHaveAttribute('aria-hidden', 'true');
  const chipBox = (await chip.boundingBox())!;
  const markerBox = (await marker.boundingBox())!;
  expect(markerBox.y).toBeGreaterThan(chipBox.y);
  expect(markerBox.y - chipBox.y).toBeLessThan(chipBox.height / 3);
  // model-only chips have no effort separator
  if (anchor === 'pill') {
    expect(markerBox.x + markerBox.width / 2).toBeCloseTo(chipBox.x + chipBox.width / 2, 0);
    return markerBox;
  }
  // isolate the dot from the spaces around it and the decoration beside it
  const dot = await chip.locator('.model-chip-separator').evaluate(separator => {
    const text = document.createTreeWalker(separator, NodeFilter.SHOW_TEXT).nextNode()!;
    const index = text.textContent!.indexOf('·');
    const range = document.createRange();
    range.setStart(text, index);
    range.setEnd(text, index + 1);
    const { x, y, width, height } = range.getBoundingClientRect();
    return { x, y, width, height };
  });
  expect(markerBox.x + markerBox.width / 2).toBeCloseTo(dot.x + dot.width / 2, 0);
  expect(markerBox.y + markerBox.height).toBeLessThan(dot.y + dot.height / 2);
  return markerBox;
}

// keep the model marker above the dot before opening and after dismissing the picker
test('the model flyout marker stays above the effort dot', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockConsole(page, { flyoutMarkers: true });
  await page.goto('/');
  const chip = statusControls(page).getByRole('button', { name: 'GPT-5.6 · medium', exact: true });
  const initial = await expectTopModelMarker(chip, 'dot');
  // capture the unfocused pill only when visual evidence is requested
  if (process.env.SHOT_DIR) await chip.screenshot({ path: `${process.env.SHOT_DIR}/model-marker-pill.png` });
  await chip.click();
  const picker = page.getByRole('dialog', { name: 'Model and Effort' });
  await expect(picker.getByRole('button', { name: /Claude Opus/u })).toBeVisible();
  const pickerBox = (await picker.boundingBox())!;
  const chipBox = (await chip.boundingBox())!;
  expect(pickerBox.y + pickerBox.height).toBeLessThan(chipBox.y);
  expect(await expectTopModelMarker(chip, 'dot')).toEqual(initial);
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);
  expect(await expectTopModelMarker(chip, 'dot')).toEqual(initial);
});

// fall back to the top center when there is no effort to separate
test('a model without effort shows its marker at the top center', async ({ page }) => {
  await mockConsole(page, { flyoutMarkers: true, structured: { model: { id: gpt.id, name: gpt.name }, switchable: true } });
  await page.goto('/');
  const chip = statusControls(page).getByRole('button', { name: 'GPT-5.6', exact: true });
  await expect(chip.locator('.model-chip-separator')).toHaveCount(0);
  await expectTopModelMarker(chip, 'pill');
});

// retain the dot and effort when a long model name must truncate
test('a narrow long-model pill keeps its marker aligned and still switches models', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 600 });
  const name = 'Provider model with a long routed display name and a version suffix';
  const posted = await mockConsole(page, { flyoutMarkers: true, structured: { model: { id: gpt.id, name, effort: 'medium' }, switchable: true } });
  await page.goto('/');
  const chip = statusControls(page).getByRole('button', { name: `${name} · medium`, exact: true });
  const nameText = chip.locator('.model-chip-name');
  await expect(nameText).toHaveCSS('text-overflow', 'ellipsis');
  // verify the rendered model text really exceeds its allocated width
  expect(await nameText.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
  const effort = chip.locator('.model-chip-effort');
  await expect(effort).toHaveText('medium');
  const effortBox = (await effort.boundingBox())!;
  const chipBox = (await chip.boundingBox())!;
  expect(effortBox.x + effortBox.width).toBeLessThan(chipBox.x + chipBox.width);
  await expectTopModelMarker(chip, 'dot');
  await chip.click();
  const picker = page.getByRole('dialog', { name: 'Model and Effort' });
  await picker.getByRole('button', { name: /Claude Opus/u }).click();
  await expect(picker).toHaveCount(0);
  expect(posted).toContainEqual({ path: '/api/agents/agent-1/model', body: { model: opus.id } });
});

// preserve model and effort switching from the new status location
test('the model chip opens a picker of Allowed models and switches model and Effort', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const posted = await mockConsole(page);
  await page.goto('/');
  const chip = statusControls(page).getByRole('button', { name: 'GPT-5.6 · medium' });
  await expect(chip).toBeVisible();
  await expect(chip.locator('.flyout-caret')).toBeHidden();
  await expect(panelTitle(page).getByText('GPT-5.6 · medium', { exact: true })).toHaveCount(0);
  const context = (await page.getByText('Context —', { exact: true }).boundingBox())!;
  const model = (await chip.boundingBox())!;
  expect(model.x).toBeGreaterThanOrEqual(context.x + context.width);

  await chip.click();
  const picker = page.getByRole('dialog', { name: 'Model and Effort' });
  await expect(chip.locator('.flyout-caret')).toBeHidden();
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

// working controls retain their existing refusal to switch
test('the picker says to cancel the turn while the Agent works, and switches nothing', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const posted = await mockConsole(page, { attention: 'working' });
  await page.goto('/');
  await statusControls(page).getByRole('button', { name: 'GPT-5.6 · medium' }).click();
  const picker = page.getByRole('dialog', { name: 'Model and Effort' });
  await expect(picker.getByText('Cancel the turn to switch')).toBeVisible();
  await expect(picker.locator('.model-row').nth(1)).toBeDisabled();
  await expect(picker.getByRole('button', { name: 'high', exact: true })).toBeDisabled();
  expect(posted).toEqual([]);
});

// keep the relocated model read-only when switching is unavailable
test('with no Allowed models the chip only shows the model', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await mockConsole(page, { flyoutMarkers: true, structured: { model: { id: 'openai/gpt-5.6', effort: 'off' }, switchable: false } });
  await page.goto('/');
  await expect(statusControls(page).locator('.model-chip')).toHaveText('openai/gpt-5.6 · off');
  await expect(statusControls(page).locator('.flyout-caret')).toHaveCount(0);
  await expect(statusControls(page).getByRole('button', { name: /gpt-5\.6/u })).toHaveCount(0);
});

// compare the effort glyph bounds even when the old plain text is clipped
async function expectPassiveModelEffortFits(chip: Locator, effort: string) {
  const geometry = await chip.evaluate((element, suffix) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    // locate the suffix whether it is split out or still part of the model text
    while (node !== null && !node.textContent?.endsWith(suffix)) node = walker.nextNode();
    // surface missing text separately from clipping
    if (node === null) throw new Error('The model chip has no effort text');
    const textLength = node.textContent!.length;
    const range = document.createRange();
    range.setStart(node, textLength - suffix.length);
    range.setEnd(node, textLength);
    const text = range.getBoundingClientRect();
    const pill = element.getBoundingClientRect();
    return { effortLeft: text.left, effortRight: text.right, pillLeft: pill.left, pillRight: pill.right };
  }, effort);
  expect(geometry.effortRight).toBeGreaterThan(geometry.effortLeft);
  expect(geometry.effortLeft).toBeGreaterThan(geometry.pillLeft);
  expect(geometry.effortRight).toBeLessThan(geometry.pillRight);
  const name = chip.locator('.model-chip-name');
  await expect(name).toHaveCSS('text-overflow', 'ellipsis');
  // trim the model name without shrinking the effort text
  expect(await name.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
  await expect(chip.locator('.model-chip-effort')).toHaveText(effort);
  await expect(chip.locator('.flyout-caret')).toHaveCount(0);
  await expect(chip.getByRole('button')).toHaveCount(0);
}

// expose the complete read-only label while keeping the effort visible
test('a narrow read-only model pill truncates the name but keeps effort visible', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 600 });
  const current = { id: 'provider/long-read-only-model', name: 'Provider model with a long read-only display name and a version suffix', effort: 'high' };
  await mockConsole(page, { flyoutMarkers: true, structured: { model: current, switchable: false } });
  await page.goto('/');
  const controls = statusControls(page);
  const label = `${current.name} · ${current.effort}`;
  const chip = controls.locator('span.model-chip');
  await expect(chip).toHaveText(label);
  await expect(chip).toHaveAttribute('title', current.id);
  await expect(controls.getByRole('button', { name: label, exact: true })).toHaveCount(0);
  await expectPassiveModelEffortFits(chip, current.effort);
});

// preserve pending effort without making a staged setting interactive
test('a narrow pending model pill truncates the name but keeps effort visible', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 600 });
  const pendingModel = { model: 'openrouter/routing-provider-with-a-long-name/next-model-with-a-version-suffix', effort: 'xhigh' };
  await mockConsole(page, { flyoutMarkers: true, kind: 'omx', structured: { model: { id: gpt.id, name: gpt.name, effort: 'medium' }, pendingModel, switchable: true } });
  await page.goto('/');
  const controls = statusControls(page);
  const label = `Next: ${pendingModel.model} · ${pendingModel.effort}`;
  const chip = controls.locator('span.model-chip').filter({ hasText: /^Next: /u });
  await expect(chip).toHaveText(label);
  await expect(chip).toHaveAttribute('title', 'Applies to the next native turn');
  await expect(controls.getByRole('button', { name: label, exact: true })).toHaveCount(0);
  await expectPassiveModelEffortFits(chip, pendingModel.effort);
  await expect(controls.getByRole('button', { name: 'GPT-5.6 · medium', exact: true }).locator('.flyout-caret')).toBeVisible();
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
  await expect(statusControls(page).getByRole('button', { name: 'GPT-5.6 · medium' })).toBeVisible();
  await expect(statusControls(page).getByText('Next: ' + opus.id + ' · high')).toBeVisible();
  await expect(panelTitle(page).getByText(/^Next: /u)).toHaveCount(0);
  await expect(panelTitle(page).getByText('Goal · paused')).toBeVisible();
  await expect(page.getByRole('group', { name: 'Suggested replies' }).getByRole('button', { name: '/goal resume', exact: true })).toBeVisible();
  const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true });
  await prompt.fill('/app');
  const command = page.getByRole('option', { name: /approve/ });
  await expect(command).toBeDisabled();
  await expect(command).toContainText('No verified native action.');
});

// cover compact labels without assuming an unknown mode is default
for (const [current, next, label] of [
  ['default', undefined, undefined],
  ['default', 'Default', undefined],
  ['default', 'DEFAULT', undefined],
  ['default', 'Plan', '→ Plan'],
  ['plan', undefined, 'Plan'],
  ['plan', 'Plan', 'Plan'],
  ['plan', 'plan', 'Plan'],
  ['plan', 'Default', 'Plan → Default'],
  [undefined, 'Plan', '→ Plan'],
  [undefined, 'Default', '→ Default'],
  [undefined, 'constructor', '→ constructor'],
  [undefined, undefined, undefined]
] as const) {
  // exercise the agreed current and staged combinations in the rendered footer
  test(`compact collaboration mode: ${current ?? 'unknown'} → ${next ?? 'unchanged'}`, async ({ page }) => {
    await mockConsole(page, { kind: 'omx', structured: {
      switchable: false,
      collaborationMode: current === undefined ? undefined : { conversationId: 'thread-1', status: 'available', source: 'selected-settings', mode: current },
      pendingCollaborationMode: next
    } });
    await page.goto('/');
    await expect(page.getByRole('log', { name: 'Transcript', exact: true })).toBeVisible();
    const chips = statusControls(page).locator('.model-chip');
    // the default state must not leave even an empty controls wrapper
    if (label === undefined) {
      await expect(statusControls(page)).toHaveCount(0);
    } else {
      await expect(chips).toHaveText([label]);
      await expect(chips).toHaveAttribute('title', /.+/u);
      // matching staged plan remains explicit on hover without adding another visible badge
      if (current === 'plan' && label === 'Plan') await expect(chips).toHaveAttribute('title', 'Plan: Effective subsequent-turn mode reported by the selected native settings update' + (next === undefined ? '' : '\nNext turn: Plan (staged)'));
    }
  });
}

// incomplete readbacks cannot invent a current mode from either the other field or the pending preset
for (const [missing, readback] of [
  ['source', { mode: 'plan' }],
  ['mode', { source: 'active-turn' }]
] as const) {
  // preserve the unconfirmed state even when the target itself is available
  test(`available native mode without ${missing} stays unconfirmed`, async ({ page }) => {
    await mockConsole(page, { kind: 'omx', structured: {
      switchable: false,
      collaborationMode: { conversationId: 'thread-1', status: 'available', ...readback },
      pendingCollaborationMode: 'Default'
    } });
    await page.goto('/');
    const chips = statusControls(page).locator('.model-chip');
    await expect(chips).toHaveText(['→ Default']);
    await expect(chips).toHaveAttribute('title', 'Current mode unconfirmed\nNext turn: Default (staged)');
  });
}

// retain settled provenance while combining the next mode into one compact chip
test('native collaboration chip combines settled current mode with the staged next mode', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockConsole(page, { kind: 'omx', structured: {
    model: { id: gpt.id, name: gpt.name, effort: 'medium' }, switchable: true,
    collaborationMode: { conversationId: 'thread-1', turnId: 'turn-1', status: 'available', source: 'settled-rollout', observationRevision: 'mode-revision', mode: 'default' },
    pendingCollaborationMode: 'Plan'
  } });
  await page.goto('/');
  const controls = statusControls(page);
  await expect(controls.getByText('→ Plan', { exact: true })).toHaveAttribute('title', 'Default: Mode on the last settled native turn\nNext turn: Plan (staged)');
  await expect(controls.locator('span.model-chip')).toHaveCount(1);
  await expect(panelTitle(page).getByText(/^(?:Next mode|Mode) ·/u)).toHaveCount(0);
});

// retain the observed provenance after moving the badge
test('native settings-event collaboration mode stays observed beside the staged next mode', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockConsole(page, { kind: 'omx', structured: {
    model: { id: gpt.id, name: gpt.name, effort: 'medium' }, switchable: true,
    collaborationMode: { conversationId: 'thread-1', turnId: 'settings-1', status: 'available', source: 'settings-event', observationRevision: 'settings-revision', mode: 'plan' },
    pendingCollaborationMode: 'Default'
  } });
  await page.goto('/');
  const controls = statusControls(page);
  await expect(controls.getByText('Plan → Default', { exact: true })).toHaveAttribute('title', 'Plan: Observed from a native settings event; this does not prove a settled or resumed turn mode\nNext turn: Default (staged)');
  await expect(controls.locator('span.model-chip')).toHaveCount(1);
});

// suppress unavailable targets at their new presentation boundary
test('an unavailable native collaboration target is never presented as the current mode', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockConsole(page, { kind: 'omx', structured: {
    model: { id: gpt.id, name: gpt.name, effort: 'medium' }, switchable: true,
    collaborationMode: { conversationId: 'thread-1', turnId: 'missing-turn', status: 'target-unavailable', source: 'active-turn', mode: 'plan' }
  } });
  await page.goto('/');
  await expect(statusControls(page).getByRole('button', { name: 'GPT-5.6 · medium' })).toBeVisible();
  await expect(statusControls(page).locator('span.model-chip')).toHaveCount(0);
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
  await expect(statusControls(page).getByText('Plan', { exact: true })).toHaveAttribute('title', 'Plan: Effective subsequent-turn mode reported by native resume');
  await expect(title.getByText('Observed summary · concise', { exact: true })).toBeVisible();
  await expect(title.getByText('Next summary · none', { exact: true })).toBeVisible();
  await expect(page.getByText(/^(?:Effective mode|Observed mode|Active mode|Next mode|Mode) ·/u)).toHaveCount(0);
});

// exercise current and next settings together in a narrow panel
test('the narrow status line keeps model and mode visible when Context is hidden', async ({ page }) => {
  const viewport = { width: 320, height: 600 };
  await page.setViewportSize(viewport);
  const posted = await mockConsole(page, { kind: 'omx',
    structured: {
      model: { id: gpt.id, name: gpt.name, effort: 'medium' }, switchable: true,
      pendingModel: { model: opus.id, effort: 'high' },
      collaborationMode: { conversationId: 'thread-1', turnId: 'turn-1', status: 'available', source: 'active-turn', mode: 'default' },
      pendingCollaborationMode: 'Plan'
    },
    // crowd the status line without making the transcript unviewable
    status: { contextTokens: 42, contextPercent: 80, cost: 0.125, extension: ['x'.repeat(2000), ...'abcdefgh'.split('')] }
  });
  await page.goto('/');
  const status = page.getByRole('status', { name: 'Status line', exact: true });
  const controls = statusControls(page);
  const chip = controls.getByRole('button', { name: 'GPT-5.6 · medium' });
  const context = status.getByText('Context 42 · 80%', { exact: true });
  const meter = status.getByRole('progressbar', { name: 'Context usage' });
  await expect(context).toBeVisible();
  await expect(meter).toBeVisible();
  await expect(status.getByText('$0.125', { exact: true })).toBeVisible();
  const extensions = status.locator('.transcript-extensions');
  await expect(extensions).toHaveCSS('white-space', 'nowrap');
  // confirm long status text is actually clipped within a single line
  expect(await extensions.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
  await expect(page.getByRole('log', { name: 'Transcript', exact: true })).toBeVisible();
  await expect(controls.locator('.model-chip')).toHaveText(['→ Plan', 'GPT-5.6 · medium', 'Next: ' + opus.id + ' · high']);
  const statusBox = (await status.boundingBox())!;
  // keep the usage track immediately below only the context text on narrow layouts
  const contextBox = (await context.boundingBox())!;
  const meterBox = (await meter.boundingBox())!;
  expect(meterBox.x).toBeCloseTo(contextBox.x, 0);
  expect(meterBox.width).toBeCloseTo(contextBox.width, 0);
  expect(meterBox.width).toBeLessThan(statusBox.width);
  expect(meterBox.height).toBe(1);
  const gap = meterBox.y - (contextBox.y + contextBox.height);
  expect(gap).toBeGreaterThanOrEqual(0);
  expect(gap).toBeLessThanOrEqual(4);
  expect(meterBox.y + meterBox.height).toBeLessThan(statusBox.y + statusBox.height);
  expect((await extensions.boundingBox())!.width).toBeLessThan(statusBox.width);
  // prove the chip boxes stay inside the status row when they wrap
  for (const badge of await controls.locator('.model-chip').all()) {
    const box = (await badge.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(statusBox.x);
    expect(box.x + box.width).toBeLessThanOrEqual(statusBox.x + statusBox.width + 1);
    expect(box.y + box.height).toBeLessThanOrEqual(statusBox.y + statusBox.height + 1);
  }
  // capture the narrow toolbar only when visual evidence is requested
  if (process.env.SHOT_DIR) await status.screenshot({ path: `${process.env.SHOT_DIR}/agent-context-narrow.png` });
  await chip.click();
  const picker = page.getByRole('dialog', { name: 'Model and Effort' });
  await expect(picker.getByRole('button', { name: /Claude Opus/u })).toBeVisible();
  const pickerBox = (await picker.boundingBox())!;
  const chipBox = (await chip.boundingBox())!;
  expect(pickerBox.x).toBeGreaterThanOrEqual(0);
  expect(pickerBox.x + pickerBox.width).toBeLessThanOrEqual(viewport.width);
  expect(pickerBox.y).toBeGreaterThanOrEqual(0);
  expect(pickerBox.y + pickerBox.height).toBeLessThanOrEqual(chipBox.y);
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);

  const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true });
  await prompt.fill('/statusline');
  // dismiss the suggestions before submitting the exact mobile draft
  await prompt.press('Escape');
  await page.getByRole('group', { name: 'Prompt submission controls' }).getByRole('button', { name: 'Queue', exact: true }).click();
  const settings = page.getByRole('region', { name: 'Status line settings' });
  await expect(settings).toBeVisible();
  await settings.getByRole('checkbox', { name: 'Context usage', exact: true }).uncheck();
  await settings.getByRole('checkbox', { name: 'Cost', exact: true }).uncheck();
  await settings.getByRole('checkbox', { name: 'Extension status', exact: true }).uncheck();
  await settings.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(context).toHaveCount(0);
  await expect(meter).toHaveCount(0);
  await expect(extensions).toHaveCount(0);
  await expect(status.getByText('$0.125', { exact: true })).toHaveCount(0);
  await expect(controls.getByText('→ Plan', { exact: true })).toHaveAttribute('title', 'Default: Mode on the active native turn\nNext turn: Plan (staged)');
  await chip.click();
  await expect(picker.getByRole('button', { name: /Claude Opus/u })).toBeVisible();
  // allow focus acknowledgments but never send the browser command to the agent
  expect(posted).not.toContainEqual(expect.objectContaining({ path: '/api/agents/agent-1/prompt' }));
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
