import { expect, test, type Page } from '@playwright/test';
import { dashboardSocketReady, emitDashboard, installDashboardSocket } from './dashboard-socket-fixture.js';

// A structured (Pi) Agent's composer: Steer while it works, its pending steers, the steers a cancel
// gives back, its paged Inline questions, and text it offers for the draft.

type Question = { id: string; text: string; permission?: true; detail?: string; field: { kind: 'choice'; choices: string[] } | { kind: 'text'; multiline: boolean; prefill?: string; placeholder?: string }; expiresAt?: number; nativeFields?: Array<{ id: string; header: string; question: string; options: Array<{ label: string; description: string }>; isOther: boolean; isSecret: boolean }> };
type Structured = { lifecycle?: 'starting' | 'live'; questions?: Question[]; steers?: string[]; draft?: { id: number; text: string } };

// stub a console whose one Worktree runs a Pi Agent that can steer; steers, cancels and answers are recorded
async function mockPi(page: Page, { attention = 'working', structured = {}, cancelled = [] }: { attention?: 'working' | 'finished' | 'question'; structured?: Structured; cancelled?: string[] } = {}) {
  const posts: Array<{ path: string; body: unknown }> = [];
  await page.route('**/api/**', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'POST' && /^\/api\/agents\/agent-1\/(?:steer|cancel|question|prompt|conversations\/new)$/u.test(url.pathname)) {
      posts.push({ path: url.pathname.slice('/api/agents/agent-1/'.length), body: request.postData() === null ? undefined : request.postDataJSON() as unknown });
      return url.pathname.endsWith('/cancel') ? route.fulfill({ json: { steers: cancelled } }) : route.fulfill({ status: 204 });
    }
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') {
      const worktree = { id: 'cora', projectId: 'app', label: 'Cora', path: '/worktrees/cora', main: false, detached: false, locked: false, branch: 'cora', available: true, pinned: true, order: 0 };
      const questions = structured.questions ?? [];
      const shaped = questions.map(question => ({ ...question, source: 'structured', choices: question.field.kind === 'choice' ? question.field.choices : [] }));
      const agent = { id: 'agent-1', transport: 'structured', panel: 'transcript', home: '/worktrees/cora', worktreeId: 'cora', projectId: 'app', worktreeLabel: 'Cora', worktreeOrder: 0, title: '', branch: 'cora', kind: 'pi', attention, ...(shaped[0] === undefined ? {} : { question: shaped[0] }), structured: { lifecycle: 'live', revision: 1, ...structured, ...(shaped.length === 0 ? {} : { questions: shaped }) }, queuedPromptCount: 0 };
      const pi = { launchable: true, program: '/node', stateSource: 'reported', turnCapture: true, conversations: false, naming: false, inlineQuestions: true, steer: true, commands: false, sandbox: false };
      return route.fulfill({ json: { generation: 1, adapters: { pi: { ...pi, transport: 'structured', transports: { structured: pi } } }, agents: [agent], projects: [{ id: 'app', label: 'App', available: true, worktrees: [worktree] }] } });
    }
    if (url.pathname === '/api/agents/agent-1/transcript') return route.fulfill({ json: { items: [], earlier: 0, status: { extension: [] } } });
    if (url.pathname === '/api/push/public-key') return route.fulfill({ json: {} });
    if (url.pathname === '/api/agents/agent-1/prompt-history') return route.fulfill({ json: { prompts: [] } });
    if (url.pathname === '/api/agents/agent-1/queued-prompts') return route.fulfill({ json: { prompts: [] } });
    if (url.pathname === '/api/agents/agent-1/conversation') return route.fulfill({ json: {} });
    if (url.pathname === '/api/worktrees/cora/notes') return route.fulfill({ json: { notes: [] } });
    if (url.pathname === '/api/worktrees/cora/panes') return route.fulfill({ json: { panes: [] } });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  return posts;
}

const composer = (page: Page) => page.getByRole('region', { name: 'Prompt composer' });
const prompt = (page: Page) => composer(page).getByRole('textbox', { name: 'Prompt' });

test('while the Agent works, Alt+Enter steers it with the draft and the pending steers show apart from the queue', async ({ page }) => {
  const posts = await mockPi(page, { structured: { steers: ['Use tabs'] } });
  await page.goto('/');
  await expect(composer(page).getByRole('status')).toHaveText('1 steer pending');
  await expect(composer(page).getByRole('button', { name: 'Alt+Enter steers' })).toBeDisabled();

  await prompt(page).fill('And add tests');
  await prompt(page).press('Alt+Enter');
  await expect.poll(() => posts).toEqual([{ path: 'steer', body: { prompt: 'And add tests' } }]);
  await expect(prompt(page)).toHaveValue('');

  // the queue flyout opens on the pending steers alone, marked as not queued
  await composer(page).getByRole('button', { name: 'Queued prompts (0)' }).click();
  const steers = page.getByLabel('Pending steers');
  await expect(steers).toContainText('held by the agent, not in the queue');
  await expect(steers.getByRole('listitem')).toHaveText(['Use tabs']);
});

test('the Steer hint is tappable and steers the draft', async ({ page }) => {
  const posts = await mockPi(page);
  await page.goto('/');
  await prompt(page).fill('Stop and explain');
  await composer(page).getByRole('button', { name: 'Alt+Enter steers' }).click();
  await expect.poll(() => posts).toEqual([{ path: 'steer', body: { prompt: 'Stop and explain' } }]);
});

test('an idle Agent offers no Steer', async ({ page }) => {
  await mockPi(page, { attention: 'finished' });
  await page.goto('/');
  await expect(prompt(page)).toBeVisible();
  await expect(composer(page).getByRole('button', { name: 'Alt+Enter steers' })).toHaveCount(0);
});

test('cancelling puts the steers the Agent dropped back in the composer', async ({ page }) => {
  const posts = await mockPi(page, { structured: { steers: ['Use tabs'] }, cancelled: ['Use tabs'] });
  await page.goto('/');
  await prompt(page).fill('My draft');
  await page.getByRole('button', { name: 'Cancel agent' }).click();
  await expect(prompt(page)).toHaveValue('Use tabs\n\nMy draft');
  expect(posts.map(post => post.path)).toEqual(['cancel']);
});

test('several open questions page one at a time: a choice, a text answer from its prefill with a countdown, and Dismiss', async ({ page }) => {
  // keep browser startup latency out of the countdown assertion
  const now = Date.now();
  await page.clock.setFixedTime(now);
  const expiresAt = now + 90_000;
  const posts = await mockPi(page, { attention: 'question', structured: { questions: [
    { id: 'q1', text: 'Which branch?', field: { kind: 'choice', choices: ['main', 'dev'] } },
    { id: 'q2', text: 'Commit message?', field: { kind: 'text', multiline: true, prefill: 'Fix the badge' }, expiresAt },
    { id: 'q3', text: 'Push now?', field: { kind: 'choice', choices: ['Yes', 'No'] } }
  ] } });
  await page.goto('/');
  const box = page.getByRole('region', { name: 'Agent question' });
  await expect(box).toContainText('Which branch?');
  await expect(box).toContainText('1 of 3');
  await box.getByRole('button', { name: /dev/u }).click();
  await box.getByRole('button', { name: 'next' }).click();

  await expect(box).toContainText('Commit message?');
  await expect(box).toContainText('2 of 3');
  await expect(box.getByRole('timer')).toHaveText('· 90s left');
  const answer = box.getByRole('textbox', { name: 'Answer' });
  await expect(answer).toHaveValue('Fix the badge');
  await answer.fill('Fix the empty badge');
  await box.getByRole('button', { name: 'Answer' }).click();
  await box.getByRole('button', { name: 'next' }).click();

  await expect(box).toContainText('Push now?');
  await expect(box.getByRole('timer')).toHaveCount(0);
  await box.getByRole('button', { name: 'Dismiss' }).click();
  await expect.poll(() => posts).toEqual([
    { path: 'question', body: { questionId: 'q1', index: 1 } },
    { path: 'question', body: { questionId: 'q2', text: 'Fix the empty badge' } },
    { path: 'question', body: { questionId: 'q3', dismiss: true } }
  ]);
});

// keep a rejected text answer editable and retire the error on a successful retry
test('clears a question answer error when the same answer is retried successfully', async ({ page }) => {
  await installDashboardSocket(page);
  const field = { kind: 'text', multiline: true } as const;
  await mockPi(page, { attention: 'question', structured: { questions: [{ id: 'answer-retry', text: 'What should change?', field }] } });
  // expose a controllable dashboard stream for question retirement
  await page.route('**/api/dashboard/ticket', route => route.fulfill({ json: { ticket: 'dashboard-ticket' } }));
  const payload = { questionId: 'answer-retry', text: 'Keep the current layout' };
  let attempts = 0;
  // reject the first answer and accept the identical retry
  await page.route('**/api/agents/agent-1/question', route => {
    expect(route.request().postDataJSON()).toEqual(payload);
    attempts += 1;
    return route.fulfill({ status: attempts === 1 ? 409 : 204 });
  });
  // capture the initial question so only the answer state needs updating
  const initialDashboard = page.waitForResponse(response => new URL(response.url()).pathname === '/api/dashboard');
  await page.goto('/');
  const dashboard = await (await initialDashboard).json();
  await expect.poll(() => dashboardSocketReady(page)).toBe(true);
  const question = page.getByRole('region', { name: 'Agent question' });
  const answer = question.getByRole('textbox', { name: 'Answer' });
  const send = question.getByRole('button', { name: 'Answer' });
  const toast = page.locator('.toast-region').getByRole('alert');
  await answer.fill(payload.text);
  await send.click();
  await expect(toast).toContainText('Unable to send this answer.');
  await expect(question.getByRole('alert')).toHaveCount(0);
  await expect(answer).toHaveValue(payload.text);

  // observe acceptance before projecting the resolved question
  const accepted = page.waitForResponse(response => new URL(response.url()).pathname === '/api/agents/agent-1/question' && response.status() === 204);
  await send.click();
  await accepted;
  await expect(toast).toHaveCount(0);
  const agent = dashboard.agents[0];
  await emitDashboard(page, { ...dashboard, generation: 2, agents: [{ ...agent, attention: 'finished', question: undefined, structured: { ...agent.structured, questions: [] } }] });
  await expect(question).toHaveCount(0);
  expect(attempts).toBe(2);
});

test('text the Agent offers fills an empty composer', async ({ page }) => {
  await mockPi(page, { attention: 'finished', structured: { draft: { id: 1, text: 'Suggested next step' } } });
  await page.goto('/');
  await expect(prompt(page)).toHaveValue('Suggested next step');
});

test('text the Agent offers never replaces a draft', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('remote-agent-console:prompt-draft:agent-1', 'My own draft'));
  await mockPi(page, { attention: 'finished', structured: { draft: { id: 1, text: 'Suggested next step' } } });
  await page.goto('/');
  await expect(prompt(page)).toHaveValue('My own draft');
});

// clear submits only its command while preserving the current draft
for (const attention of ['finished', 'working'] as const) {
  // cover both immediate and queued admission from the power menu
  test(`Clear submits only /clear while the agent is ${attention}`, async ({ page }) => {
    const posts = await mockPi(page, { attention });
    await page.goto('/');
    await prompt(page).fill('Keep my draft');
    await composer(page).locator('input[type="file"]').setInputFiles({ name: 'draft.txt', mimeType: 'text/plain', buffer: Buffer.from('Draft attachment') });
    await page.getByRole('button', { name: 'Agent power options' }).click();
    await page.getByRole('menu', { name: 'Agent power options' }).getByRole('menuitem', { name: 'Clear' }).click();
    await expect.poll(() => posts).toEqual([{ path: 'prompt', body: { prompt: '/clear', attachments: [] } }]);
    await expect(page.getByRole('status').filter({ hasText: '/clear submitted' })).toBeVisible();
    await expect(prompt(page)).toHaveValue('Keep my draft');
    await expect(composer(page).getByRole('button', { name: 'Remove draft.txt' })).toBeVisible();
  });
}

// intrinsic choice menus must not stretch the summary form's reading width
for (const width of [1280, 390, 208]) {
  test(`Compact form retains a readable viewport-bounded width at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const posts = await mockPi(page, { attention: 'finished' });
    await page.goto('/');
    await page.getByRole('button', { name: 'Agent power options' }).click();
    await page.getByRole('menuitem', { name: 'Compact…', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Compact the conversation' });
    await expect(dialog.getByRole('textbox', { name: /Instructions for the summary/u })).toBeVisible();
    // resize observation settles the placement after switching menu pages
    await expect.poll(async () => (await dialog.boundingBox())!.width).toBeLessThanOrEqual(Math.min(352, width - 16) + 1);
    const bounds = (await dialog.boundingBox())!;
    expect(bounds.width).toBeGreaterThan(width === 208 ? 180 : 300);
    expect(bounds.x).toBeGreaterThanOrEqual(7);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width - 7);
    expect(bounds.y).toBeGreaterThanOrEqual(7);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(893);
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    expect(posts).toEqual([]);
  });
}

// native multi-field answers are a single explicit submission with no preselected choice
for (const width of [1280, 390]) {
  test(`submits a complete native question set on ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const nativeFields = [{ id: 'colour', header: 'Colour', question: 'Choose a colour', options: [{ label: 'Blue', description: '' }, { label: 'Green', description: '' }], isOther: false, isSecret: false }, { id: 'reason', header: 'Reason', question: 'Explain your choice', options: [], isOther: true, isSecret: false }];
    const posts = await mockPi(page, { attention: 'question', structured: { questions: [{ id: 'native-set', text: 'Agent question', field: { kind: 'text', multiline: false }, nativeFields }] } });
    await page.goto('/');
    const question = page.getByRole('region', { name: 'Agent question' });
    await expect(question).toBeVisible();
    await expect(question.getByRole('button', { name: 'Submit answers' })).toBeDisabled();
    await expect(question.getByRole('radio', { name: 'Blue' })).not.toBeChecked();
    await expect(question.getByRole('button', { name: 'Dismiss' })).toHaveCount(0);
    await question.getByRole('radio', { name: 'Blue' }).check();
    await expect(question.getByRole('button', { name: 'Submit answers' })).toBeDisabled();
    await question.getByRole('textbox', { name: 'Reason answer' }).fill('fixture answer');
    await question.getByRole('button', { name: 'Submit answers' }).click();
    await expect.poll(() => posts).toEqual([{ path: 'question', body: { questionId: 'native-set', answers: { colour: 'Blue', reason: 'fixture answer' } } }]);
    await expect(question.getByRole('status')).toHaveText('Answer accepted. Waiting for agent confirmation.');
  });
}

// retain permission identity and preview in the native aggregate form on desktop and mobile
for (const width of [1280, 390]) {
  test(`shows exact native approval preview with explicit controls on ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const choices = ['Approve once', 'Decline', 'Cancel'];
    const nativeFields = [{ id: 'decision', header: 'Approval', question: 'Approve this command?', options: choices.map(label => ({ label, description: '' })), isOther: false, isSecret: false }];
    const posts = await mockPi(page, { attention: 'question', structured: { questions: [{ id: 'native-approval', text: 'Approve this command?', permission: true, detail: 'pwd', field: { kind: 'choice', choices }, nativeFields }] } });
    await page.goto('/');
    const form = page.getByRole('region', { name: 'Permission request' });
    await expect(form).toBeVisible();
    await expect(form.locator('.question-detail')).toHaveText('pwd');
    await expect(form.getByRole('button', { name: 'Submit answer' })).toBeDisabled();
    // prove that no decision was automatically selected
    for (const choice of choices) await expect(form.getByRole('radio', { name: choice, exact: true })).not.toBeChecked();
    await form.getByRole('radio', { name: 'Decline', exact: true }).check();
    await form.getByRole('button', { name: 'Submit answer' }).click();
    await expect.poll(() => posts).toEqual([{ path: 'question', body: { questionId: 'native-approval', answers: { decision: 'Decline' } } }]);
  });
}

// clear admission preserves drafts and prepared queue ownership
for (const clearSucceeds of [true, false]) {
  // preserve input after either server admission outcome
  test(`preserves drafts and prepared prompts during clear with success=${clearSucceeds}`, async ({ page }) => {
    const posts = await mockPi(page, { attention: 'finished', structured: { lifecycle: 'starting' } });
    const { promise: clearing, resolve: finishClear } = Promise.withResolvers<void>();
    await page.route('**/api/agents/agent-1/prompt', async route => {
      posts.push({ path: 'prompt', body: route.request().postDataJSON() });
      await clearing;
      return route.fulfill({ status: clearSucceeds ? 204 : 409, ...(clearSucceeds ? { headers: { 'x-rac-prompt-confirmation': 'queue' } } : { json: { error: 'Clear failed' } }) });
    });
    await page.goto('/');
    // keep an existing batch held by the unchanged startup state
    for (const text of ['Prepared first', 'Prepared second']) {
      await prompt(page).fill(text);
      await composer(page).getByRole('button', { name: 'Queue', exact: true }).click();
    }
    await prompt(page).fill('Original draft');
    await page.getByRole('button', { name: 'Agent power options' }).click();
    await page.getByRole('menuitem', { name: 'Clear', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Submitting /clear' })).toBeVisible();
    await expect(prompt(page)).toHaveValue('Original draft');
    await prompt(page).fill('Edited while submitting');
    finishClear();
    const feedback = page.getByRole(clearSucceeds ? 'status' : 'alert').filter({ hasText: clearSucceeds ? '/clear queued' : '/clear could not be submitted' });
    await expect(feedback).toBeVisible();
    await expect(prompt(page)).toHaveValue('Edited while submitting');
    await composer(page).getByRole('button', { name: 'Queued prompts (2)' }).click();
    const waiting = page.getByLabel('Queued prompts', { exact: true });
    await expect(waiting.locator('.queued-prompt-copy')).toHaveText(['Prepared first', 'Prepared second']);
    await expect(waiting.getByRole('status')).toHaveText('Waiting for the agent to be ready.');
    await expect(waiting.getByRole('button', { name: 'Retry queued prompts' })).toHaveCount(0);
    expect(posts).toEqual([{ path: 'prompt', body: { prompt: '/clear', attachments: [] } }]);
  });
}

// unavailable power pages cannot reappear after a working turn
test('working transitions discard stale Compact instructions and return to the root', async ({ page }) => {
  await installDashboardSocket(page);
  await mockPi(page, { attention: 'finished' });
  await page.route('**/api/dashboard/ticket', route => route.fulfill({ json: { ticket: 'dashboard-ticket' } }));
  const initialDashboard = page.waitForResponse(response => new URL(response.url()).pathname === '/api/dashboard');
  await page.goto('/');
  const dashboard = await (await initialDashboard).json();
  await expect.poll(() => dashboardSocketReady(page)).toBe(true);
  await page.getByRole('button', { name: 'Agent power options' }).click();
  await page.getByRole('menuitem', { name: 'Compact…', exact: true }).click();
  const instructions = page.getByRole('textbox', { name: /Instructions for the summary/u });
  await instructions.fill('Old instructions');
  await emitDashboard(page, { ...dashboard, generation: 2, agents: [{ ...dashboard.agents[0], attention: 'working' }] });
  const menu = page.getByRole('menu', { name: 'Agent power options' });
  await expect(menu.getByRole('menuitem')).toHaveText(['Clear']);
  await emitDashboard(page, { ...dashboard, generation: 3 });
  await expect(menu.getByRole('menuitem', { name: 'Compact…', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Compact the conversation' })).toHaveCount(0);
  await menu.getByRole('menuitem', { name: 'Compact…', exact: true }).click();
  await expect(instructions).toHaveValue('');
});

// exercise held-row controls with and without already accepted server work
for (const serverCount of [0, 2]) {
  test(`edits and cancels held prompts with ${serverCount} accepted rows`, async ({ page }) => {
    const posts = await mockPi(page, { attention: 'finished', structured: { lifecycle: 'starting' } });
    const accepted = Array.from({ length: serverCount }, (_, index) => ({ id: `accepted-${index}`, text: `Accepted ${index + 1}`, createdAt: '2026-12-27T00:00:00.000Z' }));
    await page.route('**/api/agents/agent-1/queued-prompts', route => route.fulfill({ json: { prompts: accepted } }));
    await page.route('**/api/agents/agent-1/queued-prompts/**', route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const id = path.split('/')[5];
      const index = accepted.findIndex(row => row.id === id);
      // preserve real server-queue order changes alongside local mutations
      if (request.method() === 'POST' && path.endsWith('/move')) {
        const direction = request.postDataJSON().direction;
        const target = index + (direction === 'earlier' ? -1 : 1);
        // reject an impossible server move rather than mutating the held queue
        if (index < 0 || target < 0 || target >= accepted.length) return route.fulfill({ status: 409 });
        [accepted[index], accepted[target]] = [accepted[target]!, accepted[index]!];
        return route.fulfill({ json: { prompts: accepted } });
      }
      return route.fulfill({ status: 404 });
    });
    await page.goto('/');
    // retain local rows while the agent is starting
    for (const text of ['Held first', 'Held second']) {
      await prompt(page).fill(text);
      await composer(page).getByRole('button', { name: 'Queue', exact: true }).click();
    }
    await page.getByRole('button', { name: `Queued prompts (${serverCount + 2})` }).click();
    const menu = page.getByLabel('Queued prompts', { exact: true });
    const rows = menu.locator('.queued-prompt-copy');
    // accepted and held work have a fixed boundary but each queue can reorder internally
    if (serverCount > 0) {
      await expect(menu.getByRole('button', { name: 'Move queued prompt later: Accepted 2' })).toBeDisabled();
      await expect(menu.getByRole('button', { name: 'Move queued prompt earlier: Held first' })).toBeDisabled();
      await menu.getByRole('button', { name: 'Move queued prompt earlier: Accepted 2' }).click();
      await expect(rows.first()).toHaveText('Accepted 2');
    }
    await menu.getByRole('button', { name: 'Move queued prompt earlier: Held second' }).click();
    await expect(rows.nth(serverCount)).toHaveText('Held second');
    await menu.getByRole('button', { name: 'Held first', exact: true }).click();
    await menu.getByRole('textbox', { name: 'Edit queued prompt: Held first' }).fill('Edited held prompt');
    await menu.getByRole('button', { name: 'Save queued prompt changes: Held first' }).click();
    await expect(rows.last()).toHaveText('Edited held prompt');
    await menu.getByRole('button', { name: 'Cancel queued prompt: Held second' }).click();
    await expect(menu).toBeVisible();
    await expect(rows).toHaveCount(serverCount + 1);
    await menu.getByRole('button', { name: 'Cancel queued prompt: Edited held prompt' }).click();
    expect(posts).toEqual([]);
    // only the final row closes the flyout and disables its empty toggle
    if (serverCount === 0) {
      await expect(menu).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Queued prompts (0)' })).toBeDisabled();
      await expect(prompt(page)).toHaveValue('');
    } else {
      await expect(menu).toBeVisible();
      await expect(rows).toHaveText(['Accepted 2', 'Accepted 1']);
      await expect(menu.getByRole('button', { name: 'Move queued prompt later: Accepted 1' })).toBeDisabled();
    }
  });
}
