import { expect, test, type Page } from '@playwright/test';
import { dashboardSocketReady, emitDashboard, installDashboardSocket } from './dashboard-socket-fixture.js';

type PromptRow = { id: string; text: string; createdAt: string; promptId?: string; kind?: string; role?: string; steer?: true };
const promptText = 'Repeat this prompt';
// give queue and transcript fixtures the same submitted text but independent identities
const row = (id: string, promptId?: string): PromptRow => ({ id, text: promptText, createdAt: '2026-12-14T20:00:00.000Z', ...(promptId === undefined ? {} : { promptId }), kind: 'message', role: 'user' });

// control each acknowledgment surface without waiting for an agent or a real socket
async function mockSubmission(page: Page, structured = false) {
  await installDashboardSocket(page);
  const state = { submitted: false, revision: 1, queue: [row('old-queue')], history: [row('old-history')], transcript: [row('old-message', 'old-prompt')], queueFailure: false, historyFailure: false, transcriptFailure: false, question: false, status: 204, handled: false };
  let releasePost!: () => void;
  let releaseQueue!: () => void;
  const postGate = new Promise<void>(resolve => { releasePost = resolve; });
  const queueGate = new Promise<void>(resolve => { releaseQueue = resolve; });
  // keep dashboard revisions explicit so transcript fetches are deterministic
  const dashboard = () => ({ generation: state.revision, agents: [{ id: 'agent-1', panel: structured ? 'transcript' : 'terminal', kind: structured ? 'codex' : 'claude', home: '/worktrees/cora', title: 'Ready', attention: 'finished', queuedPromptCount: state.queue.length, ...(state.question ? { question: { id: 'approval', text: 'Allow this operation?', permission: true, source: 'structured', field: { kind: 'choice', choices: ['Allow', 'Deny'] } } } : {}), ...(structured ? { structured: { lifecycle: 'live', revision: state.revision } } : {}) }], projects: [] });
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
    // issue local socket tickets
    if (path === '/api/panes/ticket') return route.fulfill({ json: { ticket: 'log-ticket' } });
    // leave slash commands out of ordinary prompt tests
    if (path.endsWith('/commands')) return route.fulfill({ json: { commands: [] } });
    // accept only when the test releases the submission request
    if (path.endsWith('/prompt') && request.method() === 'POST') {
      state.submitted = true;
      await postGate;
      return route.fulfill({ status: state.status, headers: state.handled ? { 'x-rac-prompt-handled': 'true' } : { 'x-rac-prompt-id': 'new-prompt' }, ...(state.status === 204 ? {} : { json: { error: 'Prompt refused' } }) });
    }
    // let prompt history finish independently of queue confirmation
    if (path.endsWith('/prompt-history')) return state.historyFailure ? route.fulfill({ status: 503 }) : route.fulfill({ json: { prompts: state.history } });
    // gate the post-submit queue read, including ordinary polling
    if (path.endsWith('/queued-prompts')) {
      // leave the initial count visible while submission is in flight
      if (state.submitted) await queueGate;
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
  return { state, releasePost, releaseQueue, dashboard };
}

// submit a repeated prompt and retain the pending control for subsequent assertions
async function submit(page: Page) {
  await page.getByRole('textbox', { name: 'Prompt' }).fill(promptText);
  await page.getByRole('button', { name: 'Queue', exact: true }).click();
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

// old duplicate text and even a fresh rac history entry cannot substitute for native rendering
test('keeps loading until the exact prompt is visible in the agent transcript', async ({ page }) => {
  const fixture = await mockSubmission(page, true);
  const pending = await submit(page);
  fixture.state.history.push(row('new-history', 'new-prompt'));
  fixture.releasePost();
  fixture.releaseQueue();
  await expect(page.getByRole('button', { name: 'Prompt history (2)' })).toBeVisible();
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
  fixture.state.question = true;
  fixture.state.revision += 1;
  await expect.poll(() => dashboardSocketReady(page)).toBe(true);
  await emitDashboard(page, fixture.dashboard());
  await expect(page.getByRole('region', { name: 'Agent question' })).toBeVisible();
  await expect(pending).toHaveAttribute('aria-busy', 'true');
  fixture.state.queue.push(row('new-prompt'));
  fixture.releaseQueue();
  await expect(page.getByRole('button', { name: 'Queued prompts (2)' })).toBeVisible();
  await expect(pending).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Allow/u, exact: true })).toBeEnabled();
});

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
