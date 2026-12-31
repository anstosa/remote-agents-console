import { expect, test, type Page } from '@playwright/test';
import { dashboardSocketReady, emitDashboard, installDashboardSocket } from './dashboard-socket-fixture.js';

type PromptRow = { id: string; text: string; createdAt: string; promptId?: string; kind?: string; role?: string; steer?: true };
const promptText = 'Repeat this prompt';
const worktree = { id: 'cora', projectId: 'app', label: 'Cora', path: '/worktrees/cora', main: false, detached: false, locked: false, branch: 'cora', available: true, pinned: true, order: 0 };
const companionNote = { id: 'note-identifier-001', title: 'Reference note', text: 'Keep this split open while minimizing the agent.' };
// give queue and transcript fixtures the same submitted text but independent identities
const row = (id: string, promptId?: string): PromptRow => ({ id, text: promptText, createdAt: '2026-12-14T20:00:00.000Z', ...(promptId === undefined ? {} : { promptId }), kind: 'message', role: 'user' });

// control each acknowledgment surface without waiting for an agent or a real socket
async function mockSubmission(page: Page, structured = false) {
  await installDashboardSocket(page);
  const state = {
    prompts: [] as unknown[], answers: [] as unknown[], lifecycleRequests: [] as string[], cancellations: [] as string[],
    revision: 1, queue: [row('old-queue')], history: [row('old-history')], transcript: [row('old-message', 'old-prompt')],
    queueFailure: false, historyFailure: false, transcriptFailure: false,
    attention: 'finished' as 'working' | 'finished', question: undefined as 'choice' | 'native' | undefined,
    status: 204, handled: false, uiUpdate: false
  };
  let releasePost!: () => void;
  let releaseQueue!: () => void;
  let releaseAnswer!: () => void;
  const postGate = new Promise<void>(resolve => { releasePost = resolve; });
  const queueGate = new Promise<void>(resolve => { releaseQueue = resolve; });
  const answerGate = new Promise<void>(resolve => { releaseAnswer = resolve; });
  // keep dashboard revisions explicit so transcript fetches are deterministic
  const dashboard = () => ({
    generation: state.revision,
    agents: [{
      id: 'agent-1', panel: structured ? 'transcript' : 'terminal', kind: structured ? 'codex' : 'claude',
      home: worktree.path, worktreeId: worktree.id, projectId: worktree.projectId, title: 'Ready',
      attention: state.question === undefined ? state.attention : 'question', queuedPromptCount: state.queue.length,
      ...(state.question === undefined ? {} : { question: {
        id: 'approval', text: 'Allow this operation?', permission: true, source: structured ? 'structured' : 'parsed',
        field: { kind: 'choice', choices: ['Allow', 'Deny'] },
        ...(state.question === 'native' ? { nativeFields: [{ id: 'reason', header: 'Reason', question: 'Explain your decision', options: [], isOther: true, isSecret: false }] } : {})
      } }),
      ...(structured ? { structured: { lifecycle: 'live', revision: state.revision } } : {})
    }],
    projects: [{ id: worktree.projectId, label: 'App', available: true, worktrees: [worktree] }]
  });
  // publish a new dashboard revision through the live socket
  const publish = async () => {
    state.revision += 1;
    await expect.poll(() => dashboardSocketReady(page)).toBe(true);
    await emitDashboard(page, dashboard());
  };
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    // serve a local authenticated console and its static composer resources
    if (path === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    // expose one selectable agent
    if (path === '/api/dashboard') return route.fulfill({ json: dashboard() });
    // enable the controlled dashboard channel
    if (path === '/api/dashboard/ticket') return route.fulfill({ json: { ticket: 'dashboard-ticket' } });
    // suppress external push registration
    if (path === '/api/push/public-key') return route.fulfill({ json: {} });
    // advertise the update only when exercising the reload guard
    if (path === '/api/ui-version' && state.uiUpdate) return route.fulfill({ json: { version: '/assets/index-new.js' } });
    // provide a companion split for minimizing the agent
    if (path === '/api/worktrees/cora/notes') return route.fulfill({ json: { notes: [companionNote] } });
    // issue local socket tickets
    if (path === '/api/panes/ticket') return route.fulfill({ json: { ticket: 'log-ticket' } });
    // leave slash commands out of ordinary prompt tests
    if (path.endsWith('/commands')) return route.fulfill({ json: { commands: [] } });
    // accept only when the test releases the submission request
    if (path.endsWith('/prompt') && request.method() === 'POST') {
      const payload = request.postDataJSON() as { prompt: string };
      state.prompts.push(payload);
      await postGate;
      // deferred clear publishes a queue receipt without creating a user row
      const headers: Record<string, string> = state.handled ? { 'x-rac-prompt-handled': 'true' } : { 'x-rac-prompt-id': payload.prompt === '/clear' ? 'queued-clear' : 'new-prompt' };
      // keep the queue-only outcome bound to the reset command
      if (payload.prompt === '/clear') headers['x-rac-prompt-confirmation'] = 'queue';
      return route.fulfill({ status: state.status, headers, ...(state.status === 204 ? {} : { json: { error: 'Prompt refused' } }) });
    }
    // answer the older turn independently of the queued prompt's presentation
    if (path.endsWith('/question') && request.method() === 'POST') {
      state.answers.push(request.postDataJSON());
      await answerGate;
      return route.fulfill({ status: 204 });
    }
    // record lifecycle contenders without changing the mocked dashboard
    if (path.endsWith('/conversations/new') && request.method() === 'POST') {
      state.lifecycleRequests.push(path);
      return route.fulfill({ status: 204 });
    }
    const canceled = /^\/api\/agents\/agent-1\/queued-prompts\/([^/]+)$/u.exec(path)?.[1];
    // remove only the confirmed queue row so polling reflects the mutation
    if (canceled !== undefined && request.method() === 'DELETE') {
      state.cancellations.push(canceled);
      state.queue = state.queue.filter(prompt => prompt.id !== canceled);
      return route.fulfill({ status: 204 });
    }
    // let prompt history finish independently of queue confirmation
    if (path.endsWith('/prompt-history')) return state.historyFailure ? route.fulfill({ status: 503 }) : route.fulfill({ json: { prompts: state.history } });
    // gate the post-submit queue read, including ordinary polling
    if (path.endsWith('/queued-prompts')) {
      // leave the initial count visible while submission is in flight
      if (state.prompts.length > 0) await queueGate;
      // a refresh failure must not report the accepted prompt as rejected
      if (state.queueFailure) return route.fulfill({ status: 503 });
      return route.fulfill({ json: { prompts: state.queue } });
    }
    // project only the native rows currently acknowledged by the test
    if (path.endsWith('/transcript')) return state.transcriptFailure ? route.fulfill({ status: 503 }) : route.fulfill({ json: { items: state.transcript, earlier: 0 } });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Queued prompts (1)' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Prompt history (1)' })).toBeVisible();
  // load the old identical prompt before establishing the submission baseline
  if (structured) await expect(page.getByRole('log', { name: 'Transcript' })).toContainText(promptText);
  return { state, releasePost, releaseQueue, releaseAnswer, dashboard, publish };
}

// submit a repeated prompt and retain the pending control for subsequent assertions
async function submit(page: Page, text = promptText) {
  const prompt = page.getByRole('textbox', { name: 'Prompt' });
  await prompt.fill(text);
  // the command flyout leaves keyboard submission on the composer
  if (text.startsWith('/')) await prompt.press('Enter');
  else await page.getByRole('button', { name: 'Queue', exact: true }).click();
  const pending = page.getByRole('button', { name: 'Queueing', exact: true });
  await expect(pending).toHaveAttribute('aria-busy', 'true');
  return pending;
}

// http acceptance and a completed history refresh are not queue count confirmation
test('keeps loading until the accepted prompt and updated queue count commit', async ({ page }) => {
  const fixture = await mockSubmission(page);
  const pending = await submit(page);
  fixture.state.history.push(row('unrelated-history', 'other-prompt'));
  fixture.releasePost();
  // require a post-acceptance refresh to commit before checking the delayed queue
  await expect(page.getByRole('button', { name: 'Prompt history (2)' })).toBeVisible();
  await page.getByRole('textbox', { name: 'Prompt' }).fill('Next draft');
  await expect(pending).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Queued prompts (1)' })).toBeVisible();
  fixture.state.queue.push(row('new-prompt'));
  fixture.releaseQueue();
  await expect(page.getByRole('button', { name: 'Queued prompts (2)' })).toBeVisible();
  await expect(pending).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Queue', exact: true })).toBeEnabled();
});

// queue receipts and fresh history entries cannot substitute for native rendering
test('keeps loading until the exact prompt is visible in the agent transcript', async ({ page }) => {
  const fixture = await mockSubmission(page, true);
  const pending = await submit(page);
  fixture.state.history.push(row('new-history', 'new-prompt'));
  fixture.state.queue.push(row('new-prompt'));
  fixture.releasePost();
  fixture.releaseQueue();
  await expect(page.getByRole('button', { name: 'Prompt history (2)' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Queued prompts (2)' })).toBeVisible();
  await expect(page.locator('.transcript-prompt')).toHaveCount(1);
  await expect(pending).toHaveAttribute('aria-busy', 'true');
  fixture.state.transcript.push(row('unrelated-message', 'another-prompt'));
  fixture.state.revision += 1;
  await expect.poll(() => dashboardSocketReady(page)).toBe(true);
  await emitDashboard(page, fixture.dashboard());
  await expect(page.locator('.transcript-prompt')).toHaveCount(2);
  await expect(pending).toBeDisabled();
  fixture.state.transcript.push(row('new-message', 'new-prompt'));
  fixture.state.revision += 1;
  await emitDashboard(page, fixture.dashboard());
  await expect(page.locator('.transcript-prompt')).toHaveCount(3);
  await expect(page.locator('.transcript-prompt').last()).toBeVisible();
  await expect(pending).toHaveCount(0);
});

// legacy terminal output has no semantic user rows, so require its newly committed rac history
test('finishes direct terminal submission when its new prompt history entry commits', async ({ page }) => {
  const fixture = await mockSubmission(page);
  const pending = await submit(page);
  fixture.state.history.push(row('new-history', 'new-prompt'));
  fixture.releasePost();
  await expect(page.getByRole('button', { name: 'Prompt history (2)' })).toBeVisible();
  await expect(pending).toHaveCount(0);
  fixture.releaseQueue();
});

// a queue read failure leaves delivery pending and does not restore an accepted draft
test('recovers confirmation after failed refreshes without resubmitting', async ({ page }) => {
  const fixture = await mockSubmission(page);
  const pending = await submit(page);
  fixture.state.queueFailure = true;
  fixture.releasePost();
  fixture.releaseQueue();
  await expect(pending).toBeDisabled();
  await expect(page.getByRole('textbox', { name: 'Prompt' })).toHaveValue('');
  fixture.state.queueFailure = false;
  fixture.state.queue.push(row('new-prompt'));
  await expect(page.getByRole('button', { name: 'Queued prompts (2)' })).toBeVisible();
  await expect(pending).toHaveCount(0);
});

// explicit request rejection is the other normal stopping condition
test('stops loading and restores the draft when submission fails', async ({ page }) => {
  const fixture = await mockSubmission(page);
  const pending = await submit(page);
  fixture.state.status = 409;
  fixture.releasePost();
  await expect(page.getByRole('alert')).toContainText('Unable to queue the prompt');
  await expect(page.getByRole('textbox', { name: 'Prompt' })).toHaveValue(promptText);
  await expect(pending).toHaveCount(0);
  fixture.releaseQueue();
});

// instant operator controls must not wait forever for a user message they never create
test('releases explicitly handled non-prompt actions', async ({ page }) => {
  const fixture = await mockSubmission(page, true);
  const pending = await submit(page);
  fixture.state.handled = true;
  fixture.releasePost();
  await expect(pending).toHaveCount(0);
  fixture.releaseQueue();
});

// a deferred reset can finish before its own queue row is fetched
test('releases deferred clear after its receipt even if the queue row is gone', async ({ page }) => {
  await page.clock.install();
  const fixture = await mockSubmission(page, true);
  fixture.state.attention = 'working';
  await fixture.publish();
  await expect(page.getByRole('status', { name: 'Agent working' })).toBeVisible();
  const pending = await submit(page, '/clear');
  // keep the first successful queue read free of the already consumed reset
  fixture.state.queue.push({ ...row('other-clear'), text: '/clear' });
  fixture.releaseQueue();
  await expect(page.getByRole('button', { name: 'Queued prompts (2)' })).toBeVisible();
  await expect(pending).toHaveAttribute('aria-busy', 'true');
  fixture.releasePost();
  await expect(pending).toHaveCount(0);
  await expect(page.locator('.transcript-prompt')).toHaveCount(1);
  await page.clock.fastForward(60_001);
  await expect(page.getByText('Prompt accepted; confirmation unavailable', { exact: true })).toHaveCount(0);

  await submit(page);
  await expect.poll(() => fixture.state.prompts).toEqual([
    { prompt: '/clear', attachments: [] }, { prompt: promptText, attachments: [] }
  ]);
  fixture.state.queue.push(row('new-prompt'));
  await expect(page.getByRole('button', { name: 'Queued prompts (3)' })).toBeVisible();
  await expect(pending).toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('.transcript-prompt')).toHaveCount(1);
  fixture.state.transcript.push(row('new-message', 'new-prompt'));
  await fixture.publish();
  await expect(page.locator('.transcript-prompt')).toHaveCount(2);
  await expect(pending).toHaveCount(0);
});

// only removal of the tracked queue row can cancel its presentation wait
test('keeps the queue usable and stops loading when the tracked prompt is canceled', async ({ page }) => {
  await page.clock.install();
  const fixture = await mockSubmission(page, true);
  const pending = await submit(page);
  fixture.state.queue = [{ ...row('old-queue'), text: 'Earlier prompt' }, row('new-prompt')];
  fixture.releasePost();
  fixture.releaseQueue();
  await page.getByRole('button', { name: 'Queued prompts (2)' }).click();
  const queue = page.getByRole('region', { name: 'Queued prompts' });
  await queue.getByRole('button', { name: 'Cancel queued prompt: Earlier prompt' }).click();
  await expect(page.getByRole('button', { name: 'Queued prompts (1)' })).toBeVisible();
  await expect(pending).toHaveAttribute('aria-busy', 'true');
  await queue.getByRole('button', { name: `Cancel queued prompt: ${promptText}` }).click();
  await expect(page.getByRole('button', { name: 'Queued prompts (0)' })).toBeVisible();
  await expect(pending).toHaveCount(0);
  await expect(page.locator('.transcript-prompt')).toHaveCount(1);
  expect(fixture.state.cancellations).toEqual(['old-queue', 'new-prompt']);
  await page.clock.fastForward(60_001);
  await expect(page.getByText('Prompt accepted; confirmation unavailable', { exact: true })).toHaveCount(0);
});

// queue polling can expose a persisted prompt before the send response arrives
test('remembers exact cancellation before the prompt send response', async ({ page }) => {
  await page.clock.install();
  const fixture = await mockSubmission(page, true);
  const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true });
  await prompt.fill(promptText);
  await page.getByRole('button', { name: 'Queued prompts (1)' }).click();
  const queue = page.getByRole('region', { name: 'Queued prompts' });
  await expect(queue).toBeVisible();
  // keep the already open queue available through keyboard submission
  await prompt.press('Enter');
  await expect.poll(() => fixture.state.prompts).toEqual([{ prompt: promptText, attachments: [] }]);
  const pending = page.getByRole('button', { name: 'Queueing', exact: true });
  fixture.state.queue = [{ ...row('old-queue'), text: 'Earlier prompt' }, row('new-prompt')];
  fixture.releaseQueue();
  await expect(page.getByRole('button', { name: 'Queued prompts (2)' })).toBeVisible();
  // attribute the following count changes to the cancel responses
  fixture.state.queueFailure = true;
  await queue.getByRole('button', { name: 'Cancel queued prompt: Earlier prompt' }).click();
  await expect(page.getByRole('button', { name: 'Queued prompts (1)' })).toBeVisible();
  await expect(pending).toHaveAttribute('aria-busy', 'true');
  await queue.getByRole('button', { name: `Cancel queued prompt: ${promptText}` }).click();
  await expect(page.getByRole('button', { name: 'Queued prompts (0)' })).toBeVisible();
  await expect(pending).toHaveAttribute('aria-busy', 'true');
  expect(fixture.state.cancellations).toEqual(['old-queue', 'new-prompt']);
  fixture.state.queueFailure = false;
  fixture.releasePost();
  await expect(pending).toHaveCount(0);
  await expect(page.locator('.transcript-prompt')).toHaveCount(1);
  await page.clock.fastForward(60_001);
  await expect(page.getByText('Prompt accepted; confirmation unavailable', { exact: true })).toHaveCount(0);
});

// a one-off terminal history failure must not leave the accepted prompt locked forever
test('retries terminal history confirmation after a transient read failure', async ({ page }) => {
  const fixture = await mockSubmission(page);
  const pending = await submit(page);
  fixture.state.historyFailure = true;
  fixture.releasePost();
  fixture.releaseQueue();
  await expect(pending).toBeDisabled();
  fixture.state.history.push(row('new-history', 'new-prompt'));
  fixture.state.historyFailure = false;
  await expect(page.getByRole('button', { name: 'Prompt history (2)' })).toBeVisible();
  await expect(pending).toHaveCount(0);
});

// no new dashboard revision is required to recover the last user-row read
test('retries transcript confirmation after a transient read failure', async ({ page }) => {
  const fixture = await mockSubmission(page, true);
  const pending = await submit(page);
  fixture.state.transcriptFailure = true;
  fixture.releasePost();
  fixture.releaseQueue();
  await expect(pending).toBeDisabled();
  fixture.state.transcript.push(row('actual-message', 'new-prompt'));
  fixture.state.transcriptFailure = false;
  await expect(page.locator('.transcript-prompt')).toHaveCount(2);
  await expect(pending).toHaveCount(0);
});

// an approval may arrive before its delayed user transcript, but must not hide submission progress
test('retains loading and the queue badge when an approval replaces the composer', async ({ page }) => {
  const fixture = await mockSubmission(page, true);
  const pending = await submit(page);
  fixture.releasePost();
  fixture.state.question = 'choice';
  await fixture.publish();
  await expect(page.getByRole('region', { name: 'Agent question' })).toBeVisible();
  await expect(pending).toHaveAttribute('aria-busy', 'true');
  fixture.state.queue.push(row('new-prompt'));
  fixture.releaseQueue();
  await expect(page.getByRole('button', { name: 'Queued prompts (2)' })).toBeVisible();
  await expect(pending).toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('.transcript-prompt')).toHaveCount(1);
  const allow = page.getByRole('button', { name: /Allow/u, exact: true });
  await expect(allow).toBeEnabled();
  await allow.click();
  await expect.poll(() => fixture.state.answers).toEqual([{ questionId: 'approval', index: 0 }]);
  await expect(allow).toBeDisabled();
  await expect(pending).toHaveAttribute('aria-busy', 'true');
  fixture.state.transcript.push(row('new-message', 'new-prompt'));
  await fixture.publish();
  await expect(page.locator('.transcript-prompt')).toHaveCount(2);
  await expect(page.locator('.transcript-prompt').last()).toBeVisible();
  await expect(pending).toHaveCount(0);
  await expect(allow).toBeDisabled();
  fixture.releaseAnswer();
  await expect(allow).toBeEnabled();
});

// preserve the shared workspace and reload guards through both completion orders
for (const first of ['answer', 'transcript'] as const) {
  // finish either reservation before releasing its counterpart
  test(`keeps workspace and reload protection when the ${first} finishes first`, async ({ page }) => {
    const fixture = await mockSubmission(page, true);
    await page.getByRole('button', { name: 'Notes (1)' }).click();
    await page.getByRole('button', { name: companionNote.title, exact: true }).click();
    const sendNote = page.getByRole('button', { name: 'Send note as prompt', exact: true });
    await expect(sendNote).toBeEnabled();
    const pending = await submit(page);
    fixture.state.queue.push(row('new-prompt'));
    fixture.releasePost();
    fixture.releaseQueue();
    await expect(page.getByRole('button', { name: 'Queued prompts (2)' })).toBeVisible();
    fixture.state.question = 'native';
    await fixture.publish();
    const question = page.getByRole('region', { name: 'Permission request' });
    await question.getByRole('textbox', { name: 'Reason answer' }).fill('Allow the older turn to finish');
    await question.getByRole('button', { name: 'Submit answer', exact: true }).click();
    await expect.poll(() => fixture.state.answers).toEqual([{ questionId: 'approval', answers: { reason: 'Allow the older turn to finish' } }]);
    await expect(pending).toHaveAttribute('aria-busy', 'true');
    fixture.state.uiUpdate = true;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    const update = page.getByRole('status', { name: 'UI update available' });
    const blocked = 'Save or discard your unsaved work, then reload to update.';
    await expect(update).toContainText(blocked);

    // accept the native answer before closing its form in the answer-first case
    if (first === 'answer') {
      fixture.releaseAnswer();
      await expect(question.getByRole('status')).toHaveText('Answer accepted. Waiting for agent confirmation.');
    }
    fixture.state.question = undefined;
    await fixture.publish();
    const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true });
    await expect(prompt).toBeVisible();
    // finish the transcript while the answer response remains held
    if (first === 'transcript') {
      fixture.state.transcript.push(row('new-message', 'new-prompt'));
      await fixture.publish();
      await expect(page.locator('.transcript-prompt')).toHaveCount(2);
      await expect(pending).toHaveCount(0);
      await prompt.fill('Next draft');
      await expect(page.getByRole('button', { name: 'Queue', exact: true })).toBeDisabled();
      await expect(sendNote).toBeDisabled();
      await page.getByRole('button', { name: 'Notes (1)' }).click();
      await expect(page.getByRole('button', { name: 'Save current prompt', exact: true })).toBeDisabled();
      await page.getByLabel('Worktree notes').getByRole('button', { name: companionNote.title, exact: true }).click({ button: 'right' });
      await expect(page.getByRole('menuitem', { name: 'Run note', exact: true })).toBeDisabled();
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
      await prompt.fill('');
    } else {
      await expect(pending).toHaveAttribute('aria-busy', 'true');
    }

    // attempt the lifecycle action while only one reservation remains
    const attemptClear = async () => {
      await page.getByRole('button', { name: 'Agent power options' }).click();
      await page.getByRole('menuitem', { name: 'Clear', exact: true }).click();
    };
    await attemptClear();
    expect(fixture.state.prompts).toEqual([{ prompt: promptText, attachments: [] }]);
    expect(fixture.state.lifecycleRequests).toEqual([]);
    await page.getByRole('button', { name: 'Minimize agent output' }).click();
    await expect(prompt).toHaveCount(0);
    await expect(update).toContainText(blocked);
    const reload = update.getByRole('button', { name: 'Reload UI', exact: true });
    await reload.click();
    await expect(reload).toBeEnabled();
    await page.getByRole('button', { name: 'Show agent', exact: true }).click();
    await expect(prompt).toBeVisible();
    await expect(update).toContainText(blocked);

    // release the second owner and observe both controls recover
    if (first === 'answer') {
      fixture.state.transcript.push(row('new-message', 'new-prompt'));
      await fixture.publish();
      await expect(page.locator('.transcript-prompt')).toHaveCount(2);
      await expect(pending).toHaveCount(0);
    } else {
      fixture.releaseAnswer();
    }
    await expect(update).toContainText('Reload to use the latest version.');
    await expect(sendNote).toBeEnabled();
    await prompt.fill('Next draft');
    await expect(page.getByRole('button', { name: 'Queue', exact: true })).toBeEnabled();
    await attemptClear();
    await expect.poll(() => fixture.state.prompts).toEqual([{ prompt: promptText, attachments: [] }, { prompt: '/clear', attachments: [] }]);
    expect(fixture.state.lifecycleRequests).toEqual([]);
  });
}

// terminal traffic and browser actions still hold exclusive input access
for (const action of ['terminal prompt', 'browser copy'] as const) {
  // hold one action before a newly reported approval
  test(`keeps approval blocked during a pending ${action}`, async ({ page }) => {
    const fixture = await mockSubmission(page, action === 'browser copy');
    let releaseCopy!: () => void;
    const copyGate = new Promise<void>(resolve => { releaseCopy = resolve; });
    // hold the local copy read separately from normal transcript polling
    if (action === 'browser copy') {
      await page.route('**/api/agents/agent-1/transcript?limit=1', async route => {
        await copyGate;
        return route.fulfill({ status: 409 });
      });
    }
    await submit(page, action === 'browser copy' ? '/copy' : promptText);
    fixture.state.question = 'choice';
    await fixture.publish();
    const allow = page.getByRole('button', { name: 'Allow', exact: true });
    await expect(allow).toBeDisabled();
    // keep the legacy terminal test blocked until history confirmation
    if (action === 'terminal prompt') {
      fixture.state.history.push(row('new-history', 'new-prompt'));
      fixture.releaseQueue();
      fixture.releasePost();
    } else {
      releaseCopy();
    }
    await expect(allow).toBeEnabled();
    expect(fixture.state.answers).toEqual([]);
  });
}

// a missing confirmation is an explicit error, not a retry of already accepted bytes
test('reports unavailable confirmation without restoring the accepted draft', async ({ page }) => {
  await page.clock.install();
  const fixture = await mockSubmission(page, true);
  const pending = await submit(page);
  fixture.state.history.push(row('unrelated-history', 'other-prompt'));
  fixture.releasePost();
  fixture.releaseQueue();
  await expect(page.getByRole('button', { name: 'Prompt history (2)' })).toBeVisible();
  await expect(pending).toBeDisabled();
  await page.clock.fastForward(60_001);
  await expect(page.getByText('Prompt accepted; confirmation unavailable', { exact: true })).toBeVisible();
  await expect(pending).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Prompt' })).toHaveValue('');
});

// keep an accepted-prompt warning with its composer while the viewer selects a sibling
test('shows a timed out accepted-prompt confirmation only on the originating composer', async ({ page }) => {
  await page.clock.install();
  const fixture = await mockSubmission(page, true);
  const pending = await submit(page);
  fixture.state.history.push(row('unrelated-history', 'other-prompt'));
  fixture.releasePost();
  fixture.releaseQueue();
  await expect(page.getByRole('button', { name: 'Prompt history (2)' })).toBeVisible();
  await expect(pending).toBeDisabled();

  // add a sibling in the same worktree without acknowledging the original prompt
  const dashboard = fixture.dashboard();
  const source = dashboard.agents[0]!;
  await emitDashboard(page, { ...dashboard, generation: dashboard.generation + 1, agents: [source, { ...source, id: 'agent-2', title: 'Sibling' }] });
  await page.evaluate(() => { /* move to the sibling composer before the deadline */ location.hash = '#agent=agent-2'; });
  const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true });
  await expect(prompt).toHaveAttribute('data-prompt-id', 'agent-2');
  await prompt.fill('Keep the sibling draft');
  await page.clock.fastForward(60_001);
  const warning = page.locator('.toast-region').getByRole('alert').filter({ hasText: 'Prompt accepted; confirmation unavailable' });
  await expect(warning).toHaveCount(0);
  await expect(prompt).toHaveValue('Keep the sibling draft');

  await page.evaluate(() => { /* return to the composer whose prompt was accepted */ location.hash = '#agent=agent-1'; });
  await expect(prompt).toHaveAttribute('data-prompt-id', 'agent-1');
  await expect(warning).toBeVisible();
  await expect(pending).toHaveCount(0);
  await expect(prompt).toHaveValue('');
  expect(fixture.state.prompts).toEqual([{ prompt: promptText, attachments: [] }]);
});
