import { expect, test, type Page, type Route } from '@playwright/test';
import { expectBreathingProgressBorder, expectProgressBorder, expectReducedMotionProgress } from './progress-border-assertions';
import { installPaneMock } from './pane-stream-mock';

// install the shared streamed-pane fixture so the review console's agent panel mounts
async function installAgentWebSocket(page: Page): Promise<void> {
  await installPaneMock(page);
}

// serve common agent dependencies
async function fulfillAgentSupport(route: Route, pathname: string): Promise<boolean> {
  // disable push registration
  if (pathname === '/api/push/public-key') { await route.fulfill({ json: {} }); return true; }
  // seed the pane socket ticket
  if (pathname === '/api/panes/ticket') { await route.fulfill({ json: { ticket: 'log-ticket' } }); return true; }
  // return no saved prompts
  if (pathname === '/api/agents/agent-1/saved-prompts') { await route.fulfill({ json: { prompts: [] } }); return true; }
  // return no prompt history
  if (pathname === '/api/agents/agent-1/prompt-history') { await route.fulfill({ json: { prompts: [] } }); return true; }
  // return no queued prompts
  if (pathname === '/api/agents/agent-1/queued-prompts') { await route.fulfill({ json: { prompts: [] } }); return true; }
  // return no installed skills
  if (pathname === '/api/agents/agent-1/commands') { await route.fulfill({ json: { commands: [] } }); return true; }
  return false;
}

// serve one authenticated review console
// with `second`, a second Worktree (Delta) whose tab the review can be switched away to
async function fulfillReviewConsole(route: Route, pathname: string, editor = false, second = false): Promise<boolean> {
  // serve the authenticated browser
  if (pathname === '/api/auth/session') { await route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } }); return true; }
  // expose one reviewable agent, listed first
  if (pathname === '/api/dashboard') {
    await route.fulfill({ json: { generation: 1, reviewTour: { available: true }, ...(editor ? { editor: true } : {}), agents: [{ id: 'agent-1', sessionId: 'socket:$1', home: '/worktrees/owen', worktreeId: 'owen', worktreeLabel: 'Owen', worktreeOrder: 0, branch: 'feature/review-tour', title: 'Ready', gitStatus: { files: 1, staged: 0, unstaged: 1, untracked: 0, conflicted: 0, changes: [{ code: ' M', path: 'src/route.ts', additions: 2, deletions: 1, category: 'implementation' }] }, gitPrStatus: { base: 'origin/main', files: 1, changes: [{ code: 'M ', path: 'src/route.ts', additions: 2, deletions: 1, category: 'implementation' }] } }, ...(second ? [{ id: 'agent-2', sessionId: 'socket:$2', home: '/worktrees/delta', worktreeId: 'delta', worktreeLabel: 'Delta', title: 'Ready' }] : [])], projects: [] } });
    return true;
  }
  return await fulfillAgentSupport(route, pathname);
}

// wide enough that the review panel beside the agent panel keeps its step columns
test.use({ viewport: { width: 1600, height: 900 } });

// open the start sheet from the Git flyout's Review button and start with its defaults
async function startReview(page: Page): Promise<void> {
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Review', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Start guided review' });
  await sheet.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(sheet).toHaveCount(0);
}

// verify generation, notification, and feedback flow
test('guides a human through active-scope implementation changes and sends consolidated feedback', async ({ page }) => {
  const jobRequests: Array<{ scope: string; includeTests: boolean; includeDocs: boolean }> = [];
  const prompts: string[] = [];
  // create a vertically overflowing, horizontally wide diff fixture (a full git patch so the diff
  // library parses it into a rendered file, the way the server's captured patches arrive)
  const longBody = ['@@ -1,121 +1,121 @@', '-old route', `+new route ${'wide-content-'.repeat(40)}`, ...Array.from({ length: 120 }, (_, index) => ` context line ${index + 1}`)].join('\n');
  const longPatch = `diff --git a/src/route.ts b/src/route.ts\nindex 1111111..2222222 100644\n--- a/src/route.ts\n+++ b/src/route.ts\n${longBody}\n`;
  let comparisonFingerprint = 'comparison-1234567890';
  let releaseGeneration = false;
  let fingerprintRequests = 0;
  let latestReadyJob = 0;
  await installAgentWebSocket(page);
  await page.addInitScript(() => {
    const notifications: Array<{ title: string; options?: NotificationOptions }> = [];
    Object.defineProperty(window, '__testNotifications', { configurable: true, value: notifications });
    Object.defineProperty(window, 'Notification', { configurable: true, value: { permission: 'granted' } });
    // capture browser alerts
    const registration = { getNotifications: async () => [], showNotification: async (title: string, options?: NotificationOptions) => { notifications.push({ title, options }); } };
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { ready: Promise.resolve(registration), register: async () => registration } });
  });
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    // serve the active console fixture
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, reviewTour: { available: true }, agents: [{ id: 'agent-1', sessionId: 'socket:$1', home: '/worktrees/cora', projectId: 'remote-agents', worktreeId: 'cora', worktreeLabel: 'Cora', branch: 'feature/review-tour', title: 'Ready', gitStatus: { files: 2, staged: 0, unstaged: 2, untracked: 0, conflicted: 0, changes: [{ code: ' M', path: 'src/route.ts', additions: 8, deletions: 2, category: 'implementation' }, { code: ' M', path: 'test/route.test.ts', additions: 4, deletions: 1, category: 'test' }] }, gitPrStatus: { base: 'origin/main', files: 2, changes: [{ code: 'M ', path: 'src/route.ts', additions: 12, deletions: 3, category: 'implementation' }, { code: 'M ', path: 'docs/review.md', additions: 6, deletions: 0, category: 'doc' }] } }], projects: [{ id: 'remote-agents', label: 'Remote Agents', available: true, worktrees: [{ id: 'cora', projectId: 'remote-agents', label: 'Cora', path: '/worktrees/cora', main: true, detached: false, locked: false, available: true, pinned: true, order: 0 }] }] } });
    // serve common agent dependencies
    if (await fulfillAgentSupport(route, url.pathname)) return;
    // start one bounded tour job
    if (url.pathname === '/api/worktrees/cora/review-tour/jobs' && request.method() === 'POST') {
      jobRequests.push(request.postDataJSON() as typeof jobRequests[number]);
      return route.fulfill({ status: 202, json: { status: 'pending', job: { id: `job-${jobRequests.length}`, expiresAt: '2026-08-07T20:00:00.000Z', retryAfterMs: 10 } } });
    }
    const jobMatch = url.pathname.match(/^\/api\/review-tour\/jobs\/job-(\d+)$/u);
    if (jobMatch !== null && request.method() === 'GET') {
      if (!releaseGeneration) return route.fulfill({ status: 202, json: { status: 'pending' } });
      latestReadyJob = Math.max(latestReadyJob, Number(jobMatch[1]));
      return route.fulfill({ json: { status: 'ready', tour: { title: 'Mobile layout', overview: 'Follow the request from the route into the service.', scope: 'pr', base: 'origin/main', includeTests: jobRequests.at(-1)?.includeTests ?? false, includeDocs: jobRequests.at(-1)?.includeDocs ?? false, fingerprint: comparisonFingerprint, changes: [{ id: 'chg_route0001', file: 'src/route.ts', category: 'implementation', kind: 'hunk', patch: longPatch }, { id: 'chg_service01', file: 'src/service.ts', category: 'implementation', kind: 'hunk', patch: 'diff --git a/src/service.ts b/src/service.ts\nindex 3333333..4444444 100644\n--- a/src/service.ts\n+++ b/src/service.ts\n@@ -4 +4 @@\n-old service\n+new service\n' }], steps: [{ id: 'route', title: 'Accept the request', explanation: 'The route validates input before delegating.', changeIds: ['chg_route0001'] }, { id: 'service', title: 'Apply the operation', explanation: 'The service performs the requested state transition.', changeIds: ['chg_service01'] }] } } });
    }
    if (/^\/api\/review-tour\/jobs\/job-\d+$/u.test(url.pathname) && request.method() === 'DELETE') return route.fulfill({ status: 204 });
    if (url.pathname === '/api/worktrees/cora/review-tour/fingerprint') {
      fingerprintRequests += 1;
      return route.fulfill({ json: { status: 'comparison', comparison: { scope: 'pr', base: 'origin/main', includeTests: false, includeDocs: false, fingerprint: comparisonFingerprint } } });
    }
    // capture the final batch request
    if (url.pathname === '/api/agents/agent-1/prompt' && request.method() === 'POST') {
      prompts.push((request.postDataJSON() as { prompt: string }).prompt);
      if (prompts.length === 1) return route.fulfill({ status: 400, json: { error: 'invalid prompt' } });
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });

  await page.goto('/');
  const branchButton = page.getByRole('button', { name: /Git status: feature\/review-tour/ });
  await branchButton.click();
  const statusPanel = page.getByRole('region', { name: 'Changed files' });
  await expect(statusPanel.getByRole('button', { name: 'Review', exact: true })).toBeVisible();
  await expect(statusPanel.getByRole('button', { name: 'All PR' })).toHaveAttribute('aria-pressed', 'true');
  await statusPanel.getByRole('button', { name: 'Review', exact: true }).click();
  // the button opens the start sheet first: the scope defaults to the flyout's, Tests and Docs are off
  const startSheet = page.getByRole('dialog', { name: 'Start guided review' });
  await expect(startSheet.getByRole('button', { name: 'Working' })).toBeFocused();
  await expect(startSheet.getByRole('button', { name: 'All PR' })).toHaveAttribute('aria-pressed', 'true');
  await expect(startSheet.getByLabel('Tests')).not.toBeChecked();
  await expect(startSheet.getByLabel('Docs')).not.toBeChecked();
  await expect(startSheet.getByText('Narrated by Codex')).toBeVisible();
  expect(jobRequests).toHaveLength(0);
  // Escape closes it without starting
  await page.keyboard.press('Escape');
  await expect(startSheet).toHaveCount(0);
  expect(jobRequests).toHaveLength(0);
  await branchButton.click();
  await statusPanel.getByRole('button', { name: 'Review', exact: true }).click();
  await startSheet.getByRole('button', { name: 'Start', exact: true }).click();

  const loadingDialog = page.getByRole('region', { name: 'Generating change tour' });
  await expect(loadingDialog).toBeHidden();
  await expect(page.getByRole('button', { name: /Open (generating |out-of-date )?guided review/u })).toHaveCount(0);
  await expect(branchButton).toHaveAttribute('aria-busy', 'true');
  await expect(branchButton).toHaveClass(/(?:^|\s)progress-status-button(?:\s|$)/u);
  await expectProgressBorder(branchButton, 'peach');
  await expectBreathingProgressBorder(branchButton);
  // keep the branch icon steady while the existing status dot orbits
  await expect(branchButton.locator('.git-branch-icon')).toBeVisible();
  await expect(branchButton.locator('.git-status-dot')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expectReducedMotionProgress(branchButton, 'peach', 'working');
  await expect(branchButton.locator(':scope > .update-progress-ring')).toBeVisible();
  await expect(branchButton.locator('.git-branch-icon')).toBeVisible();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await branchButton.click();
  // the flyout's review button says it is generating, yet still opens the progress dialog
  const generatingButton = statusPanel.getByRole('button', { name: 'Generating…' });
  await expect(generatingButton).toBeEnabled();
  await expectProgressBorder(generatingButton, 'peach');
  await generatingButton.click();
  await expect(loadingDialog).toBeVisible();
  expect(jobRequests).toHaveLength(1);
  // the review is a panel in the Workspace's split, beside the agent panel rather than over it
  const reviewPane = page.locator('.log-split > .review-pane');
  await expect(reviewPane).toBeFocused();
  await expect(page.locator('.log-split > .log-output')).toBeVisible();
  const loadingBounds = await loadingDialog.boundingBox();
  expect(loadingBounds!.x).toBeGreaterThan(300);
  expect(loadingBounds!.width).toBeLessThan(1000);
  await expect(loadingDialog.getByRole('button', { name: 'Expand guided review' })).toBeVisible();
  await loadingDialog.getByRole('button', { name: 'Minimize guided review' }).click();
  await expect(loadingDialog).toBeHidden();
  await expect(reviewPane).toHaveCount(0);
  await expect(branchButton).toBeFocused();
  await expect(branchButton).toHaveAttribute('aria-busy', 'true');

  releaseGeneration = true;
  await expect(branchButton).not.toHaveAttribute('aria-busy');
  await expect(branchButton.locator('.git-branch-icon')).toBeVisible();
  await expect.poll(async () => await page.evaluate(() => (
    window as unknown as { __testNotifications: Array<{ title: string; options?: NotificationOptions }> }
  ).__testNotifications.map(notification => ({ title: notification.title, body: notification.options?.body, tag: notification.options?.tag, data: notification.options?.data })))).toEqual([{ title: 'Review ready in Remote Agents', body: 'Cora is ready for review', tag: 'review-ready-cora', data: { url: '/#worktree=cora', kind: 'system', worktreeId: 'cora' } }]);
  await branchButton.click();
  await statusPanel.getByRole('button', { name: 'Open Review' }).click();
  const dialog = page.getByRole('region', { name: 'Implementation walkthrough' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('All PR review')).toBeVisible();
  // the tour opens on its overview page, ahead of the first step's diffs
  await expect(dialog.getByText('Overview', { exact: true })).toBeVisible();
  await expect(dialog.getByText('Follow the request from the route into the service.')).toBeVisible();
  await expect(dialog.getByRole('list', { name: 'Tour steps' }).getByRole('listitem')).toHaveText(['Accept the request', 'Apply the operation']);
  await expect(dialog.getByLabel('Relevant changes')).toHaveCount(0);
  // the panel shares the split, so expanding it fills the Workspace and leaves room for the step's columns
  await dialog.getByRole('button', { name: 'Expand guided review' }).click();
  await expect(page.locator('.log-split > .log-output')).toBeHidden();
  await dialog.getByRole('button', { name: 'Start tour' }).click();
  // the Comparison is a read-only line under the content; changing it means starting again
  const comparisonLine = dialog.locator('.review-tour-comparison');
  await expect(comparisonLine).toHaveText('All PR · tests excluded · docs excluded · vs origin/main');
  await expect(dialog.getByLabel('Tests')).toHaveCount(0);
  const toolbarBelowContent = await comparisonLine.evaluate((toolbar, content) => Boolean(content.compareDocumentPosition(toolbar) & Node.DOCUMENT_POSITION_FOLLOWING), await dialog.locator('.review-tour-content').elementHandle());
  expect(toolbarBelowContent).toBe(true);
  await expect(dialog.getByText('Step 1 of 2')).toBeVisible();
  const reviewStep = dialog.locator('.review-tour-step');
  // measure the review columns of a wide panel
  const desktopColumns = await reviewStep.evaluate(element => {
    const step = element.getBoundingClientRect();
    const narration = element.querySelector('.review-tour-narration')!.getBoundingClientRect();
    const files = element.querySelector('.review-tour-diffs')!.getBoundingClientRect();
    return { step: { left: step.left, right: step.right }, narration: { left: narration.left, right: narration.right, width: narration.width }, files: { left: files.left, right: files.right, width: files.width } };
  });
  expect(Math.abs(desktopColumns.narration.left - desktopColumns.step.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(desktopColumns.files.left - desktopColumns.narration.right)).toBeLessThanOrEqual(1);
  expect(Math.abs(desktopColumns.files.right - desktopColumns.step.right)).toBeLessThanOrEqual(1);
  expect(desktopColumns.files.width).toBeGreaterThan(desktopColumns.narration.width);
  const diffPane = dialog.getByLabel('Relevant changes');
  // the step's Change renders through the diff library (a shadow-DOM diffs-container), headed by the changed file
  await expect(diffPane.locator('diffs-container [data-title]')).toContainText('route.ts');
  // both sides of the change show as real diff lines (the library strips the +/- prefix)
  await expect(diffPane.getByText('old route')).toBeVisible();
  await expect(diffPane.getByText(/new route wide-content/u)).toBeVisible();
  // the wide diff line stays inside the panel — the page never gains a horizontal scrollbar
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  // the wide desktop diff pane offers the Code panel's Unified / Split choice
  const diffLayout = diffPane.getByRole('group', { name: 'Diff layout' });
  await expect(diffLayout.getByRole('button', { name: 'Unified' })).toHaveAttribute('aria-pressed', 'true');
  await expect(diffPane.locator('[data-diff-type="single"]')).toHaveCount(1);
  await diffLayout.getByRole('button', { name: 'Split' }).click();
  await expect(diffPane.locator('[data-diff-type="split"]')).toHaveCount(1);
  await diffLayout.getByRole('button', { name: 'Unified' }).click();
  await expect(diffPane.locator('[data-diff-type="single"]')).toHaveCount(1);
  // and its remembered Ignore whitespace choice, off by default
  await expect(diffPane.getByRole('checkbox', { name: 'Ignore whitespace' })).not.toBeChecked();
  expect(jobRequests).toEqual([{ scope: 'pr', includeTests: false, includeDocs: false }]);
  const nextButton = dialog.getByRole('button', { name: 'Next' });
  const nextColors = await nextButton.evaluate(button => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--crust)';
    document.body.append(probe);
    const colors = [getComputedStyle(button).color, getComputedStyle(probe).color];
    probe.remove();
    return colors;
  });
  expect(nextColors[0]).toBe(nextColors[1]);
  const stepFeedback = dialog.getByLabel('Feedback for this change');
  await expect(dialog.getByText(/character limit reached/u)).toHaveCount(0);
  await stepFeedback.fill('x'.repeat(4_000));
  await expect(dialog.getByText('4,000 character limit reached')).toBeVisible();
  await stepFeedback.fill('');
  await expect(dialog.getByText(/character limit reached/u)).toHaveCount(0);
  await expect(branchButton).not.toHaveAttribute('aria-busy');

  await dialog.getByLabel('Feedback for this change').fill('Keep the route error copy aligned with the existing API.');
  comparisonFingerprint = 'comparison-updated-567890';
  const previousFingerprintRequests = fingerprintRequests;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect.poll(() => fingerprintRequests).toBeGreaterThan(previousFingerprintRequests);
  await expect(dialog.getByText('Changes updated')).toBeVisible();
  await dialog.getByRole('button', { name: 'Minimize guided review' }).click();
  await expect(branchButton).toBeFocused();
  await branchButton.click();
  await statusPanel.getByRole('button', { name: 'Open Review' }).click();
  await expect(dialog.getByText('Changes updated')).toBeVisible();
  await dialog.getByRole('button', { name: 'Regenerate' }).click();
  // Regenerate starts again with the same launch, back at the new tour's overview
  await expect.poll(() => jobRequests.length).toBe(2);
  expect(jobRequests[1]).toEqual({ scope: 'pr', includeTests: false, includeDocs: false });
  await dialog.getByRole('button', { name: 'Start tour' }).click();
  await expect(dialog.getByText('Step 1 of 2')).toBeVisible();
  await expect(dialog.getByLabel('Feedback for this change')).toHaveValue('Keep the route error copy aligned with the existing API.');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 390, height: 844 });
  // on a phone the review is one panel of the carousel; reopening it brings it into view
  await dialog.getByRole('button', { name: 'Minimize guided review' }).click();
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await statusPanel.getByRole('button', { name: 'Open Review' }).click();
  await expect(dialog.getByText('Step 1 of 2')).toBeVisible();
  // on a phone the diff fills the step under a bar naming it; the narration column is gone
  const notesBar = dialog.getByRole('button', { name: 'Show step notes' });
  await expect(notesBar).toContainText('Accept the request');
  await expect(notesBar).toContainText('Feedback');
  await expect(dialog.getByLabel('Feedback for this change')).toHaveCount(0);
  const mobilePanes = await reviewStep.evaluate(element => {
    const step = element.getBoundingClientRect();
    const bar = element.querySelector('.review-tour-notes-bar')!.getBoundingClientRect();
    const files = element.querySelector('.review-tour-diffs')!.getBoundingClientRect();
    return { viewport: window.innerWidth, step: { top: step.top, bottom: step.bottom }, bar: { top: bar.top, bottom: bar.bottom }, files: { left: files.left, right: files.right, top: files.top, bottom: files.bottom } };
  });
  expect(Math.abs(mobilePanes.bar.top - mobilePanes.step.top)).toBeLessThanOrEqual(1);
  expect(Math.abs(mobilePanes.files.top - mobilePanes.bar.bottom)).toBeLessThanOrEqual(1);
  expect(Math.abs(mobilePanes.files.bottom - mobilePanes.step.bottom)).toBeLessThanOrEqual(1);
  expect(Math.abs(mobilePanes.files.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(mobilePanes.files.right - mobilePanes.viewport)).toBeLessThanOrEqual(1);
  // a phone-width diff pane has no room for split, so the layout choice is gone
  await expect(dialog.getByRole('group', { name: 'Diff layout' })).toHaveCount(0);
  // the bar opens the narration and feedback as a left drawer, which Escape closes
  await notesBar.click();
  const notesDrawer = dialog.getByRole('dialog', { name: 'Step notes' });
  await expect(notesDrawer).toBeFocused();
  await expect(notesDrawer.getByText('The route validates input before delegating.')).toBeVisible();
  await expect(notesDrawer.getByLabel('Feedback for this change')).toHaveValue('Keep the route error copy aligned with the existing API.');
  const drawerBounds = await notesDrawer.boundingBox();
  expect(Math.abs(drawerBounds!.x)).toBeLessThanOrEqual(1);
  expect(drawerBounds!.width).toBeLessThan(390);
  await page.keyboard.press('Escape');
  await expect(notesDrawer).toHaveCount(0);
  await expect(notesBar).toBeFocused();
  await expect(dialog).toBeVisible();
  // the backdrop closes it too
  await notesBar.click();
  await dialog.locator('.review-tour-notes-backdrop').click({ position: { x: 380, y: 400 } });
  await expect(notesDrawer).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Next' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await dialog.getByRole('button', { name: 'Next' }).click();
  await expect(notesBar).toContainText('Apply the operation');
  await dialog.getByRole('button', { name: 'Review summary' }).click();
  await expect(dialog.getByRole('heading', { name: 'Review complete' })).toBeVisible();
  const draft = dialog.getByLabel('Consolidated change request');
  const originalDraft = await draft.inputValue();
  await expect(dialog.getByText(/character limit reached/u)).toHaveCount(0);
  await draft.fill('x'.repeat(30_000));
  await expect(dialog.getByText('30,000 character limit reached')).toBeVisible();
  await draft.fill(originalDraft);
  await expect(dialog.getByText(/character limit reached/u)).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Send change request' }).click();
  const dispatchError = dialog.getByRole('alert');
  await expect(dispatchError).toHaveText('Shorten the change request before sending.');
  await expect(dispatchError).toBeFocused();
  await expect(draft).toHaveValue(/Keep the route error copy aligned with the existing API\./u);
  await dialog.getByRole('button', { name: 'Send change request' }).click();
  await expect(dialog.getByText('Change request sent to the implementation agent.')).toBeVisible();
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).toContain('guided review of All PR changes against origin/main');
  expect(prompts[0]).toContain('Tour: Implementation walkthrough');
  expect(prompts[0]).not.toContain('Mobile layout');
  expect(prompts[0]).toContain('Keep the route error copy aligned with the existing API.');

  await dialog.getByRole('button', { name: 'Finish' }).click();
  await expect(dialog).toBeHidden();
  await expect(branchButton).toBeFocused();
  const cachedRequests = jobRequests.length;
  await branchButton.click();
  await statusPanel.getByRole('button', { name: 'Open Review' }).click();
  await expect(dialog.getByRole('heading', { name: 'Review complete' })).toBeVisible();
  expect(jobRequests).toHaveLength(cachedRequests);
  await dialog.getByRole('button', { name: 'Minimize guided review' }).click();
});

// verify a change whose patch is not a renderable diff falls back to a placeholder, not an empty diff
test('renders a placeholder for a binary or unparseable change', async ({ page }) => {
  // a git binary-file notice carries no unified hunk, so the diff library recovers no file and the
  // tour must show a labelled placeholder instead of a blank diff pane
  const tour = { title: 'Asset refresh tour', overview: 'Review the replaced asset.', scope: 'working', base: 'HEAD', includeTests: false, includeDocs: false, fingerprint: 'binary-fingerprint-123456', changes: [{ id: 'chg_logo00001', file: 'assets/logo.png', category: 'implementation', kind: 'binary', patch: 'Binary files a/assets/logo.png and b/assets/logo.png differ\n' }], steps: [{ id: 'logo', title: 'Replace the logo', explanation: 'The logo asset was swapped for the new brand mark.', changeIds: ['chg_logo00001'] }] };
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    // serve the review console fixture
    if (await fulfillReviewConsole(route, url.pathname)) return;
    // return the ready binary-change tour
    if (url.pathname === '/api/worktrees/owen/review-tour/jobs' && request.method() === 'POST') return route.fulfill({ status: 202, json: { status: 'pending', job: { id: 'job-binary', expiresAt: '2099-08-24T23:00:00.000Z', retryAfterMs: 10 } } });
    if (url.pathname === '/api/review-tour/jobs/job-binary' && request.method() === 'GET') return route.fulfill({ json: { status: 'ready', tour } });
    if (url.pathname === '/api/review-tour/jobs/job-binary' && request.method() === 'DELETE') return route.fulfill({ status: 204 });
    // keep the loaded tour fresh
    if (url.pathname === '/api/worktrees/owen/review-tour/fingerprint') return route.fulfill({ json: { status: 'comparison', comparison: { scope: 'working', base: 'HEAD', includeTests: false, includeDocs: false, fingerprint: tour.fingerprint } } });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });

  await page.goto('/');
  const branchButton = page.getByRole('button', { name: /Git status: feature\/review-tour/ });
  await branchButton.click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Working' }).click();
  await startReview(page);
  await expect(branchButton).not.toHaveAttribute('aria-busy');
  await branchButton.click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Open Review' }).click();
  const dialog = page.getByRole('region', { name: 'Asset refresh tour' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Start tour' }).click();
  const diffPane = dialog.getByLabel('Relevant changes');
  // the unrenderable change shows as a labelled placeholder, and nothing renders through the library
  await expect(diffPane.locator('.review-tour-diff-placeholders')).toContainText('assets/logo.png');
  await expect(diffPane.getByText('Binary file')).toBeVisible();
  await expect(diffPane.locator('diffs-container')).toHaveCount(0);
});

// open a ready two-step tour whose first step is a small parseable patch, for the inline-comment tests
async function openCommentTour(page: Page, { editor = false, second = false, explanation = 'The route renames its constants.', tour: custom, files = {} }: { editor?: boolean; second?: boolean; explanation?: string; tour?: object; files?: Record<string, string> } = {}): Promise<{ dialog: ReturnType<Page['getByRole']>; prompts: string[]; shells: unknown[] }> {
  const routePatch = 'diff --git a/src/route.ts b/src/route.ts\nindex 1111111..2222222 100644\n--- a/src/route.ts\n+++ b/src/route.ts\n@@ -10,4 +10,5 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;\n const d = 5;\n export {};\n';
  const servicePatch = 'diff --git a/src/service.ts b/src/service.ts\nindex 3333333..4444444 100644\n--- a/src/service.ts\n+++ b/src/service.ts\n@@ -4 +4 @@\n-old service\n+new service\n';
  const tour = custom ?? { title: 'Comment tour', overview: 'Review the route constants.', scope: 'working', base: 'HEAD', includeTests: false, includeDocs: false, fingerprint: 'comment-fingerprint-123456', changes: [{ id: 'chg_route0001', file: 'src/route.ts', category: 'implementation', kind: 'hunk', patch: routePatch }, { id: 'chg_service01', file: 'src/service.ts', category: 'implementation', kind: 'hunk', patch: servicePatch }], steps: [{ id: 'route', title: 'Accept the request', explanation, changeIds: ['chg_route0001'] }, { id: 'service', title: 'Apply the operation', explanation: 'The service performs the transition.', changeIds: ['chg_service01'] }] };
  const prompts: string[] = [];
  const shells: unknown[] = [];
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    // with an editor configured, record the editor's shells
    if (editor && url.pathname === '/api/worktrees/owen/shells' && request.method() === 'POST') { shells.push(request.postDataJSON()); return route.fulfill({ status: 201, json: { paneId: '%9' } }); }
    if (editor && url.pathname === '/api/worktrees/owen/panes') return route.fulfill({ json: { panes: [{ paneId: '%9', role: 'shell', agent: false, name: 'nvim' }] } });
    // serve the review console fixture
    if (await fulfillReviewConsole(route, url.pathname, editor, second)) return;
    // serve the working tree's text of a file whose unchanged lines are expanded
    if (url.pathname === '/api/worktrees/owen/comparison/file' && request.method() === 'POST') {
      const { path } = request.postDataJSON() as { path: string };
      const content = files[path];
      return content === undefined ? route.fulfill({ status: 404, json: { error: 'file unavailable' } }) : route.fulfill({ json: { path, base: null, working: { path, size: content.length, binary: false, truncated: false, content } } });
    }
    if (url.pathname === '/api/worktrees/owen/review-tour/jobs' && request.method() === 'POST') return route.fulfill({ status: 202, json: { status: 'pending', job: { id: 'job-comment', expiresAt: '2099-08-24T23:00:00.000Z', retryAfterMs: 10 } } });
    if (url.pathname === '/api/review-tour/jobs/job-comment' && request.method() === 'GET') return route.fulfill({ json: { status: 'ready', tour } });
    if (url.pathname === '/api/review-tour/jobs/job-comment' && request.method() === 'DELETE') return route.fulfill({ status: 204 });
    if (url.pathname === '/api/worktrees/owen/review-tour/fingerprint') return route.fulfill({ json: { status: 'comparison', comparison: { scope: 'working', base: 'HEAD', includeTests: false, includeDocs: false, fingerprint: tour.fingerprint } } });
    // capture the change request
    if (url.pathname === '/api/agents/agent-1/prompt' && request.method() === 'POST') { prompts.push((request.postDataJSON() as { prompt: string }).prompt); return route.fulfill({ status: 204 }); }
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  await page.goto('/');
  const branchButton = page.getByRole('button', { name: /Git status: feature\/review-tour/ });
  await branchButton.click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Working' }).click();
  await startReview(page);
  await expect(branchButton).not.toHaveAttribute('aria-busy');
  await branchButton.click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Open Review' }).click();
  const dialog = page.getByRole('region', { name: (tour as { title: string }).title });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Start tour' }).click();
  return { dialog, prompts, shells };
}

// verify reviewers can comment on diff lines and the comments reach the change request
test('records inline comments on diff lines and sends them located and quoted', async ({ page }) => {
  const { dialog, prompts } = await openCommentTour(page);
  const diffPane = dialog.getByLabel('Relevant changes');
  await expect(diffPane.getByText('const c = 4;')).toBeVisible();

  // hovering a line offers the gutter "+", which opens an editor under that line
  await diffPane.getByText('const c = 4;').hover();
  await diffPane.locator('[data-utility-button]').click();
  const editor = dialog.getByLabel('Comment on line 12');
  await expect(editor).toBeFocused();
  await editor.fill('Rename this constant.');
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(editor).toHaveCount(0);
  const saved = diffPane.locator('.review-tour-inline-comment');
  await expect(saved).toContainText('Line 12');
  await expect(saved).toContainText('Rename this constant.');

  // selecting a range of line numbers, then the "+", comments on the whole range
  await diffPane.locator('[data-column-number="13"]').first().click();
  await diffPane.locator('[data-column-number="14"]').first().click({ modifiers: ['Shift'] });
  await diffPane.locator('[data-utility-button]').click();
  const rangeEditor = dialog.getByLabel('Comment on lines 13–14');
  await expect(rangeEditor).toBeFocused();
  // closing an empty comment discards it
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(diffPane.locator('.review-tour-inline-comment')).toHaveCount(1);
  await diffPane.locator('[data-column-number="13"]').first().click();
  await diffPane.locator('[data-column-number="14"]').first().click({ modifiers: ['Shift'] });
  await diffPane.locator('[data-utility-button]').click();
  await dialog.getByLabel('Comment on lines 13–14').fill('Drop the trailing export.');
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(diffPane.locator('.review-tour-inline-comment')).toHaveCount(2);

  // a saved comment reopens for editing and can be deleted
  await saved.filter({ hasText: 'Drop the trailing export.' }).getByRole('button', { name: 'Edit' }).click();
  await dialog.getByLabel('Comment on lines 13–14').fill('Keep the export; drop the blank line.');
  await dialog.getByRole('button', { name: 'Done' }).click();
  await diffPane.getByText('const b = 3;').hover();
  await diffPane.locator('[data-utility-button]').click();
  await dialog.getByLabel('Comment on line 11').fill('Throwaway');
  await saved.filter({ hasText: 'Line 11' }).getByRole('button', { name: 'Delete' }).click();
  await expect(diffPane.locator('.review-tour-inline-comment')).toHaveCount(2);

  // Escape closes open comment editors before it would close the review: a written one is kept…
  await diffPane.getByText('const b = 3;').hover();
  await diffPane.locator('[data-utility-button]').click();
  await dialog.getByLabel('Comment on line 11').fill('Escape keeps me.');
  await page.keyboard.press('Escape');
  await expect(dialog.getByLabel('Comment on line 11')).toHaveCount(0);
  await expect(saved.filter({ hasText: 'Escape keeps me.' })).toHaveCount(1);
  await expect(dialog).toBeVisible();
  await saved.filter({ hasText: 'Line 11' }).getByRole('button', { name: 'Delete' }).click();
  // …and an empty one is discarded, even with focus outside the editor
  await diffPane.getByText('const b = 3;').hover();
  await diffPane.locator('[data-utility-button]').click();
  await expect(dialog.getByLabel('Comment on line 11')).toBeFocused();
  await dialog.getByLabel('Feedback for this change').focus();
  await page.keyboard.press('Escape');
  await expect(dialog.getByLabel('Comment on line 11')).toHaveCount(0);
  await expect(diffPane.locator('.review-tour-inline-comment')).toHaveCount(2);
  await expect(dialog).toBeVisible();

  // comments belong to their change, so they survive moving between steps
  await dialog.getByRole('button', { name: 'Next' }).click();
  await expect(dialog.getByRole('heading', { name: 'Apply the operation' })).toBeVisible();
  await expect(diffPane.locator('.review-tour-inline-comment')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Back' }).click();
  await expect(diffPane.locator('.review-tour-inline-comment')).toHaveCount(2);
  await dialog.getByLabel('Feedback for this change').fill('Constants read well overall.');

  // both steps are visited, so the summary is already offered
  await dialog.getByRole('button', { name: 'Review summary' }).click();
  const draft = dialog.getByLabel('Consolidated change request');
  await expect(draft).toHaveValue(/Constants read well overall\./u);
  const value = await draft.inputValue();
  expect(value).toContain('## Accept the request (visited)\n\nConstants read well overall.\n\n### src/route.ts:12 (new)\n```diff\n+const c = 4;\n```\nRename this constant.\n\n### src/route.ts:13-14 (new)\n```diff\n const d = 5;\n export {};\n```\nKeep the export; drop the blank line.');
  expect(value).not.toContain('Throwaway');
  await dialog.getByRole('button', { name: 'Send change request' }).click();
  await expect(dialog.getByText('Change request sent to the implementation agent.')).toBeVisible();
  expect(prompts).toEqual([value]);
  // with nothing open, Escape leaves the panel open, and restores it only once it is expanded
  await dialog.getByRole('button', { name: 'Finish' }).focus();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Expand guided review' }).click();
  await expect(page.locator('.log-split > .log-output')).toBeHidden();
  await dialog.getByRole('button', { name: 'Finish' }).focus();
  await page.keyboard.press('Escape');
  await expect(page.locator('.log-split > .log-output')).toBeVisible();
  await expect(dialog).toBeVisible();
});

// verify the jump from a diff to its line in the configured editor
test('opens a diff line in the configured editor from the file header', async ({ page }) => {
  const { dialog, shells } = await openCommentTour(page, { editor: true });
  const diffPane = dialog.getByLabel('Relevant changes');
  await expect(diffPane.getByText('const c = 4;')).toBeVisible();
  // with nothing selected the header opens the diff's first change
  const open = diffPane.getByRole('button', { name: /^Open src\/route\.ts at line \d+ in the editor$/u });
  await expect(open).toHaveAccessibleName('Open src/route.ts at line 11 in the editor');
  // a selected line number moves the jump to that line
  await diffPane.locator('[data-column-number="13"]').first().click();
  await expect(open).toHaveAccessibleName('Open src/route.ts at line 13 in the editor');
  await open.click();
  await expect.poll(() => shells).toEqual([{ editor: true, file: 'src/route.ts', line: 13 }]);
  // the review panel stays open beside the editor's Terminal panel
  await expect(dialog).toBeVisible();
});

// verify the editor jump is offered only with an editor configured
test('hides the editor jump when no editor is configured', async ({ page }) => {
  const { dialog } = await openCommentTour(page);
  const diffPane = dialog.getByLabel('Relevant changes');
  await expect(diffPane.getByText('const c = 4;')).toBeVisible();
  await expect(diffPane.getByRole('button', { name: /in the editor$/u })).toHaveCount(0);
});

// a two-step tour of one file: the first step changes lines 5 and 35, the second inserts two lines
// between them; `working` is the file those hunks were taken from
function mergedTourFixture(): { tour: object; working: string[] } {
  const base = Array.from({ length: 40 }, (_, index) => `const v${index + 1} = ${index + 1};`);
  const working = [...base];
  working[4] = 'const v5 = 50;';
  working[34] = 'const v35 = 350;';
  working.splice(20, 0, 'const extra1 = 1;', 'const extra2 = 2;');
  const header = 'diff --git a/src/route.ts b/src/route.ts\nindex 1111111..2222222 100644\n--- a/src/route.ts\n+++ b/src/route.ts\n';
  const context = (from: number, to: number) => base.slice(from - 1, to).map(line => ` ${line}`).join('\n');
  const first = `${header}@@ -2,7 +2,7 @@\n${context(2, 4)}\n-${base[4]}\n+const v5 = 50;\n${context(6, 8)}\n`;
  const inserted = `${header}@@ -18,6 +18,8 @@\n${context(18, 20)}\n+const extra1 = 1;\n+const extra2 = 2;\n${context(21, 23)}\n`;
  const last = `${header}@@ -32,7 +34,7 @@\n${context(32, 34)}\n-${base[34]}\n+const v35 = 350;\n${context(36, 38)}\n`;
  const tour = { title: 'Merged tour', overview: 'Review the route values.', scope: 'working', base: 'HEAD', includeTests: false, includeDocs: false, fingerprint: 'merged-fingerprint-123456', changes: [{ id: 'chg_first0001', file: 'src/route.ts', category: 'implementation', kind: 'hunk', patch: first }, { id: 'chg_extra0001', file: 'src/route.ts', category: 'implementation', kind: 'hunk', patch: inserted }, { id: 'chg_last00001', file: 'src/route.ts', category: 'implementation', kind: 'hunk', patch: last }], steps: [{ id: 'values', title: 'Change the values', explanation: 'Two values change.', changeIds: ['chg_first0001', 'chg_last00001'] }, { id: 'extras', title: 'Add the extras', explanation: 'Two constants are added.', changeIds: ['chg_extra0001'] }] };
  return { tour, working };
}

// verify a step's hunks of one file share one diff whose gaps expand to the current file, showing
// another step's change there as plain lines that take no comment
test('merges a step\'s hunks of one file into one expandable diff', async ({ page }) => {
  const { tour, working } = mergedTourFixture();
  const { dialog } = await openCommentTour(page, { tour, files: { 'src/route.ts': `${working.join('\n')}\n` } });
  const diffPane = dialog.getByLabel('Relevant changes');
  // both hunks sit in one diff of the file
  await expect(diffPane.getByText('const v5 = 50;')).toBeVisible();
  await expect(diffPane.getByText('const v35 = 350;')).toBeVisible();
  await expect(diffPane.locator('[data-diffs-header]')).toHaveCount(1);
  await expect(diffPane.getByText('const extra1 = 1;')).toHaveCount(0);

  // a removed line in the second hunk still comments on its base line
  await diffPane.getByText('const v35 = 35;').hover();
  await diffPane.locator('[data-utility-button]').click();
  await dialog.getByLabel('Comment on line 35').fill('Why 350?');
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(diffPane.locator('.review-tour-inline-comment')).toContainText('Line 35');

  // expanding the gap shows the other step's added lines as plain lines of the current file
  await diffPane.locator('[data-separator]', { hasText: '25 unmodified lines' }).locator('[data-expand-button]').first().click();
  await expect(diffPane.getByText('const extra1 = 1;')).toBeVisible();
  await expect(diffPane.locator('[data-line-type="context-expanded"]', { hasText: 'const extra1 = 1;' }).first()).toBeVisible();
  await expect(diffPane.locator('[data-line-type="change-addition"]', { hasText: 'const extra1 = 1;' })).toHaveCount(0);
  await expect(diffPane.getByText('const v35 = 350;')).toBeVisible();
  await expect(diffPane.locator('.review-tour-inline-comment')).toContainText('Why 350?');
  // an expanded line offers no comment
  await diffPane.getByText('const extra1 = 1;').hover();
  await expect(diffPane.locator('[data-utility-button]')).toBeHidden();
  await diffPane.getByText('const v5 = 50;').hover();
  await expect(diffPane.locator('[data-utility-button]')).toBeVisible();
});

// verify a gap that cannot expand says why in a toast instead of only on the console
test('explains in a toast when a merged diff cannot expand', async ({ page }) => {
  const { tour, working } = mergedTourFixture();
  const changed = [...working];
  changed[5] = 'const v6 = 60;';
  const { dialog } = await openCommentTour(page, { tour, files: { 'src/route.ts': `${changed.join('\n')}\n` } });
  const diffPane = dialog.getByLabel('Relevant changes');
  await diffPane.locator('[data-separator]', { hasText: '25 unmodified lines' }).locator('[data-expand-button]').first().click();
  const toast = page.getByRole('alert').filter({ hasText: 'Could not expand src/route.ts' });
  await expect(toast).toContainText('The file changed since the tour was made.');
  await expect(diffPane.getByText('const extra1 = 1;')).toHaveCount(0);
});

// keep a portal-owned review mounted when it becomes the final visible split
test('keeps the final guided review visible after a guarded minimize', async ({ page }) => {
  const { dialog } = await openCommentTour(page);
  const output = page.locator('.log-split > .log-output');
  await expect(output).toBeVisible();

  await page.getByRole('button', { name: 'Minimize agent output' }).click();
  await expect(output).toHaveCount(0);
  await expect(dialog).toBeVisible();

  await dialog.getByRole('button', { name: 'Minimize guided review' }).click();
  await expect(dialog).toBeVisible();
  const error = page.locator('body > .toast-region .operation-feedback.error[role="alert"]').filter({ hasText: /split.*visible|visible.*split/iu });
  await expect(error).toBeVisible();
  await expect(error.locator('.toast-timer-bar')).toHaveCSS('animation-duration', '5s');
  await expect(error).toHaveCount(0, { timeout: 6_500 });
});

// verify hidden lines expanded in a step come back after a Workspace switch and a minimize, while
// the step revisited from another starts collapsed
test('keeps a step\'s expanded lines across a Workspace switch and a minimize', async ({ page }) => {
  const { tour, working } = mergedTourFixture();
  const { dialog } = await openCommentTour(page, { tour, second: true, files: { 'src/route.ts': `${working.join('\n')}\n` } });
  const diffPane = dialog.getByLabel('Relevant changes');
  const expanded = diffPane.locator('[data-line-type="context-expanded"]', { hasText: 'const extra1 = 1;' }).first();
  await diffPane.locator('[data-separator]', { hasText: '25 unmodified lines' }).locator('[data-expand-button]').first().click();
  await expect(expanded).toBeVisible();

  // switching to another Workspace and back
  await page.getByRole('tab', { name: /^Delta/u }).click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole('tab', { name: /^Owen/u }).click();
  await expect(dialog).toBeVisible();
  await expect(expanded).toBeVisible();

  // minimizing and reopening
  await dialog.getByRole('button', { name: 'Minimize guided review' }).click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Open Review' }).click();
  await expect(dialog).toBeVisible();
  await expect(expanded).toBeVisible();

  // leaving the step and coming back starts it collapsed
  await dialog.getByRole('button', { name: 'Next' }).click();
  await expect(dialog.getByText('Two constants are added.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Back' }).click();
  await expect(diffPane.getByText('const v5 = 50;')).toBeVisible();
  await expect(diffPane.locator('[data-separator]', { hasText: '25 unmodified lines' }).first()).toBeVisible();
  // a restore would expand straight away; give it the time to and confirm it did not
  await page.waitForTimeout(300);
  await expect(diffPane.getByText('const extra1 = 1;')).toHaveCount(0);
});

// verify a gap that failed to expand is not tried again after a Workspace switch, so its toast stays gone
test('does not retry a failed expansion after a Workspace switch', async ({ page }) => {
  const { tour, working } = mergedTourFixture();
  const changed = [...working];
  changed[5] = 'const v6 = 60;';
  const { dialog } = await openCommentTour(page, { tour, second: true, files: { 'src/route.ts': `${changed.join('\n')}\n` } });
  const diffPane = dialog.getByLabel('Relevant changes');
  let fileLoads = 0;
  page.on('request', request => { if (request.url().endsWith('/comparison/file')) fileLoads += 1; });
  await diffPane.locator('[data-separator]', { hasText: '25 unmodified lines' }).locator('[data-expand-button]').first().click();
  await expect(page.getByRole('alert').filter({ hasText: 'Could not expand src/route.ts' })).toBeVisible();
  const loads = fileLoads;

  await page.getByRole('tab', { name: /^Delta/u }).click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole('tab', { name: /^Owen/u }).click();
  await expect(diffPane.getByText('const v5 = 50;')).toBeVisible();
  // a retry would load the file straight away; give it the time to and confirm it did not
  await page.waitForTimeout(300);
  expect(fileLoads).toBe(loads);
});

// verify a narrow desktop panel folds the step's notes into the drawer, and expanding unfolds them
test('folds the step notes into a drawer while the panel is narrow', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const { dialog } = await openCommentTour(page);
  await expect(dialog.getByRole('button', { name: 'Show step notes' })).toBeVisible();
  await expect(dialog.getByLabel('Feedback for this change')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Expand guided review' }).click();
  await expect(dialog.getByRole('button', { name: 'Show step notes' })).toHaveCount(0);
  await expect(dialog.getByLabel('Feedback for this change')).toBeVisible();
});

// verify switching Workspaces and minimizing each return the step to where it was being read, while
// moving to another step still starts that step at the top
test('keeps the step scroll across a Workspace switch and a minimize', async ({ page }) => {
  // both steps are tall enough to scroll, so a step left scrolled cannot pass for one at the top
  const longPatch = (file: string) => `diff --git a/${file} b/${file}\nindex 1111111..2222222 100644\n--- a/${file}\n+++ b/${file}\n@@ -0,0 +1,150 @@\n${Array.from({ length: 150 }, (_, index) => `+const line${index} = ${index};`).join('\n')}\n`;
  const longExplanation = (opening: string) => [opening, ...Array.from({ length: 40 }, (_, index) => `Paragraph ${index} of the walkthrough.`)].join('\n\n');
  const tour = { title: 'Scroll tour', overview: 'Review the long route.', scope: 'working', base: 'HEAD', includeTests: false, includeDocs: false, fingerprint: 'scroll-fingerprint-1234567', changes: [{ id: 'chg_route0001', file: 'src/route.ts', category: 'implementation', kind: 'hunk', patch: longPatch('src/route.ts') }, { id: 'chg_service01', file: 'src/service.ts', category: 'implementation', kind: 'hunk', patch: longPatch('src/service.ts') }], steps: [{ id: 'route', title: 'Accept the request', explanation: longExplanation('The route accepts the request.'), changeIds: ['chg_route0001'] }, { id: 'service', title: 'Apply the operation', explanation: longExplanation('The service performs the transition.'), changeIds: ['chg_service01'] }] };
  const { dialog } = await openCommentTour(page, { tour, second: true });
  const narration = dialog.locator('.review-tour-narration');
  const diffs = dialog.locator('.review-tour-diff-scroll');
  await expect(diffs.getByText('const line0 = 0;')).toBeVisible();
  const scrollTops = async () => [await narration.evaluate(element => element.scrollTop), await diffs.evaluate(element => element.scrollTop)];
  await narration.evaluate(element => { element.scrollTop = 300; });
  await diffs.evaluate(element => { element.scrollTop = 900; });
  await expect.poll(scrollTops).toEqual([300, 900]);
  await expect(diffs.getByText('const line0 = 0;')).not.toBeInViewport();
  const readLine = diffs.getByText('const line50 = 50;');
  await expect(readLine).toBeInViewport();

  // switching to another Workspace and back
  await page.getByRole('tab', { name: /^Delta/u }).click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole('tab', { name: /^Owen/u }).click();
  await expect(dialog).toBeVisible();
  await expect.poll(scrollTops).toEqual([300, 900]);
  await expect(readLine).toBeInViewport();

  // minimizing and reopening
  await dialog.getByRole('button', { name: 'Minimize guided review' }).click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Open Review' }).click();
  await expect(dialog).toBeVisible();
  await expect.poll(scrollTops).toEqual([300, 900]);
  await expect(readLine).toBeInViewport();

  // another step starts at the top, and stays there across a switch
  await dialog.getByRole('button', { name: 'Next' }).click();
  await expect(dialog.getByText('The service performs the transition.')).toBeVisible();
  await expect.poll(scrollTops).toEqual([0, 0]);
  await page.getByRole('tab', { name: /^Delta/u }).click();
  await page.getByRole('tab', { name: /^Owen/u }).click();
  await expect(dialog.getByText('The service performs the transition.')).toBeVisible();
  await expect.poll(scrollTops).toEqual([0, 0]);

  // leaving the step for the summary forgets its place
  await expect(diffs.getByText('const line0 = 0;')).toBeVisible();
  await narration.evaluate(element => { element.scrollTop = 300; });
  await diffs.evaluate(element => { element.scrollTop = 900; });
  await expect.poll(scrollTops).toEqual([300, 900]);
  await dialog.getByRole('button', { name: 'Review summary' }).click();
  await dialog.getByRole('button', { name: 'Back to tour' }).click();
  await expect(dialog.getByText('The service performs the transition.')).toBeVisible();
  await expect.poll(scrollTops).toEqual([0, 0]);
});

// verify a write-up taller than the phone drawer pushes the feedback box below it instead of under it
test('keeps a long write-up above the step feedback in the phone drawer', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { dialog } = await openCommentTour(page, { explanation: Array.from({ length: 30 }, (_, index) => `Paragraph ${index + 1} explains the route constants.`).join('\n\n') });
  await dialog.getByRole('button', { name: 'Show step notes' }).click();
  const notesDrawer = dialog.getByRole('dialog', { name: 'Step notes' });
  const layout = await notesDrawer.evaluate(element => ({ explanation: element.querySelector('.review-tour-explanation')!.getBoundingClientRect().bottom, feedback: element.querySelector('label')!.getBoundingClientRect().top, overflow: element.scrollHeight > element.clientHeight }));
  expect(layout.overflow).toBe(true);
  expect(layout.feedback).toBeGreaterThanOrEqual(layout.explanation);
  await notesDrawer.getByLabel('Feedback for this change').scrollIntoViewIfNeeded();
  await expect(notesDrawer.getByLabel('Feedback for this change')).toBeInViewport();
});

// verify the touch path: tapping a line number reveals the gutter "+" without any hover
test('opens an inline comment from a tapped line number on touch screens', async ({ browser }) => {
  const context = await browser.newContext({ baseURL: 'http://127.0.0.1:4173', viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const { dialog } = await openCommentTour(page);
  const diffPane = dialog.getByLabel('Relevant changes');
  await expect(diffPane.getByText('const c = 4;')).toBeVisible();
  await diffPane.locator('[data-column-number="12"]').first().tap();
  await diffPane.locator('[data-utility-button]').tap();
  const editor = dialog.getByLabel('Comment on line 12');
  await expect(editor).toBeVisible();
  await editor.fill('Tapped comment.');
  await dialog.getByRole('button', { name: 'Done' }).tap();
  await expect(diffPane.locator('.review-tour-inline-comment')).toContainText('Tapped comment.');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await context.close();
});

// verify actionable generator authentication feedback
test('explains when the server Codex login expires', async ({ page }) => {
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    // serve the review console fixture
    if (await fulfillReviewConsole(route, url.pathname)) return;
    // start one bounded tour job
    if (url.pathname === '/api/worktrees/owen/review-tour/jobs' && request.method() === 'POST') return route.fulfill({ status: 202, json: { status: 'pending', job: { id: 'job-auth', expiresAt: '2026-08-17T23:00:00.000Z', retryAfterMs: 10 } } });
    // report the expired generator login
    if (url.pathname === '/api/review-tour/jobs/job-auth' && request.method() === 'GET') return route.fulfill({ status: 503, json: { status: 'error', jobId: 'job-auth', error: { code: 'authentication_required', retryable: false } } });
    // reap obsolete jobs
    if (url.pathname === '/api/review-tour/jobs/job-auth' && request.method() === 'DELETE') return route.fulfill({ status: 204 });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });

  await page.goto('/');
  const branchButton = page.getByRole('button', { name: /Git status: feature\/review-tour/ });
  await branchButton.click();
  await startReview(page);
  await expect(branchButton).not.toHaveAttribute('aria-busy');
  await branchButton.click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Open Review' }).click();
  const dialog = page.getByRole('region', { name: 'Generating change tour' });
  await expect(dialog.getByText('Unable to build tour', { exact: true })).toBeVisible();
  await expect(dialog.getByText('The server’s Codex login expired. Sign in to Codex on the server, then try again.')).toBeVisible();
});

// verify transient polling recovery
test('keeps polling through temporary console failures', async ({ page }) => {
  let polls = 0;
  const tour = { title: 'Recovered routing tour', overview: 'Follow the recovered request path.', scope: 'working', base: 'HEAD', includeTests: false, includeDocs: false, fingerprint: 'recovered-fingerprint-123456', changes: [{ id: 'chg_route0001', file: 'src/route.ts', category: 'implementation', kind: 'hunk', patch: '@@ -1 +1 @@\n-old\n+new' }], steps: [{ id: 'route', title: 'Apply the route', explanation: 'The route applies the recovered change.', changeIds: ['chg_route0001'] }] };
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    // serve the review console fixture
    if (await fulfillReviewConsole(route, url.pathname)) return;
    // start one bounded tour job
    if (url.pathname === '/api/worktrees/owen/review-tour/jobs' && request.method() === 'POST') return route.fulfill({ status: 202, json: { status: 'pending', job: { id: 'job-recovered', expiresAt: '2099-08-24T23:00:00.000Z', retryAfterMs: 10 } } });
    // recover after repeated transient poll failures
    if (url.pathname === '/api/review-tour/jobs/job-recovered' && request.method() === 'GET') {
      polls += 1;
      // simulate a temporary console outage
      if (polls <= 5) return route.fulfill({ status: 503, json: { error: 'Console unavailable' } });
      return route.fulfill({ json: { status: 'ready', tour } });
    }
    // reap obsolete jobs
    if (url.pathname === '/api/review-tour/jobs/job-recovered' && request.method() === 'DELETE') return route.fulfill({ status: 204 });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });

  await page.goto('/');
  let reconnectFlashes = 0;
  // capture accessible reconnect appearances
  page.on('console', message => {
    // count only the observer marker
    if (message.text() === 'review-tour-reconnect-flash') reconnectFlashes += 1;
  });
  await page.evaluate(() => {
    let overlayVisible = false;
    // count each reconnect overlay appearance
    const observer = new MutationObserver(() => {
      const visible = document.querySelector('[role="alert"][aria-label="Reconnecting to console"]') !== null;
      // record only new appearances
      if (visible && !overlayVisible) console.debug('review-tour-reconnect-flash');
      overlayVisible = visible;
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  const branchButton = page.getByRole('button', { name: /Git status: feature\/review-tour/ });
  await branchButton.click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Working' }).click();
  await startReview(page);
  await expect(branchButton).not.toHaveAttribute('aria-busy');
  expect(polls).toBe(6);
  await branchButton.click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Open Review' }).click();
  await expect(page.getByRole('region', { name: 'Recovered routing tour' })).toBeVisible();
  expect(reconnectFlashes).toBe(0);
});

// verify transient start recovery
test('retries temporary failures while starting a tour', async ({ page }) => {
  let starts = 0;
  const requestIds: string[] = [];
  const tour = { title: 'Recovered start tour', overview: 'Follow the request after startup recovery.', scope: 'working', base: 'HEAD', includeTests: false, includeDocs: false, fingerprint: 'recovered-start-1234567890', changes: [{ id: 'chg_route0001', file: 'src/route.ts', category: 'implementation', kind: 'hunk', patch: '@@ -1 +1 @@\n-old\n+new' }], steps: [{ id: 'route', title: 'Apply the route', explanation: 'The route applies the recovered change.', changeIds: ['chg_route0001'] }] };
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    // serve the review console fixture
    if (await fulfillReviewConsole(route, url.pathname)) return;
    // recover after two transient start failures
    if (url.pathname === '/api/worktrees/owen/review-tour/jobs' && request.method() === 'POST') {
      starts += 1;
      requestIds.push(request.headers()['idempotency-key'] ?? '');
      // simulate lost start acknowledgements
      if (starts <= 2) return route.fulfill({ status: 503, json: { error: 'Console unavailable' } });
      return route.fulfill({ status: 202, json: { status: 'pending', job: { id: 'job-start-recovered', expiresAt: '2099-08-24T23:00:00.000Z', retryAfterMs: 10 } } });
    }
    // return the recovered tour
    if (url.pathname === '/api/review-tour/jobs/job-start-recovered' && request.method() === 'GET') return route.fulfill({ json: { status: 'ready', tour } });
    // reap obsolete jobs
    if (url.pathname === '/api/review-tour/jobs/job-start-recovered' && request.method() === 'DELETE') return route.fulfill({ status: 204 });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });

  await page.goto('/');
  const branchButton = page.getByRole('button', { name: /Git status: feature\/review-tour/ });
  await branchButton.click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Working' }).click();
  await startReview(page);
  await expect(branchButton).not.toHaveAttribute('aria-busy');
  expect(starts).toBe(3);
  expect(new Set(requestIds).size).toBe(1);
  expect(requestIds[0]).not.toBe('');
  await branchButton.click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Open Review' }).click();
  await expect(page.getByRole('region', { name: 'Recovered start tour' })).toBeVisible();
});

// verify cancellation stops scheduled starts
test('does not retry a tour start after cancellation', async ({ page }) => {
  let starts = 0;
  let releaseStartFailure = () => {};
  const startFailure = new Promise<void>(resolve => { releaseStartFailure = resolve; });
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    // serve the review console fixture
    if (await fulfillReviewConsole(route, url.pathname)) return;
    // leave one retry waiting in backoff
    if (url.pathname === '/api/worktrees/owen/review-tour/jobs' && request.method() === 'POST') {
      starts += 1;
      // hold the first response until the dialog opens
      if (starts === 1) await startFailure;
      return route.fulfill({ status: 503, json: { error: 'Console unavailable' } });
    }
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });

  await page.goto('/');
  const branchButton = page.getByRole('button', { name: /Git status: feature\/review-tour/ });
  await branchButton.click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Working' }).click();
  await startReview(page);
  await expect.poll(() => starts).toBe(1);
  await branchButton.click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Generating…' }).click();
  const dialog = page.getByRole('region', { name: 'Generating change tour' });
  const failedStart = page.waitForResponse(response => new URL(response.url()).pathname === '/api/worktrees/owen/review-tour/jobs' && response.status() === 503);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  releaseStartFailure();
  await failedStart;
  await expect(dialog.getByText('Tour cancelled', { exact: true })).toBeVisible();
  await page.waitForTimeout(750);
  expect(starts).toBe(1);
});

// verify control-loss feedback
test('explains when another browser controls the console', async ({ page }) => {
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    // serve the review console fixture
    if (await fulfillReviewConsole(route, url.pathname)) return;
    // reject a generation after control moves elsewhere
    if (url.pathname === '/api/worktrees/owen/review-tour/jobs' && request.method() === 'POST') return route.fulfill({ status: 423, json: { error: 'another client is active' } });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });

  await page.goto('/');
  const branchButton = page.getByRole('button', { name: /Git status: feature\/review-tour/ });
  await branchButton.click();
  await startReview(page);
  await expect(branchButton).not.toHaveAttribute('aria-busy');
  await branchButton.click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Open Review' }).click();
  const dialog = page.getByRole('region', { name: 'Generating change tour' });
  await expect(dialog.getByText('Unable to build tour', { exact: true })).toBeVisible();
  await expect(dialog.getByText('Another browser controls this console. Take control, then try again.')).toBeVisible();
});

test('restores the worktree review after reload and dismisses it when stale', async ({ page }) => {
  let reviewStored = true;
  let generationRequests = 0;
  const tour = { title: 'Mobile layout', overview: 'Resume the saved implementation walkthrough.', scope: 'pr', base: 'origin/main', includeTests: false, includeDocs: false, fingerprint: 'stored-fingerprint-123456', changes: [{ id: 'chg_route0001', file: 'src/route.ts', category: 'implementation', kind: 'hunk', patch: '@@ -1 +1 @@\n-old\n+new' }], steps: [{ id: 'route', title: 'Accept the request', explanation: 'The route delegates to the service.', changeIds: ['chg_route0001'] }] };
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    // serve the authenticated console fixture
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, reviewTour: { available: true }, reviews: reviewStored ? [{ worktreeId: 'cora', branch: 'feature/review-tour', savedAt: '2026-08-08T18:00:00.000Z', title: tour.title, scope: tour.scope, includeTests: false, includeDocs: false, fingerprint: tour.fingerprint }] : [], agents: [{ id: 'agent-1', sessionId: 'socket:$1', home: '/worktrees/cora', worktreeId: 'cora', worktreeLabel: 'Cora', branch: 'feature/review-tour', title: 'Ready', gitStatus: { files: 1, staged: 0, unstaged: 1, untracked: 0, conflicted: 0 }, gitPrStatus: { base: 'origin/main', files: 1 } }], projects: [] } });
    // serve common agent dependencies
    if (await fulfillAgentSupport(route, url.pathname)) return;
    // restore the durable artifact
    if (url.pathname === '/api/worktrees/cora/review-tour' && request.method() === 'GET') return route.fulfill({ json: { status: 'ready', review: { worktreeId: 'cora', branch: 'feature/review-tour', savedAt: '2026-08-08T18:00:00.000Z', tour } } });
    if (url.pathname === '/api/worktrees/cora/review-tour' && request.method() === 'DELETE') { reviewStored = false; return route.fulfill({ status: 204 }); }
    if (url.pathname === '/api/worktrees/cora/review-tour/fingerprint') return route.fulfill({ json: { status: 'comparison', comparison: { scope: 'pr', base: 'origin/main', includeTests: false, includeDocs: false, fingerprint: 'newer-fingerprint-123456' } } });
    if (url.pathname === '/api/worktrees/cora/review-tour/jobs') { generationRequests += 1; return route.fulfill({ status: 500 }); }
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });

  await page.goto('/');
  const branchButton = page.getByRole('button', { name: /Git status: feature\/review-tour/ });
  await expect(page.getByRole('button', { name: /Open (generating |out-of-date )?guided review/u })).toHaveCount(0);
  await branchButton.click();
  const statusPanel = page.getByRole('region', { name: 'Changed files' });
  await expect(statusPanel.getByRole('button', { name: 'Open Review' })).toBeVisible();
  await statusPanel.getByRole('button', { name: 'Open Review' }).click();
  const dialog = page.getByRole('region', { name: 'Implementation walkthrough' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'Mobile layout' })).toHaveCount(0);
  await expect(dialog.getByText('Changes updated')).toBeVisible();
  expect(generationRequests).toBe(0);
  await dialog.getByRole('button', { name: 'Dismiss' }).click();
  await expect(dialog).toBeHidden();
  await branchButton.click();
  await expect(statusPanel.getByRole('button', { name: 'Review', exact: true })).toBeVisible();
  await expect(statusPanel.getByRole('button', { name: 'Open Review' })).toHaveCount(0);

  await page.reload();
  await expect(page.getByRole('button', { name: /Open (generating |out-of-date )?guided review/u })).toHaveCount(0);
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await expect(page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Review', exact: true })).toBeVisible();
  expect(generationRequests).toBe(0);
});

// A guided review is the Worktree's, not an Agent's: it stays open, and holds its tab, when the
// Worktree's last Agent exits. With no Agent there, its change request has nowhere to go.
test('keeps a guided review open after the Worktree\'s last Agent exits', async ({ page }) => {
  let agentRunning = true;
  let dashboardRequests = 0;
  const tour = { title: 'Mobile layout', overview: 'Resume the saved implementation walkthrough.', scope: 'pr', base: 'origin/main', includeTests: false, includeDocs: false, fingerprint: 'stored-fingerprint-123456', changes: [{ id: 'chg_route0001', file: 'src/route.ts', category: 'implementation', kind: 'hunk', patch: '@@ -1 +1 @@\n-old\n+new' }], steps: [{ id: 'route', title: 'Accept the request', explanation: 'The route delegates to the service.', changeIds: ['chg_route0001'] }] };
  const gitStatus = { files: 1, staged: 0, unstaged: 1, untracked: 0, conflicted: 0 };
  const gitPrStatus = { base: 'origin/main', files: 1 };
  const agent = { id: 'agent-1', sessionId: 'socket:$1', home: '/worktrees/cora', worktreeId: 'cora', worktreeLabel: 'Cora', branch: 'feature/review-tour', title: 'Ready', gitStatus, gitPrStatus };
  const view = { id: 'cora', projectId: 'remote-agents', label: 'Cora', path: '/worktrees/cora', available: true, pinned: false, main: false, detached: false, locked: false, order: 0, branch: 'feature/review-tour', gitStatus, gitPrStatus };
  const stored = { worktreeId: 'cora', branch: 'feature/review-tour', savedAt: '2026-08-08T18:00:00.000Z', title: tour.title, scope: tour.scope, includeTests: false, includeDocs: false, fingerprint: tour.fingerprint };
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') { dashboardRequests += 1; return route.fulfill({ json: { generation: dashboardRequests, reviewTour: { available: true }, reviews: [stored], agents: agentRunning ? [agent] : [], projects: [{ id: 'remote-agents', label: 'Remote Agents', available: true, worktrees: [view] }] } }); }
    if (await fulfillAgentSupport(route, url.pathname)) return;
    if (url.pathname === '/api/worktrees/cora/review-tour' && request.method() === 'GET') return route.fulfill({ json: { status: 'ready', review: { ...stored, tour } } });
    if (url.pathname === '/api/worktrees/cora/review-tour/fingerprint') return route.fulfill({ json: { status: 'comparison', comparison: { scope: 'pr', base: 'origin/main', includeTests: false, includeDocs: false, fingerprint: tour.fingerprint } } });
    if (url.pathname === '/api/worktrees/cora/review-tour/asks') return route.fulfill({ json: { status: 'ready', threads: [], pending: [] } });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });

  await page.goto('/');
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Open Review' }).click();
  const dialog = page.getByRole('region', { name: 'Implementation walkthrough' });
  await expect(dialog.getByRole('button', { name: 'Start tour' })).toBeVisible();

  agentRunning = false;
  const before = dashboardRequests;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(() => dashboardRequests).toBeGreaterThan(before);
  await expect(page.getByRole('button', { name: 'Launch agent' }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Switch Agent at Cora' })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: /Cora/u })).toBeVisible();

  await dialog.getByRole('button', { name: 'Start tour' }).click();
  await dialog.getByLabel('Feedback for this change').fill('Validate the request first.');
  await dialog.getByRole('button', { name: 'Review summary' }).click();
  await expect(dialog.getByRole('heading', { name: 'Review complete' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Send change request' })).toBeDisabled();
});

// a Worktree with no Agent starts a guided review from its git status
test('starts a guided review in a Worktree with no Agent', async ({ page }) => {
  const starts: string[] = [];
  const gitStatus = { files: 1, staged: 0, unstaged: 1, untracked: 0, conflicted: 0 };
  const view = { id: 'cora', projectId: 'remote-agents', label: 'Cora', path: '/worktrees/cora', available: true, pinned: true, main: false, detached: false, locked: false, order: 0, branch: 'feature/review-tour', gitStatus, gitPrStatus: { base: 'origin/main', files: 1 } };
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, reviewTour: { available: true }, agents: [], projects: [{ id: 'remote-agents', label: 'Remote Agents', available: true, worktrees: [view] }] } });
    if (await fulfillAgentSupport(route, url.pathname)) return;
    if (url.pathname.endsWith('/review-tour/jobs') && request.method() === 'POST') { starts.push(url.pathname); return route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob('job-1') } }); }
    if (url.pathname === '/api/review-tour/jobs/job-1') return route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob('job-1') } });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });

  await page.goto('/');
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await startReview(page);
  await expect.poll(() => starts).toEqual(['/api/worktrees/cora/review-tour/jobs']);
});

// the dashboard capabilities a configured Claude tour with Review presets reports
const claudeReviewCapabilities = {
  reviewTour: { available: true, agent: 'claude', effort: 'low', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  codeReview: { defaultPreset: 'correctness', presets: [
    { id: 'correctness', label: 'Correctness', agent: 'claude', effort: 'high', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], available: true },
    { id: 'security', label: 'Security', agent: 'codex', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'], available: true },
    { id: 'performance', label: 'Performance', agent: 'codex', efforts: [], available: false, reason: 'authentication_required' }
  ] }
};
const startSheetAgent = { id: 'agent-1', sessionId: 'socket:$1', home: '/worktrees/owen', worktreeId: 'owen', worktreeLabel: 'Owen', branch: 'feature/review-tour', title: 'Ready', gitStatus: { files: 1, staged: 0, unstaged: 1, untracked: 0, conflicted: 0, changes: [{ code: ' M', path: 'src/route.ts', additions: 2, deletions: 1, category: 'implementation' }] }, gitPrStatus: { base: 'origin/main', files: 1, changes: [{ code: 'M ', path: 'src/route.ts', additions: 2, deletions: 1, category: 'implementation' }] } };

test('starts a tour with the chosen comparison, tour effort and AI code review', async ({ page }) => {
  const jobRequests: unknown[] = [];
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, ...claudeReviewCapabilities, agents: [startSheetAgent], projects: [] } });
    if (await fulfillAgentSupport(route, url.pathname)) return;
    if (url.pathname === '/api/worktrees/owen/review-tour/jobs' && request.method() === 'POST') {
      jobRequests.push(request.postDataJSON());
      return route.fulfill({ status: 202, json: { status: 'pending', job: { id: 'job-1', expiresAt: '2099-01-01T00:00:00.000Z', retryAfterMs: 1_000 }, codeReview: { job: { id: 'review-1', expiresAt: '2099-01-01T00:00:00.000Z', retryAfterMs: 1_000 } } } });
    }
    if (/^\/api\/(review-tour|code-review)\/jobs\/[\w-]+$/u.test(url.pathname)) return route.fulfill({ status: 202, json: { status: 'pending', job: { id: 'job-1', expiresAt: '2099-01-01T00:00:00.000Z', retryAfterMs: 1_000 } } });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });

  await page.goto('/');
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Review', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Start guided review' });
  await expect(sheet.getByText('Narrated by Claude')).toBeVisible();
  await expect(sheet.getByLabel('Tour effort').locator('option').first()).toHaveText('Default (low)');
  const addReview = sheet.getByLabel('Add AI code review');
  await expect(addReview).not.toBeChecked();
  await expect(sheet.getByLabel('Preset')).toHaveCount(0);
  await sheet.getByLabel('Tests').check();
  await sheet.getByLabel('Tour effort').selectOption('high');
  await addReview.check();
  // the default preset opens on its configured effort; an unavailable preset is listed disabled with its reason
  await expect(sheet.getByLabel('Preset')).toHaveValue('correctness');
  await expect(sheet.getByLabel('Review effort')).toHaveValue('high');
  await expect(sheet.getByRole('option', { name: 'Performance (Sign in to Codex on the server)' })).toHaveAttribute('disabled', '');
  await sheet.getByLabel('Preset').selectOption('security');
  await expect(sheet.getByLabel('Review effort')).toHaveValue('');
  await sheet.getByLabel('Review effort').selectOption('medium');
  await sheet.getByLabel('Extra focus').fill('look hard at the migration');
  await sheet.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect.poll(() => jobRequests).toEqual([{ scope: 'pr', includeTests: true, includeDocs: false, effort: 'high', codeReview: { preset: 'security', effort: 'medium', focus: 'look hard at the migration' } }]);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('rac.code-review-choice') ?? 'null'))).toEqual({ preset: 'security', efforts: { security: 'medium' } });

  // the next start reopens the last checkboxes, preset and effort, with no extra focus
  await page.reload();
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Review', exact: true }).click();
  await expect(sheet.getByLabel('Tests')).toBeChecked();
  await expect(sheet.getByLabel('Docs')).not.toBeChecked();
  await expect(sheet.getByLabel('Add AI code review')).toBeChecked();
  await expect(sheet.getByLabel('Preset')).toHaveValue('security');
  await expect(sheet.getByLabel('Review effort')).toHaveValue('medium');
  await expect(sheet.getByLabel('Extra focus')).toHaveValue('');
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  expect(jobRequests).toHaveLength(1);
});

test('offers Since my review once I have reviewed the pull request, and names the reviewed commit in the tour', async ({ page }) => {
  const reviewedCommit = `a1b2c3d${'0'.repeat(33)}`;
  const jobRequests: unknown[] = [];
  const fingerprints: string[] = [];
  let availabilityReads = 0;
  const patch = 'diff --git a/src/route.ts b/src/route.ts\nindex 1111111..2222222 100644\n--- a/src/route.ts\n+++ b/src/route.ts\n@@ -1 +1 @@\n-old route\n+fixed route\n';
  const tour = { title: 'Review fixes', overview: 'The author answered the review.', scope: 'since-review', reviewedCommit, baseBranch: 'main', base: 'a1b2c3d (rebased)', baseTree: 'b'.repeat(40), includeTests: false, includeDocs: false, fingerprint: 'since-review-1234567890', changes: [{ id: 'chg_route0001', file: 'src/route.ts', category: 'implementation', kind: 'hunk', patch }], steps: [{ id: 'route', title: 'Fix the route', explanation: 'The route now validates.', changeIds: ['chg_route0001'] }] };
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, ...claudeReviewCapabilities, agents: [startSheetAgent], projects: [] } });
    if (await fulfillAgentSupport(route, url.pathname)) return;
    if (url.pathname === '/api/worktrees/owen/review-tour/since-review') { availabilityReads += 1; return route.fulfill({ json: { status: 'available', reviewedCommit, baseBranch: 'main', head: 'f'.repeat(40) } }); }
    if (url.pathname === '/api/worktrees/owen/review-tour/jobs' && request.method() === 'POST') {
      jobRequests.push(request.postDataJSON());
      return route.fulfill({ status: 202, json: { status: 'pending', job: { id: 'job-1', expiresAt: '2099-01-01T00:00:00.000Z', retryAfterMs: 10 }, codeReview: { job: { id: 'review-1', expiresAt: '2099-01-01T00:00:00.000Z', retryAfterMs: 1_000 } } } });
    }
    if (url.pathname === '/api/review-tour/jobs/job-1') return route.fulfill({ json: { status: 'ready', tour } });
    if (url.pathname === '/api/code-review/jobs/review-1') return route.fulfill({ status: 202, json: { status: 'pending', job: { id: 'review-1', expiresAt: '2099-01-01T00:00:00.000Z', retryAfterMs: 1_000 } } });
    if (url.pathname === '/api/worktrees/owen/review-tour/fingerprint') {
      fingerprints.push(url.search);
      return route.fulfill({ json: { status: 'comparison', comparison: { scope: 'since-review', reviewedCommit, baseBranch: 'main', base: tour.base, includeTests: false, includeDocs: false, fingerprint: tour.fingerprint } } });
    }
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });

  await page.goto('/');
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Review', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Start guided review' });
  const addReview = sheet.getByLabel('Add AI code review');
  await expect(addReview).not.toBeChecked();
  // choosing the scope checks the AI review, which judges what I asked for; leaving it restores the box
  await sheet.getByRole('button', { name: 'Since my review (a1b2c3d)' }).click();
  await expect(addReview).toBeChecked();
  await sheet.getByRole('button', { name: 'All PR' }).click();
  await expect(addReview).not.toBeChecked();
  await sheet.getByRole('button', { name: 'Since my review (a1b2c3d)' }).click();
  await expect(sheet.getByRole('button', { name: 'Since my review (a1b2c3d)' })).toHaveAttribute('aria-pressed', 'true');
  await sheet.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect.poll(() => jobRequests).toEqual([expect.objectContaining({ scope: 'since-review', reviewedCommit, baseBranch: 'main', includeTests: false, includeDocs: false, codeReview: expect.objectContaining({ preset: 'correctness' }) })]);
  // the checked box is not remembered for the other scopes
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('rac.review-start-checks') ?? 'null'))).toEqual({ tests: false, docs: false, codeReview: false });

  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Open Review' }).click();
  const panel = page.getByRole('region', { name: 'Review fixes' });
  await expect(panel.locator('.review-tour-title small')).toHaveText('Since a1b2c3d (rebased)');
  await panel.getByRole('button', { name: 'Start tour' }).click();
  await expect(panel.locator('.review-tour-comparison > span').first()).toHaveText('Since my review · tests excluded · docs excluded · since a1b2c3d (rebased)');
  // the freshness poll recaptures the pinned pair; only the sheet asked whether the scope is available
  await expect.poll(() => fingerprints[0]).toContain(`reviewedCommit=${reviewedCommit}`);
  expect(fingerprints[0]).toContain('baseBranch=main');
  expect(availabilityReads).toBe(1);
});

test('shows my earlier threads on the first step and beside the lines they sit on, and resolves one on GitHub', async ({ page }) => {
  const reviewedCommit = `a1b2c3d${'0'.repeat(33)}`;
  const comment = (id: string, author: string, body: string) => ({ id, author, bot: false, ...(author === 'octocat' ? { mine: true } : {}), body, createdAt: '2026-10-01T00:00:00Z', url: `https://github.com/owner/repo/pull/7#discussion_${id}` });
  // new lines 4-7 of src/route.ts are the tour's hunk
  const patch = 'diff --git a/src/route.ts b/src/route.ts\nindex 1111111..2222222 100644\n--- a/src/route.ts\n+++ b/src/route.ts\n@@ -4,4 +4,4 @@\n const a = 1;\n-const x = 8;\n+const x = 9;\n const b = 2;\n const c = 3;\n';
  const earlierThreads = { pullRequest: 7, partial: true, threads: [
    { id: 'T1', path: 'src/route.ts', line: 5, resolved: false, outdated: false, diffHunk: '@@ -4 +4 @@', comments: [comment('C1', 'octocat', 'Why eight?'), comment('C2', 'mona', 'Changed it to nine.')] },
    { id: 'T2', path: 'src/old.ts', line: 3, resolved: false, outdated: true, diffHunk: '@@ -3 +3 @@', comments: [comment('C3', 'octocat', 'Drop this file.')] },
    { id: 'T3', path: 'src/route.ts', line: 40, startLine: 38, resolved: true, resolvedBy: { login: 'mona' }, outdated: false, diffHunk: '@@ -38 +38 @@', comments: [comment('C4', 'octocat', 'Rename these.')] },
    // on line 5 too, but of the removed side, or of code since changed: neither sits on the new line 5
    { id: 'T4', path: 'src/route.ts', line: 5, leftSide: true, resolved: false, outdated: false, diffHunk: '@@ -5 +5 @@', comments: [comment('C5', 'octocat', 'Removed-side note.')] },
    { id: 'T5', path: 'src/route.ts', line: 5, resolved: false, outdated: true, diffHunk: '@@ -5 +5 @@', comments: [comment('C6', 'octocat', 'Outdated note.')] },
    // current, but starting above the hunk, or just below it: neither lies inside it
    { id: 'T6', path: 'src/route.ts', line: 5, startLine: 3, resolved: false, outdated: false, diffHunk: '@@ -3 +3 @@', comments: [comment('C7', 'octocat', 'Straddles the hunk.')] },
    { id: 'T7', path: 'src/route.ts', line: 8, resolved: false, outdated: false, diffHunk: '@@ -8 +8 @@', comments: [comment('C8', 'octocat', 'Below the hunk.')] },
    // outdated, written on the reviewed commit's line 5, which the hunk removes: it sits on that removed line
    { id: 'T8', path: 'src/route.ts', line: 5, resolved: false, outdated: true, diffHunk: '@@ -3,2 +3,3 @@\n const z = 0;\n const a = 1;\n+const x = 8;', comments: [comment('C9', 'octocat', 'Name the eight. <!-- rac:0b6f2a1c-1d2e-4f5a-8b9c-0d1e2f3a4b5c -->')] },
    // outdated on a line 5 whose text was not the old side's: written on another commit, so it stays off
    { id: 'T9', path: 'src/route.ts', line: 5, resolved: false, outdated: true, diffHunk: '@@ -4,1 +4,2 @@\n const a = 1;\n+const y = 8;', comments: [comment('C10', 'octocat', 'Another commit.')] }
  ] };
  const tour = { title: 'Review fixes', overview: 'The author answered the review.', scope: 'since-review', reviewedCommit, baseBranch: 'main', base: 'a1b2c3d (rebased)', baseTree: 'b'.repeat(40), includeTests: false, includeDocs: false, fingerprint: 'since-review-1234567890', changes: [{ id: 'chg_route0001', file: 'src/route.ts', category: 'implementation', kind: 'hunk', oldStart: 4, oldLines: 4, newStart: 4, newLines: 4, patch }], steps: [{ id: 'route', title: 'Fix the route', explanation: 'The route now validates.', changeIds: ['chg_route0001'] }], earlierThreads };
  const resolves: string[] = [];
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, ...claudeReviewCapabilities, reviews: [{ worktreeId: 'owen', branch: 'feature/review-tour', savedAt: '2026-10-04T12:00:00.000Z', title: tour.title, scope: 'since-review', reviewedCommit, baseBranch: 'main', includeTests: false, includeDocs: false, fingerprint: tour.fingerprint }], agents: [{ ...startSheetAgent, pullRequest: { ...openPullRequest, number: 7, url: 'https://github.com/owner/repo/pull/7' } }], projects: [{ id: 'repo', label: 'Repo', github: 'owner/repo', available: true, worktrees: [{ id: 'owen', projectId: 'repo', label: 'Owen', path: '/worktrees/owen', main: false, detached: false, locked: false, available: true, pinned: true, order: 0, branch: 'feature/review-tour' }] }] } });
    if (await fulfillAgentSupport(route, url.pathname)) return;
    if (url.pathname === '/api/worktrees/owen/review-tour') return route.fulfill({ json: { status: 'ready', review: { worktreeId: 'owen', branch: 'feature/review-tour', savedAt: '2026-10-04T12:00:00.000Z', tour } } });
    if (url.pathname === '/api/worktrees/owen/review-tour/fingerprint') return route.fulfill({ json: { status: 'comparison', comparison: { scope: 'since-review', reviewedCommit, baseBranch: 'main', base: tour.base, includeTests: false, includeDocs: false, fingerprint: tour.fingerprint } } });
    // GitHub refuses the first resolve
    if (url.pathname.startsWith('/api/projects/repo/github/pulls/7/threads/') && request.method() === 'POST') { resolves.push(url.pathname); return resolves.length === 1 ? route.fulfill({ status: 502, json: { error: 'GitHub is unavailable.' } }) : route.fulfill({ status: 204 }); }
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Open Review' }).click();
  const panel = page.getByRole('region', { name: 'Review fixes' });
  await panel.getByRole('button', { name: 'Start tour' }).click();

  // every thread I opened, as the tour started, with my first comment and the latest reply
  const earlier = panel.getByRole('region', { name: 'Your earlier comments (9)' });
  await expect(earlier.getByText('Some older threads may be missing')).toBeVisible();
  const first = earlier.getByRole('group', { name: 'Your earlier comment on src/route.ts line 5' }).filter({ hasText: 'Why eight?' });
  await expect(earlier.getByRole('group', { name: 'Your earlier comment on src/route.ts old line 5' })).toContainText('Removed-side note.');
  await expect(first).toContainText('Why eight?');
  await expect(first).toContainText('@mona: Changed it to nine.');
  await expect(earlier.getByRole('group', { name: 'Your earlier comment on src/old.ts line 3' })).toContainText('outdated');
  const resolved = earlier.getByRole('group', { name: 'Your earlier comment on src/route.ts lines 38-40' });
  await expect(resolved).toContainText('resolved by @mona');
  await expect(resolved.getByRole('button', { name: 'Resolve' })).toHaveCount(0);

  // the current thread inside the step's hunk sits on its lines, and the outdated one written on the
  // removed line on that, without Post to PR's marker
  const diffs = panel.getByLabel('Relevant changes');
  await expect(diffs.locator('.review-tour-earlier')).toHaveCount(2);
  const inline = diffs.locator('.review-tour-earlier[data-thread="T1"]');
  await expect(inline).toContainText('Why eight?');
  await expect(diffs.locator('.review-tour-earlier[data-thread="T8"]')).toHaveText(/Name the eight\./);
  await expect(panel).not.toContainText('rac:');
  // a card on the lines leads there
  const outdated = earlier.locator('[data-thread="T8"]');
  await expect(earlier.locator('[data-thread="T9"]').getByRole('button', { name: 'Show in diff' })).toHaveCount(0);
  await outdated.getByRole('button', { name: 'Show in diff' }).click();
  await expect(diffs.locator('.review-tour-earlier[data-thread="T8"]')).toBeFocused();

  // Resolve asks first; declining sends nothing
  page.once('dialog', dialog => void dialog.dismiss());
  await first.getByRole('button', { name: 'Resolve' }).click();
  await expect(first.getByRole('button', { name: 'Resolve' })).toBeEnabled();
  expect(resolves).toEqual([]);
  // a refused resolve says why and leaves the thread open
  page.once('dialog', dialog => void dialog.accept());
  await first.getByRole('button', { name: 'Resolve' }).click();
  await expect(first.getByRole('alert')).toHaveText('GitHub is unavailable.');
  await expect(first).toContainText('open');
  page.once('dialog', dialog => void dialog.accept());
  await first.getByRole('button', { name: 'Resolve' }).click();
  await expect(first).toContainText('resolved by you');
  await expect(first.getByRole('button', { name: 'Resolve' })).toHaveCount(0);
  await expect(inline).toContainText('resolved by you');
  expect(resolves).toEqual(['/api/projects/repo/github/pulls/7/threads/T1/resolve', '/api/projects/repo/github/pulls/7/threads/T1/resolve']);

  // the tour's draft keeps it resolved across a reload
  await page.reload();
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Open Review' }).click();
  await expect(first).toContainText('resolved by you');
  // one with no verdict collapses once I am done with it
  const card = earlier.locator('[data-thread="T1"]');
  await card.getByRole('button', { name: 'Hide' }).click();
  await expect(card).not.toContainText('Why eight?');
  await card.getByRole('button', { name: 'Show' }).click();
  await expect(card).toContainText('Why eight?');
});

test('orders my earlier threads by the AI review\'s verdict, marks where one was fixed, and counts them in the summary', async ({ page }) => {
  const reviewedCommit = `a1b2c3d${'0'.repeat(33)}`;
  const comment = (id: string, author: string, body: string) => ({ id, author, bot: false, ...(author === 'octocat' ? { mine: true } : {}), body, createdAt: '2026-10-01T00:00:00Z', url: `https://github.com/owner/repo/pull/7#discussion_${id}` });
  const patch = 'diff --git a/src/route.ts b/src/route.ts\nindex 1111111..2222222 100644\n--- a/src/route.ts\n+++ b/src/route.ts\n@@ -4,4 +4,4 @@\n const a = 1;\n-const x = 8;\n+const x = 9;\n const b = 2;\n const c = 3;\n';
  const earlierThreads = { pullRequest: 7, threads: [
    { id: 'T1', path: 'src/route.ts', line: 5, resolved: false, outdated: false, diffHunk: '@@ -4 +4 @@', comments: [comment('C1', 'octocat', 'Why eight?'), comment('C2', 'mona', 'Changed it to nine.')] },
    { id: 'T2', path: 'src/old.ts', line: 3, resolved: false, outdated: true, diffHunk: '@@ -3 +3 @@', comments: [comment('C3', 'octocat', 'Drop this file.')] },
    { id: 'T3', path: 'src/api.ts', line: 9, resolved: false, outdated: false, diffHunk: '@@ -9 +9 @@', comments: [comment('C4', 'octocat', 'Return 404 here.'), comment('C5', 'mona', 'I think 410 is right.')] },
    { id: 'T4', path: 'src/route.ts', line: 7, resolved: false, outdated: false, diffHunk: '@@ -7 +7 @@', comments: [comment('C6', 'octocat', 'Name both constants.')] },
    { id: 'T5', path: 'src/docs.ts', line: 2, resolved: false, outdated: false, diffHunk: '@@ -2 +2 @@', comments: [comment('C7', 'octocat', 'Typo.')] }
  ] };
  const tour = { title: 'Review fixes', overview: 'The author answered the review.', scope: 'since-review', reviewedCommit, baseBranch: 'main', base: 'a1b2c3d (rebased)', baseTree: 'b'.repeat(40), includeTests: false, includeDocs: false, fingerprint: 'since-review-1234567890', changes: [{ id: 'chg_route0001', file: 'src/route.ts', category: 'implementation', kind: 'hunk', oldStart: 4, oldLines: 4, newStart: 4, newLines: 4, patch }], steps: [{ id: 'route', title: 'Fix the route', explanation: 'The route now validates.', changeIds: ['chg_route0001'] }], earlierThreads };
  const verdicts = [
    { threadId: 'T1', status: 'addressed', body: 'Now **nine**, as asked.', evidence: { changeId: 'chg_route0001', side: 'additions', startLine: 5, endLine: 5 } },
    { threadId: 'T2', status: 'not_addressed', body: 'The file is still there.' },
    { threadId: 'T3', status: 'needs_you', body: 'The author argues for 410.' },
    { threadId: 'T4', status: 'partly', body: 'Only `b` was renamed.', evidence: { changeId: 'chg_route0001', side: 'additions', startLine: 6, endLine: 7 } }
  ];
  const codeReview = { fingerprint: tour.fingerprint, preset: { id: 'correctness', label: 'Correctness', agent: 'claude' }, completedAt: '2026-10-04T12:00:00.000Z', findings: [], general: [], verdicts };
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, ...claudeReviewCapabilities, reviews: [{ worktreeId: 'owen', branch: 'feature/review-tour', savedAt: '2026-10-04T12:00:00.000Z', title: tour.title, scope: 'since-review', reviewedCommit, baseBranch: 'main', includeTests: false, includeDocs: false, fingerprint: tour.fingerprint }], agents: [{ ...startSheetAgent, pullRequest: { ...openPullRequest, number: 7, url: 'https://github.com/owner/repo/pull/7' } }], projects: [{ id: 'repo', label: 'Repo', github: 'owner/repo', available: true, worktrees: [{ id: 'owen', projectId: 'repo', label: 'Owen', path: '/worktrees/owen', main: false, detached: false, locked: false, available: true, pinned: true, order: 0, branch: 'feature/review-tour' }] }] } });
    if (await fulfillAgentSupport(route, url.pathname)) return;
    if (url.pathname === '/api/worktrees/owen/review-tour') return route.fulfill({ json: { status: 'ready', review: { worktreeId: 'owen', branch: 'feature/review-tour', savedAt: '2026-10-04T12:00:00.000Z', tour, codeReview } } });
    if (url.pathname === '/api/worktrees/owen/review-tour/fingerprint') return route.fulfill({ json: { status: 'comparison', comparison: { scope: 'since-review', reviewedCommit, baseBranch: 'main', base: tour.base, includeTests: false, includeDocs: false, fingerprint: tour.fingerprint } } });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Open Review' }).click();
  const panel = page.getByRole('region', { name: 'Review fixes' });
  await panel.getByRole('button', { name: 'Start tour' }).click();

  // not addressed, partly, needs you, no verdict, then addressed
  const earlier = panel.getByRole('region', { name: 'Your earlier comments (5)' });
  const rows = earlier.getByRole('group', { name: /^Your earlier comment on / });
  await expect(rows).toHaveCount(5);
  await expect(rows.locator('.review-tour-verdict-badge')).toHaveText(['Not addressed', 'Partly', 'Needs you', 'No verdict', 'Addressed']);
  await expect(rows.nth(0)).toContainText('The file is still there.');
  await expect(rows.nth(2)).toContainText('@mona: I think 410 is right.');
  await expect(rows.nth(1).locator('code')).toHaveText('b');
  // an addressed thread is collapsed until opened
  const addressed = earlier.getByRole('group', { name: 'Your earlier comment on src/route.ts line 5' });
  await expect(addressed).not.toContainText('Why eight?');
  await addressed.getByRole('button', { name: 'Show' }).click();
  await expect(addressed).toContainText('Why eight?');
  await expect(addressed.locator('strong', { hasText: 'nine' })).toBeVisible();

  // the evidence lines carry a marker that leads back to the thread
  const diffs = panel.getByLabel('Relevant changes');
  await expect(diffs.locator('.review-tour-fixed-here')).toHaveText(['AddressedFixed here: your comment on src/route.ts line 5', 'PartlyPartly fixed here: your comment on src/route.ts line 7']);
  await diffs.getByRole('button', { name: 'Partly fixed here: your comment on src/route.ts line 7' }).click();
  await expect(earlier.getByRole('group', { name: 'Your earlier comment on src/route.ts line 7' })).toBeFocused();

  // the summary counts each verdict and leads back to the threads
  await panel.getByRole('button', { name: 'Review summary' }).click();
  const counts = panel.getByRole('region', { name: 'Your earlier comments' });
  await expect(counts.getByRole('listitem')).toHaveText(['1 not addressed', '1 partly', '1 needs you', '1 no verdict', '1 addressed']);
  await counts.getByRole('button', { name: 'Review earlier comments' }).click();
  await expect(earlier).toBeVisible();

  // Dismiss hides a verdict, which then counts as none
  const notAddressed = earlier.getByRole('group', { name: 'Your earlier comment on src/old.ts line 3' });
  await notAddressed.getByRole('button', { name: 'Dismiss verdict' }).click();
  await expect(notAddressed).not.toContainText('The file is still there.');
  await expect(rows.locator('.review-tour-verdict-badge')).toHaveText(['Partly', 'Needs you', 'No verdict', 'No verdict', 'Addressed']);
  await panel.getByRole('button', { name: 'Review summary' }).click();
  await expect(counts.getByRole('listitem')).toHaveText(['1 partly', '1 needs you', '2 no verdict', '1 addressed']);

  // the tour's draft keeps the dismissal across a reload, and Restore brings the verdict back
  await panel.getByRole('button', { name: 'Back to tour' }).click();
  await page.reload();
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Open Review' }).click();
  await expect(rows.locator('.review-tour-verdict-badge')).toHaveText(['Partly', 'Needs you', 'No verdict', 'No verdict', 'Addressed']);
  await notAddressed.getByRole('button', { name: 'Restore verdict' }).click();
  await expect(notAddressed).toContainText('The file is still there.');
  await expect(rows.locator('.review-tour-verdict-badge')).toHaveText(['Not addressed', 'Partly', 'Needs you', 'No verdict', 'Addressed']);
  // a narrow panel lists the threads in its notes drawer, which a marker opens on the thread
  await page.setViewportSize({ width: 600, height: 800 });
  await diffs.getByRole('button', { name: 'Fixed here: your comment on src/route.ts line 5' }).click();
  await expect(page.getByRole('dialog', { name: 'Step notes' }).getByRole('group', { name: 'Your earlier comment on src/route.ts line 5' })).toBeFocused();
});

test('asks the reviewer about its verdict on one of my earlier threads', async ({ page }) => {
  const reviewedCommit = `a1b2c3d${'0'.repeat(33)}`;
  const patch = 'diff --git a/src/route.ts b/src/route.ts\nindex 1111111..2222222 100644\n--- a/src/route.ts\n+++ b/src/route.ts\n@@ -4,4 +4,4 @@\n const a = 1;\n-const x = 8;\n+const x = 9;\n const b = 2;\n const c = 3;\n';
  const comment = (id: string, author: string, body: string) => ({ id, author, bot: false, ...(author === 'octocat' ? { mine: true } : {}), body, createdAt: '2026-10-01T00:00:00Z', url: `https://github.com/owner/repo/pull/7#discussion_${id}` });
  const earlierThreads = { pullRequest: 7, threads: [{ id: 'T3', path: 'src/api.ts', line: 9, resolved: false, outdated: false, diffHunk: '@@ -9 +9 @@', comments: [comment('C4', 'octocat', 'Return 404 here.'), comment('C5', 'mona', 'I think 410 is right.')] }] };
  const tour = { title: 'Review fixes', overview: 'The author answered the review.', scope: 'since-review', reviewedCommit, baseBranch: 'main', base: 'a1b2c3d (rebased)', baseTree: 'b'.repeat(40), includeTests: false, includeDocs: false, fingerprint: 'since-review-1234567890', changes: [{ id: 'chg_route0001', file: 'src/route.ts', category: 'implementation', kind: 'hunk', oldStart: 4, oldLines: 4, newStart: 4, newLines: 4, patch }], steps: [{ id: 'route', title: 'Fix the route', explanation: 'The route now validates.', changeIds: ['chg_route0001'] }], earlierThreads };
  const review = (conversation?: string) => ({ fingerprint: tour.fingerprint, preset: { id: 'correctness', label: 'Correctness', agent: 'claude' }, completedAt: '2026-10-04T12:00:00.000Z', findings: [], general: [], verdicts: [{ threadId: 'T3', status: 'needs_you', body: 'The author argues for 410.' }], ...(conversation === undefined ? {} : { conversation }) });
  let codeReview = review();
  const asked: unknown[] = [];
  let answered = false;
  const askThread = { id: 'T3', target: 'reviewer', kind: 'claude', conversation: 's-1', anchor: { reviewThreadId: 'T3', file: 'src/api.ts', excerpt: '@@ -9 +9 @@' } };
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, ...claudeReviewCapabilities, reviews: [{ worktreeId: 'owen', branch: 'feature/review-tour', savedAt: '2026-10-04T12:00:00.000Z', title: tour.title, scope: 'since-review', reviewedCommit, baseBranch: 'main', includeTests: false, includeDocs: false, fingerprint: tour.fingerprint }], agents: [{ ...startSheetAgent, pullRequest: { ...openPullRequest, number: 7, url: 'https://github.com/owner/repo/pull/7' } }], projects: [{ id: 'repo', label: 'Repo', github: 'owner/repo', available: true, worktrees: [{ id: 'owen', projectId: 'repo', label: 'Owen', path: '/worktrees/owen', main: false, detached: false, locked: false, available: true, pinned: true, order: 0, branch: 'feature/review-tour' }] }] } });
    if (await fulfillAgentSupport(route, url.pathname)) return;
    if (url.pathname === '/api/worktrees/owen/review-tour') return route.fulfill({ json: { status: 'ready', review: { worktreeId: 'owen', branch: 'feature/review-tour', savedAt: '2026-10-04T12:00:00.000Z', tour, codeReview } } });
    if (url.pathname === '/api/worktrees/owen/review-tour/fingerprint') return route.fulfill({ json: { status: 'comparison', comparison: { scope: 'since-review', reviewedCommit, baseBranch: 'main', base: tour.base, includeTests: false, includeDocs: false, fingerprint: tour.fingerprint } } });
    if (url.pathname === '/api/worktrees/owen/review-tour/asks' && route.request().method() === 'POST') { asked.push(route.request().postDataJSON()); return route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob('ask-1'), threadId: 'T3' } }); }
    if (url.pathname === '/api/worktrees/owen/review-tour/asks') return route.fulfill({ json: { status: 'ready', threads: answered ? [{ ...askThread, turns: [{ id: 'ask-1', question: 'Is 410 right?', askedAt: '2026-10-04T12:00:00.000Z', answer: 'Yes, **410** fits a removed resource.' }] }] : [], pending: [] } });
    if (url.pathname === '/api/review-tour/asks/jobs/ask-1') { answered = true; return route.fulfill({ json: { status: 'ready' } }); }
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  const open = async () => {
    await page.goto('/');
    await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
    await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Open Review' }).click();
    const panel = page.getByRole('region', { name: 'Review fixes' });
    const thread = panel.getByRole('group', { name: 'Your earlier comment on src/api.ts line 9' });
    // a reload resumes the tour its draft started
    const start = panel.getByRole('button', { name: 'Start tour' });
    await expect(start.or(thread)).toBeVisible();
    if (await start.isVisible()) await start.click();
    return thread;
  };

  // a review that kept no conversation offers no question
  let row = await open();
  await expect(row).toContainText('The author argues for 410.');
  await expect(row.getByRole('button', { name: 'Ask reviewer' })).toHaveCount(0);

  codeReview = review('s-1');
  row = await open();
  await row.getByRole('button', { name: 'Ask reviewer' }).click();
  const questions = row.getByRole('region', { name: 'Questions for the reviewer' });
  await expect(questions.getByLabel('Question for the reviewer')).toHaveAttribute('placeholder', 'Ask the reviewer about this verdict');
  await questions.getByLabel('Question for the reviewer').fill('Is 410 right?');
  await questions.getByRole('button', { name: 'Ask' }).click();
  await expect.poll(() => asked).toEqual([{ target: 'reviewer', reviewThreadId: 'T3', question: 'Is 410 right?', fingerprint: tour.fingerprint }]);
  const answer = questions.locator('.review-ask-answer');
  await expect(answer).toContainText('Yes, 410 fits a removed resource.');
  await expect(answer.locator('strong')).toHaveText('410');
  // an answer copies into my reply on the thread, which starts from the verdict
  await questions.getByRole('button', { name: 'Copy to reply' }).click();
  await expect(row.getByLabel('Reply to your comment on src/api.ts line 9')).toHaveValue('The author argues for 410.\n\nYes, **410** fits a removed resource.');
});

test('replies to my earlier threads from the tour, pre-filled from the verdict, and posts the replies into my draft review', async ({ page }) => {
  const reviewedCommit = `a1b2c3d${'0'.repeat(33)}`;
  const comment = (id: string, author: string, body: string) => ({ id, author, bot: false, ...(author === 'octocat' ? { mine: true } : {}), body, createdAt: '2026-10-01T00:00:00Z', url: `https://github.com/owner/repo/pull/7#discussion_${id}` });
  const patch = 'diff --git a/src/route.ts b/src/route.ts\nindex 1111111..2222222 100644\n--- a/src/route.ts\n+++ b/src/route.ts\n@@ -4,4 +4,4 @@\n const a = 1;\n-const x = 8;\n+const x = 9;\n const b = 2;\n const c = 3;\n';
  const earlierThreads = { pullRequest: 7, threads: [
    { id: 'T1', path: 'src/route.ts', line: 5, resolved: false, outdated: false, diffHunk: '@@ -4 +4 @@', comments: [comment('C1', 'octocat', 'Why eight?')] },
    { id: 'T2', path: 'src/old.ts', line: 3, resolved: false, outdated: true, diffHunk: '@@ -3 +3 @@', comments: [comment('C3', 'octocat', 'Drop this file.')] },
    { id: 'T3', path: 'src/docs.ts', line: 2, resolved: false, outdated: false, diffHunk: '@@ -2 +2 @@', comments: [comment('C7', 'octocat', 'Typo.')] }
  ] };
  const tour = { title: 'Review fixes', overview: 'The author answered the review.', scope: 'since-review', reviewedCommit, baseBranch: 'main', base: 'a1b2c3d (rebased)', baseTree: 'b'.repeat(40), includeTests: false, includeDocs: false, fingerprint: 'since-review-1234567890', changes: [{ id: 'chg_route0001', file: 'src/route.ts', category: 'implementation', kind: 'hunk', oldStart: 4, oldLines: 4, newStart: 4, newLines: 4, patch }], steps: [{ id: 'route', title: 'Fix the route', explanation: 'The route now validates.', changeIds: ['chg_route0001'] }], earlierThreads };
  const verdicts = [{ threadId: 'T1', status: 'addressed', body: 'Now nine.' }, { threadId: 'T2', status: 'not_addressed', body: 'The file is still there.' }];
  const codeReview = { fingerprint: tour.fingerprint, preset: { id: 'correctness', label: 'Correctness', agent: 'claude' }, completedAt: '2026-10-04T12:00:00.000Z', findings: [], general: [], verdicts };
  const posts: PrReviewPost[] = [];
  const prompts: string[] = [];
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, ...claudeReviewCapabilities, reviews: [{ worktreeId: 'owen', branch: 'feature/review-tour', savedAt: '2026-10-04T12:00:00.000Z', title: tour.title, scope: 'since-review', reviewedCommit, baseBranch: 'main', includeTests: false, includeDocs: false, fingerprint: tour.fingerprint }], agents: [{ ...startSheetAgent, pullRequest: { ...openPullRequest, number: 7, url: 'https://github.com/owner/repo/pull/7' } }], projects: [] } });
    if (await fulfillAgentSupport(route, url.pathname)) return;
    if (url.pathname === '/api/worktrees/owen/review-tour') return route.fulfill({ json: { status: 'ready', review: { worktreeId: 'owen', branch: 'feature/review-tour', savedAt: '2026-10-04T12:00:00.000Z', tour, codeReview } } });
    if (url.pathname === '/api/worktrees/owen/review-tour/fingerprint') return route.fulfill({ json: { status: 'comparison', comparison: { scope: 'since-review', reviewedCommit, baseBranch: 'main', base: tour.base, includeTests: false, includeDocs: false, fingerprint: tour.fingerprint } } });
    if (url.pathname === '/api/worktrees/owen/review-tour/pr-review' && request.method() === 'POST') {
      const post = request.postDataJSON() as PrReviewPost;
      posts.push(post);
      // the first post's T3 thread was deleted on GitHub since the tour read it
      return route.fulfill({ json: { status: 'ok', review: { url: 'https://github.com/owner/repo/pull/7/files', pullRequest: { number: 7, url: 'https://github.com/owner/repo/pull/7' } }, sections: post.sections.map(({ key }) => ({ key, posted: true })), comments: [], replies: post.replies.map(({ threadId }) => posts.length === 1 && threadId === 'T3' ? { threadId, result: 'failed', reason: 'Could not resolve to a node with the global id of \'T3\'' } : { threadId, result: 'posted' }) } });
    }
    if (url.pathname === '/api/agents/agent-1/prompt' && request.method() === 'POST') { prompts.push((request.postDataJSON() as { prompt: string }).prompt); return route.fulfill({ status: 204 }); }
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Open Review' }).click();
  const panel = page.getByRole('region', { name: 'Review fixes' });
  await panel.getByRole('button', { name: 'Start tour' }).click();

  // Reply opens an editable reply pre-filled with the verdict, or empty without one
  const earlier = panel.getByRole('region', { name: 'Your earlier comments (3)' });
  const notAddressed = earlier.getByRole('group', { name: 'Your earlier comment on src/old.ts line 3' });
  await notAddressed.getByRole('button', { name: 'Reply' }).click();
  const notAddressedReply = notAddressed.getByLabel('Reply to your comment on src/old.ts line 3');
  await expect(notAddressedReply).toHaveValue('The file is still there.');
  await notAddressedReply.fill('The file is still there. Please drop it.');
  const noVerdict = earlier.getByRole('group', { name: 'Your earlier comment on src/docs.ts line 2' });
  await noVerdict.getByRole('button', { name: 'Reply' }).click();
  await expect(noVerdict.getByLabel('Reply to your comment on src/docs.ts line 2')).toHaveValue('');
  // GitHub would hide an HTML comment from readers, so a reply cannot carry one
  await noVerdict.getByLabel('Reply to your comment on src/docs.ts line 2').fill('Thanks. <!-- hidden -->');
  await expect(noVerdict.getByRole('alert')).toContainText('so a reply cannot contain it');
  await noVerdict.getByLabel('Reply to your comment on src/docs.ts line 2').fill('Thanks.');
  await expect(noVerdict.getByRole('alert')).toHaveCount(0);
  // a discarded reply is gone
  const addressed = earlier.getByRole('group', { name: 'Your earlier comment on src/route.ts line 5' });
  await addressed.getByRole('button', { name: 'Show' }).click();
  await addressed.getByRole('button', { name: 'Reply' }).click();
  await addressed.getByRole('button', { name: 'Discard reply' }).click();
  await expect(addressed.getByLabel('Reply to your comment on src/route.ts line 5')).toHaveCount(0);
  await panel.getByLabel('Feedback for this change').fill('Route reads well.');

  // the tour's draft keeps the replies across a reload
  await page.reload();
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Open Review' }).click();
  await expect(notAddressed.getByLabel('Reply to your comment on src/old.ts line 3')).toHaveValue('The file is still there. Please drop it.');
  await expect(noVerdict.getByLabel('Reply to your comment on src/docs.ts line 2')).toHaveValue('Thanks.');

  // the change request to the Agent carries the feedback, not the replies
  await panel.getByRole('button', { name: 'Review summary' }).click();
  await panel.getByRole('button', { name: 'Send change request' }).click();
  await expect.poll(() => prompts.length).toBe(1);
  expect(prompts[0]).toContain('Route reads well.');
  expect(prompts[0]).not.toContain('Please drop it.');
  expect(prompts[0]).not.toContain('Thanks.');

  // Post to PR sends the replies with the notes; a deleted thread fails only its own reply
  await panel.getByRole('button', { name: 'Post to PR #7' }).click();
  await expect.poll(() => posts.length).toBe(1);
  expect(posts[0]).toEqual({ scope: 'since-review', reviewedCommit, baseBranch: 'main', includeTests: false, includeDocs: false, fingerprint: tour.fingerprint, pullRequestNumber: 7, sections: [{ key: 'step:route', markdown: '## Fix the route\n\nRoute reads well.' }], comments: [], replies: [{ threadId: 'T2', body: 'The file is still there. Please drop it.' }, { threadId: 'T3', body: 'Thanks.' }] });
  const posted = panel.getByRole('region', { name: 'Draft review on GitHub' });
  await expect(posted).toContainText('1 reply');
  await expect(posted.getByRole('list', { name: 'Failed replies' })).toContainText('src/docs.ts line 2Could not resolve to a node with the global id of \'T3\'');
  await posted.getByRole('button', { name: 'Retry failed' }).click();
  await expect.poll(() => posts.length).toBe(2);
  expect(posts[1]).toMatchObject({ sections: [], comments: [], replies: [{ threadId: 'T3', body: 'Thanks.' }] });
  await expect(posted).toContainText('2 replies');
  await expect(panel.getByRole('button', { name: 'Posted to PR #7' })).toBeDisabled();

  // a posted reply shows as in the draft review
  await panel.getByRole('button', { name: 'Back to tour' }).click();
  await expect(notAddressed).toContainText('In your draft review on GitHub');
  await expect(notAddressed.getByLabel('Reply to your comment on src/old.ts line 3')).toHaveCount(0);
});

test('updates a Worktree behind its pull request to the head, then offers Since my review', async ({ page }) => {
  await installAgentWebSocket(page);
  const reviewedCommit = 'a1b2c3d'.padEnd(40, '0');
  let behind = true;
  const updates: string[] = [];
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, ...claudeReviewCapabilities, agents: [startSheetAgent], projects: [] } });
    if (await fulfillAgentSupport(route, url.pathname)) return;
    if (url.pathname === '/api/worktrees/owen/review-tour/since-review') return behind
      ? route.fulfill({ status: 409, json: { status: 'error', error: { code: 'head_behind_pull_request', retryable: true } } })
      : route.fulfill({ json: { status: 'available', reviewedCommit, baseBranch: 'main', head: 'f'.repeat(40) } });
    if (url.pathname === '/api/worktrees/owen/update-pr-head' && request.method() === 'POST') {
      updates.push(request.headers()['x-csrf-token'] ?? '');
      // the first try finds an untracked file; the second updates
      if (updates.length === 1) return route.fulfill({ status: 409, json: { error: 'The worktree has uncommitted changes. Commit or stash them, then try again.' } });
      behind = false;
      return route.fulfill({ status: 202, body: '' });
    }
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Review', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Start guided review' });
  await expect(sheet.getByRole('button', { name: 'Since my review' })).toBeDisabled();
  await expect(sheet.getByText('Since my review needs this Worktree at its pull request’s head commit, which has moved on since the Worktree last matched it.')).toBeVisible();
  const update = sheet.getByRole('button', { name: 'Update to PR head' });
  await update.click();
  await expect(sheet.getByText('The worktree has uncommitted changes. Commit or stash them, then try again.')).toBeVisible();
  await update.click();
  // a successful update reads the scope again, which is now offered
  await expect(sheet.getByRole('button', { name: 'Since my review (a1b2c3d)' })).toBeEnabled();
  await expect(update).toHaveCount(0);
  expect(updates).toEqual(['csrf-token', 'csrf-token']);
});

test('says why Since my review is unavailable while the Worktree has commits its pull request does not, and offers no update', async ({ page }) => {
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, ...claudeReviewCapabilities, agents: [startSheetAgent], projects: [] } });
    if (await fulfillAgentSupport(route, url.pathname)) return;
    if (url.pathname === '/api/worktrees/owen/review-tour/since-review') return route.fulfill({ status: 409, json: { status: 'error', error: { code: 'head_diverged_from_pull_request', retryable: true } } });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Review', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Start guided review' });
  await expect(sheet.getByRole('button', { name: 'Since my review' })).toBeDisabled();
  await expect(sheet.getByText('Since my review needs this Worktree at its pull request’s head commit, and it cannot be moved there for you: HEAD has commits the pull request does not, or the pull request’s head is not this branch on origin.')).toBeVisible();
  await expect(sheet.getByRole('button', { name: 'Update to PR head' })).toHaveCount(0);
});

test('hides the AI code review without Review presets and shows the start sheet as a phone bottom sheet', async ({ page }) => {
  await installAgentWebSocket(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, reviewTour: { available: true }, codeReview: { defaultPreset: 'correctness', presets: [] }, agents: [{ ...startSheetAgent, gitPrStatus: undefined }], projects: [] } });
    if (await fulfillAgentSupport(route, url.pathname)) return;
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Review', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Start guided review' });
  await expect(sheet.getByRole('button', { name: 'All PR' })).toBeDisabled();
  await expect(sheet.getByRole('button', { name: 'All PR' })).toHaveAttribute('title', 'Merge target unavailable');
  await expect(sheet.getByRole('button', { name: 'Working' })).toHaveAttribute('aria-pressed', 'true');
  await expect(sheet.getByLabel('Add AI code review')).toHaveCount(0);
  await sheet.locator(':scope > div').evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
  const bounds = await sheet.locator(':scope > div').boundingBox();
  expect(Math.abs(bounds!.y + bounds!.height - 844)).toBeLessThanOrEqual(1);
  expect(bounds!.width).toBeGreaterThan(385);
  await sheet.getByRole('button', { name: 'Cancel' }).click();
  await expect(sheet).toHaveCount(0);
});

test('saves a picked All PR base only when the tour starts', async ({ page }) => {
  const calls: string[] = [];
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, reviewTour: { available: true }, agents: [startSheetAgent], projects: [] } });
    if (await fulfillAgentSupport(route, url.pathname)) return;
    if (url.pathname === '/api/worktrees/owen/merge-base' && request.method() === 'GET') return route.fulfill({ json: { branch: 'feature/review-tour', branches: ['main', 'stack/parent'] } });
    if (url.pathname === '/api/worktrees/owen/merge-base' && request.method() === 'PUT') { calls.push(`PUT ${request.postData()}`); return route.fulfill({ status: 204 }); }
    if (url.pathname === '/api/worktrees/owen/review-tour/jobs' && request.method() === 'POST') { calls.push('start'); return route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob('job-1') } }); }
    if (/^\/api\/review-tour\/jobs\/[\w-]+$/u.test(url.pathname)) return route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob('job-1') } });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  await page.goto('/');
  // Cancel closes the Git flyout too, so each open starts from the status button
  const openSheet = async () => {
    await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
    await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Review', exact: true }).click();
    const sheet = page.getByRole('dialog', { name: 'Start guided review' });
    await sheet.getByRole('button', { name: 'All PR' }).click();
    return sheet;
  };
  let sheet = await openSheet();
  const compare = sheet.getByLabel('Compare with');
  await expect(compare).toHaveValue('');
  await expect(compare.locator('option').first()).toHaveText('Default (origin/main)');
  await compare.selectOption('stack/parent');
  await expect(compare).toHaveAccessibleDescription(/Starting saves origin\/stack\/parent as the All PR base of feature\/review-tour everywhere in the console/u);
  // Working needs no base, so the picker goes away
  await sheet.getByRole('button', { name: 'Working' }).click();
  await expect(sheet.getByLabel('Compare with')).toHaveCount(0);
  await sheet.getByRole('button', { name: 'Cancel' }).click();
  await expect(sheet).toHaveCount(0);
  expect(calls).toEqual([]);

  sheet = await openSheet();
  await sheet.getByLabel('Compare with').selectOption('stack/parent');
  await sheet.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect.poll(() => calls).toEqual(['PUT {"branch":"stack/parent"}', 'start']);
});

test('offers to save a base over a pull request\'s base', async ({ page }) => {
  const calls: string[] = [];
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, reviewTour: { available: true }, agents: [{ ...startSheetAgent, gitPrStatus: { ...startSheetAgent.gitPrStatus, base: 'origin/stack/parent' }, pullRequest: { number: 7, title: 'Child', status: 'open', url: 'https://github.com/example/repo/pull/7', baseBranch: 'stack/parent' } }], projects: [] } });
    if (await fulfillAgentSupport(route, url.pathname)) return;
    if (url.pathname === '/api/worktrees/owen/merge-base' && request.method() === 'GET') return route.fulfill({ json: { branch: 'feature/review-tour', branches: ['main', 'stack/parent'] } });
    if (url.pathname === '/api/worktrees/owen/merge-base' && request.method() === 'PUT') { calls.push(`PUT ${request.postData()}`); return route.fulfill({ status: 204 }); }
    if (url.pathname === '/api/worktrees/owen/review-tour/jobs' && request.method() === 'POST') { calls.push('start'); return route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob('job-1') } }); }
    if (/^\/api\/review-tour\/jobs\/[\w-]+$/u.test(url.pathname)) return route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob('job-1') } });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Review', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Start guided review' });
  await sheet.getByRole('button', { name: 'All PR' }).click();
  const compare = sheet.getByLabel('Compare with');
  await expect(compare).toBeEnabled();
  await expect(compare.locator('option').first()).toHaveText('Default (origin/stack/parent)');
  await compare.selectOption('main');
  await sheet.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect.poll(() => calls).toEqual(['PUT {"branch":"main"}', 'start']);
});

// a one-step stored tour and Code review fixture for the AI review chip
const chipTour = { title: 'Route tour', overview: 'Follow the route change.', scope: 'pr', base: 'origin/main', includeTests: false, includeDocs: false, fingerprint: 'chip-fingerprint-123456', changes: [{ id: 'chg_route0001', file: 'src/route.ts', category: 'implementation', kind: 'hunk', patch: 'diff --git a/src/route.ts b/src/route.ts\nindex 1111111..2222222 100644\n--- a/src/route.ts\n+++ b/src/route.ts\n@@ -1 +1 @@\n-old\n+new\n' }], steps: [{ id: 'route', title: 'Accept the request', explanation: 'The route delegates to the service.', changeIds: ['chg_route0001'] }] };
const chipReview = { fingerprint: chipTour.fingerprint, preset: { id: 'correctness', label: 'Correctness', agent: 'claude' }, effort: 'high', findings: [{ id: 'f1', changeId: 'chg_route0001', side: 'additions', startLine: 1, endLine: 1, severity: 'high', title: 'Unchecked input', body: 'The route trusts the body.' }, { id: 'f2', changeId: 'chg_route0001', side: 'deletions', startLine: 1, endLine: 1, severity: 'low', title: 'Lost comment', body: 'The old line explained why.' }], general: [{ id: 'g1', severity: 'medium', title: 'No tests', body: 'Nothing covers the route.', file: null }], completedAt: '2026-10-04T12:00:00.000Z' };
const pendingJob = (id: string) => ({ id, expiresAt: '2099-01-01T00:00:00.000Z', retryAfterMs: 250 });

test('follows the AI review started with the tour, and cancels it with the tour', async ({ page }) => {
  const tourStarts: unknown[] = [];
  const deleted: string[] = [];
  let tourReady = false;
  let reviewReady = false;
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, ...claudeReviewCapabilities, agents: [startSheetAgent], projects: [] } });
    if (await fulfillAgentSupport(route, url.pathname)) return;
    if (request.method() === 'DELETE') { deleted.push(url.pathname); return route.fulfill({ status: 204 }); }
    if (url.pathname === '/api/worktrees/owen/review-tour/jobs') {
      tourStarts.push(request.postDataJSON());
      return route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob(`job-${tourStarts.length}`), codeReview: { job: pendingJob(`review-${tourStarts.length}`) } } });
    }
    if (url.pathname.startsWith('/api/review-tour/jobs/')) return tourReady ? route.fulfill({ json: { status: 'ready', tour: chipTour } }) : route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob('job') } });
    if (url.pathname.startsWith('/api/code-review/jobs/')) return reviewReady ? route.fulfill({ json: { status: 'ready', review: chipReview } }) : route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob('review') } });
    if (url.pathname === '/api/worktrees/owen/review-tour/fingerprint') return route.fulfill({ json: { status: 'comparison', comparison: { scope: 'pr', base: 'origin/main', includeTests: false, includeDocs: false, fingerprint: chipTour.fingerprint } } });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });

  await page.goto('/');
  const branchButton = page.getByRole('button', { name: /Git status: feature\/review-tour/ });
  const statusPanel = page.getByRole('region', { name: 'Changed files' });
  await branchButton.click();
  await statusPanel.getByRole('button', { name: 'Review', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Start guided review' });
  await sheet.getByLabel('Add AI code review').check();
  await sheet.getByRole('button', { name: 'Start', exact: true }).click();
  await branchButton.click();
  await statusPanel.getByRole('button', { name: 'Generating…' }).click();
  const loading = page.getByRole('region', { name: 'Generating change tour' });
  await expect(loading.getByText(/^AI review running · \d+s$/u)).toBeVisible();
  // cancelling the tour cancels the review that started with it
  await loading.getByRole('button', { name: 'Cancel' }).click();
  await expect.poll(() => deleted).toEqual(expect.arrayContaining(['/api/review-tour/jobs/job-1', '/api/code-review/jobs/review-1']));
  await expect(loading.getByText(/AI review running/u)).toHaveCount(0);

  // Try again starts the same launch, review included
  tourReady = true;
  await loading.getByRole('button', { name: 'Try again' }).click();
  await expect.poll(() => tourStarts).toEqual([
    { scope: 'pr', includeTests: false, includeDocs: false, codeReview: { preset: 'correctness', effort: 'high' } },
    { scope: 'pr', includeTests: false, includeDocs: false, codeReview: { preset: 'correctness', effort: 'high' } }
  ]);
  const dialog = page.getByRole('region', { name: 'Route tour' });
  await expect(dialog.getByText(/^AI review running · \d+s$/u)).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Add AI review' })).toHaveCount(0);
  // a headless run (or an older server) names no pane to open
  await expect(dialog.getByRole('button', { name: 'Open pane' })).toHaveCount(0);
  reviewReady = true;
  await expect(dialog.getByText('AI review · 2 findings · 1 general')).toBeVisible();
  expect(deleted).not.toContain('/api/code-review/jobs/review-2');
});

test('adds an AI review to a restored tour and retries a failed one', async ({ page }) => {
  const reviewStarts: unknown[] = [];
  let pollFailure = true;
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, ...claudeReviewCapabilities, reviews: [{ worktreeId: 'owen', branch: 'feature/review-tour', savedAt: '2026-10-04T12:00:00.000Z', title: chipTour.title, scope: 'pr', includeTests: false, includeDocs: false, fingerprint: chipTour.fingerprint }], agents: [startSheetAgent], projects: [] } });
    if (await fulfillAgentSupport(route, url.pathname)) return;
    if (url.pathname === '/api/worktrees/owen/review-tour') return route.fulfill({ json: { status: 'ready', review: { worktreeId: 'owen', branch: 'feature/review-tour', savedAt: '2026-10-04T12:00:00.000Z', tour: chipTour } } });
    if (url.pathname === '/api/worktrees/owen/review-tour/fingerprint') return route.fulfill({ json: { status: 'comparison', comparison: { scope: 'pr', base: 'origin/main', includeTests: false, includeDocs: false, fingerprint: chipTour.fingerprint } } });
    if (url.pathname === '/api/worktrees/owen/code-review/jobs' && request.method() === 'POST') {
      reviewStarts.push(request.postDataJSON());
      if (reviewStarts.length === 1) return route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob('review-1') } });
      return route.fulfill({ status: 409, json: { status: 'error', error: { code: 'stale_during_generation', retryable: true } } });
    }
    if (url.pathname === '/api/code-review/jobs/review-1') return pollFailure ? route.fulfill({ status: 504, json: { status: 'error', jobId: 'review-1', error: { code: 'timed_out', retryable: true } } }) : route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob('review-1') } });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });

  await page.goto('/');
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Open Review' }).click();
  const dialog = page.getByRole('region', { name: 'Route tour' });
  const add = dialog.getByRole('button', { name: 'Add AI review' });
  await expect(add).toBeVisible();
  // Escape closes the review-only sheet without minimizing the review
  await add.click();
  const sheet = page.getByRole('dialog', { name: 'Add AI review' });
  await expect(sheet.getByLabel('Preset')).toBeFocused();
  await expect(sheet.getByLabel('Add AI code review')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await add.click();
  await sheet.getByLabel('Extra focus').fill('the error copy');
  await sheet.getByRole('button', { name: 'Start review' }).click();
  await expect(sheet).toHaveCount(0);
  expect(reviewStarts).toEqual([{ scope: 'pr', includeTests: false, includeDocs: false, fingerprint: chipTour.fingerprint, preset: 'correctness', effort: 'high', focus: 'the error copy' }]);
  await expect(dialog.getByText('AI review failed')).toBeVisible();
  await expect(dialog.getByText('The AI review timed out.')).toBeVisible();
  // Retry runs the same options against the tour's fingerprint; a moved Comparison marks the tour stale
  await dialog.getByRole('button', { name: 'Retry' }).click();
  await expect.poll(() => reviewStarts).toHaveLength(2);
  expect(reviewStarts[1]).toEqual(reviewStarts[0]);
  await expect(dialog.getByText('Changes updated')).toBeVisible();
  await expect(dialog.getByText('The changes moved since this tour was built. Regenerate the tour to add an AI review.')).toBeVisible();
  pollFailure = false;
});

test('resumes a stored AI review and a running one with the restored tour', async ({ page }) => {
  let stored: Record<string, unknown> = { codeReview: chipReview };
  let reviewReady = false;
  const deleted: string[] = [];
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, ...claudeReviewCapabilities, reviews: [{ worktreeId: 'owen', branch: 'feature/review-tour', savedAt: '2026-10-04T12:00:00.000Z', title: chipTour.title, scope: 'pr', includeTests: false, includeDocs: false, fingerprint: chipTour.fingerprint }], agents: [startSheetAgent], projects: [] } });
    if (await fulfillAgentSupport(route, url.pathname)) return;
    if (request.method() === 'DELETE') { deleted.push(url.pathname); return route.fulfill({ status: 204 }); }
    if (url.pathname === '/api/worktrees/owen/review-tour') return route.fulfill({ json: { status: 'ready', review: { worktreeId: 'owen', branch: 'feature/review-tour', savedAt: '2026-10-04T12:00:00.000Z', tour: chipTour, ...stored } } });
    if (url.pathname === '/api/worktrees/owen/review-tour/fingerprint') return route.fulfill({ json: { status: 'comparison', comparison: { scope: 'pr', base: 'origin/main', includeTests: false, includeDocs: false, fingerprint: 'moved-fingerprint-123456' } } });
    if (url.pathname === '/api/code-review/jobs/review-9') return reviewReady ? route.fulfill({ json: { status: 'ready', review: { ...chipReview, general: [] } } }) : route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob('review-9') } });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });

  await page.goto('/');
  const branchButton = page.getByRole('button', { name: /Git status: feature\/review-tour/ });
  await branchButton.click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Open Review' }).click();
  const dialog = page.getByRole('region', { name: 'Route tour' });
  await expect(dialog.getByText('AI review · 2 findings · 1 general')).toBeVisible();
  await page.reload();

  stored = { codeReviewJob: pendingJob('review-9') };
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Open Review' }).click();
  await expect(dialog.getByText(/^AI review running · \d+s$/u)).toBeVisible();
  // the stale tour offers no new review, and dismissing it cancels the running one
  await expect(dialog.getByText('Changes updated')).toBeVisible();
  await dialog.getByRole('button', { name: 'Dismiss' }).click();
  await expect.poll(() => deleted).toEqual(expect.arrayContaining(['/api/code-review/jobs/review-9', '/api/worktrees/owen/review-tour']));
  reviewReady = true;
});

test('names the tour agent when guided review is unavailable', async ({ page }) => {
  let reviewTour: Record<string, unknown> = { available: false, reason: 'authentication_required', agent: 'claude', efforts: [] };
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, reviewTour, agents: [startSheetAgent], projects: [] } });
    if (await fulfillAgentSupport(route, url.pathname)) return;
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  for (const [capability, reason] of [
    [{ available: false, reason: 'authentication_required', agent: 'claude', efforts: [] }, 'Authenticate Claude to use guided review'],
    [{ available: false, reason: 'interactive_unavailable', agent: 'claude', efforts: [] }, 'Interactive review runs are not available yet'],
    [{ available: false, reason: 'unsupported_cli', agent: 'codex', efforts: [] }, 'Guided review unavailable: The server\'s Codex CLI is too old']
  ] as const) {
    reviewTour = capability;
    await page.goto('/');
    await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
    const review = page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Review', exact: true });
    await expect(review).toBeDisabled();
    await expect(review).toHaveAttribute('title', reason);
  }
});

// a restored two-step tour (the comment tour's patches) with a stored AI review holding anchored and
// general Findings, for the triage tests; `pendingRun` makes the stored review a running job instead
const triageRoutePatch = 'diff --git a/src/route.ts b/src/route.ts\nindex 1111111..2222222 100644\n--- a/src/route.ts\n+++ b/src/route.ts\n@@ -10,4 +10,5 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;\n const d = 5;\n export {};\n';
const triageTour = { title: 'Triage tour', overview: 'Review the route constants.', scope: 'working', base: 'HEAD', includeTests: false, includeDocs: false, fingerprint: 'triage-fingerprint-123456', changes: [{ id: 'chg_route0001', file: 'src/route.ts', category: 'implementation', kind: 'hunk', patch: triageRoutePatch }, { id: 'chg_service01', file: 'src/service.ts', category: 'implementation', kind: 'hunk', patch: 'diff --git a/src/service.ts b/src/service.ts\nindex 3333333..4444444 100644\n--- a/src/service.ts\n+++ b/src/service.ts\n@@ -4 +4 @@\n-old service\n+new service\n' }], steps: [{ id: 'route', title: 'Accept the request', explanation: 'The route renames its constants.', changeIds: ['chg_route0001'] }, { id: 'service', title: 'Apply the operation', explanation: 'The service performs the transition.', changeIds: ['chg_service01'] }] };
const triageReview = { fingerprint: triageTour.fingerprint, preset: { id: 'correctness', label: 'Correctness', agent: 'claude' }, effort: 'high', completedAt: '2026-10-04T12:00:00.000Z', findings: [
  { id: 'f-const', changeId: 'chg_route0001', side: 'additions', startLine: 12, endLine: 12, severity: 'high', title: 'Unchecked constant', body: 'c is never validated.\nAdd a guard.' },
  { id: 'f-old', changeId: 'chg_route0001', side: 'deletions', startLine: 11, endLine: 11, severity: 'low', title: 'Lost value', body: 'b used to be 2.' },
  { id: 'f-service', changeId: 'chg_service01', side: 'additions', startLine: 4, endLine: 4, severity: 'medium', title: 'Service naming', body: 'Name the operation.' }
], general: [{ id: 'g-tests', severity: 'medium', title: 'No tests', body: 'Nothing covers the route.', file: 'src/route.ts' }] };
async function openTriageTour(page: Page, { tour = triageTour as Record<string, unknown>, stored = { codeReview: triageReview } as Record<string, unknown>, codeReviewPoll, extra }: { tour?: Record<string, unknown>; stored?: Record<string, unknown>; codeReviewPoll?: (route: Route) => Promise<void>; extra?: (route: Route, url: URL) => Promise<boolean> } = {}): Promise<{ dialog: ReturnType<Page['getByRole']>; prompts: string[] }> {
  const prompts: string[] = [];
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, ...claudeReviewCapabilities, reviews: [{ worktreeId: 'owen', branch: 'feature/review-tour', savedAt: '2026-10-04T12:00:00.000Z', title: triageTour.title, scope: 'working', includeTests: false, includeDocs: false, fingerprint: triageTour.fingerprint }], agents: [startSheetAgent, { ...startSheetAgent, id: 'agent-review', sessionId: 'socket:$2', title: 'Review · Correctness' }], projects: [] } });
    if (await fulfillAgentSupport(route, url.pathname)) return;
    if (url.pathname === '/api/worktrees/owen/review-tour') return route.fulfill({ json: { status: 'ready', review: { worktreeId: 'owen', branch: 'feature/review-tour', savedAt: '2026-10-04T12:00:00.000Z', tour, ...stored } } });
    if (url.pathname === '/api/worktrees/owen/review-tour/fingerprint') return route.fulfill({ json: { status: 'comparison', comparison: { scope: 'working', base: 'HEAD', includeTests: false, includeDocs: false, fingerprint: triageTour.fingerprint } } });
    if (url.pathname.startsWith('/api/code-review/jobs/') && codeReviewPoll !== undefined) return codeReviewPoll(route);
    if (extra !== undefined && await extra(route, url)) return;
    if (url.pathname === '/api/agents/agent-1/prompt' && request.method() === 'POST') { prompts.push((request.postDataJSON() as { prompt: string }).prompt); return route.fulfill({ status: 204 }); }
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Open Review' }).click();
  const dialog = page.getByRole('region', { name: 'Triage tour' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Start tour' }).click();
  return { dialog, prompts };
}

test('shows AI review Findings as suggested comments to keep or dismiss', async ({ page }) => {
  const { dialog, prompts } = await openTriageTour(page);
  const diffPane = dialog.getByLabel('Relevant changes');
  await expect(diffPane.getByText('const c = 4;')).toBeVisible();
  // each of the step's Findings shows on its lines with its severity, title, body and source
  const suggestion = diffPane.getByRole('group', { name: 'Suggested comment: Unchecked constant' });
  await expect(suggestion).toContainText('high');
  // a review that kept no conversation offers nothing to ask
  await expect(diffPane.getByRole('button', { name: 'Ask reviewer' })).toHaveCount(0);
  await expect(suggestion).toContainText('c is never validated.\nAdd a guard.');
  await expect(suggestion).toContainText('Line 12 · Correctness · Claude · high');
  await expect(diffPane.getByRole('group', { name: 'Suggested comment: Lost value' })).toContainText('low');
  await expect(diffPane.getByRole('group', { name: /Service naming/u })).toHaveCount(0);
  // the suggestion sits under its line, inside the route diff
  const lineBox = await diffPane.getByText('const c = 4;').boundingBox();
  const suggestionBox = await suggestion.boundingBox();
  expect(suggestionBox!.y).toBeGreaterThan(lineBox!.y);
  expect(suggestionBox!.y - lineBox!.y).toBeLessThan(60);

  // Dismiss collapses it to a row that restores it
  await diffPane.getByRole('group', { name: 'Suggested comment: Lost value' }).getByRole('button', { name: 'Dismiss' }).click();
  const dismissed = diffPane.getByRole('group', { name: 'Dismissed suggestion: Lost value' });
  await expect(dismissed).toHaveText(/Dismissed · Lost value/u);
  await dismissed.getByRole('button', { name: 'Restore' }).click();
  await expect(diffPane.getByRole('group', { name: 'Suggested comment: Lost value' })).toBeVisible();
  await diffPane.getByRole('group', { name: 'Suggested comment: Lost value' }).getByRole('button', { name: 'Dismiss' }).click();

  // Keep turns it into the operator's own open comment, pre-filled; deleting it brings the suggestion back
  await suggestion.getByRole('button', { name: 'Keep' }).click();
  const editor = dialog.getByLabel('Comment on line 12');
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue('Unchecked constant\n\nc is never validated.\nAdd a guard.');
  await expect(suggestion).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Delete' }).click();
  await expect(suggestion).toBeVisible();
  // closing it emptied does too
  await suggestion.getByRole('button', { name: 'Keep' }).click();
  await editor.fill('');
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(suggestion).toBeVisible();
  await suggestion.getByRole('button', { name: 'Keep' }).click();
  await editor.fill('Validate c before use.');
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(diffPane.locator('.review-tour-inline-comment')).toContainText('Validate c before use.');

  // triage survives minimize and restore
  await dialog.getByRole('button', { name: 'Minimize guided review' }).click();
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Open Review' }).click();
  await expect(diffPane.getByRole('group', { name: 'Dismissed suggestion: Lost value' })).toBeVisible();
  await expect(diffPane.locator('.review-tour-inline-comment')).toContainText('Validate c before use.');
  await expect(suggestion).toHaveCount(0);

  // the kept comment is sent as the operator's own; the dismissed and untriaged Findings are not
  await dialog.getByRole('button', { name: 'Next' }).click();
  await expect(diffPane.getByRole('group', { name: 'Suggested comment: Service naming' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Review summary' }).click();
  const draft = dialog.getByLabel('Consolidated change request');
  const value = await draft.inputValue();
  expect(value).toContain('### src/route.ts:12 (new)\n```diff\n+const c = 4;\n```\nValidate c before use.');
  expect(value).not.toMatch(/Lost value|Service naming|Correctness|Claude/u);
  await dialog.getByRole('button', { name: 'Send change request' }).click();
  await expect.poll(() => prompts).toEqual([value]);
});

test('asks the reviewer about a Finding, follows the answer to its pane, and copies it into the comment', async ({ page }) => {
  const asked: unknown[] = [];
  let answered = false;
  let polls = 0;
  const thread = { id: 'f-const', target: 'reviewer', kind: 'claude', conversation: 's-1', anchor: { findingId: 'f-const', title: 'Unchecked constant', changeId: 'chg_route0001', file: 'src/route.ts', side: 'additions', startLine: 12, endLine: 12, excerpt: '+const c = 4;' } };
  const { dialog } = await openTriageTour(page, { stored: { codeReview: { ...triageReview, conversation: 's-1' } }, extra: async (route, url) => {
    if (url.pathname === '/api/worktrees/owen/review-tour/asks' && route.request().method() === 'POST') { asked.push(route.request().postDataJSON()); await route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob('ask-1'), threadId: 'f-const' } }); return true; }
    if (url.pathname === '/api/worktrees/owen/review-tour/asks') { await route.fulfill({ json: { status: 'ready', threads: answered ? [{ ...thread, turns: [{ id: 'ask-1', question: 'Why does it matter?', askedAt: '2026-10-04T12:00:00.000Z', answer: 'Because **c** reaches the query unchecked.' }] }] : [], pending: [] } }); return true; }
    if (url.pathname === '/api/review-tour/asks/jobs/ask-1') {
      polls += 1;
      if (polls < 3) { await route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob('ask-1'), run: { agentId: 'agent-review', needsInput: false } } }); return true; }
      answered = true;
      await route.fulfill({ json: { status: 'ready' } });
      return true;
    }
    return false;
  } });
  const diffPane = dialog.getByLabel('Relevant changes');
  const suggestion = diffPane.getByRole('group', { name: 'Suggested comment: Unchecked constant' });
  await expect(suggestion).toBeVisible();
  await diffPane.getByRole('button', { name: 'Ask reviewer' }).first().click();
  const questions = diffPane.getByRole('region', { name: 'Questions for the reviewer' });
  await questions.getByLabel('Question for the reviewer').fill('Why does it matter?');
  await questions.getByRole('button', { name: 'Ask' }).click();
  await expect.poll(() => asked).toEqual([{ target: 'reviewer', findingId: 'f-const', question: 'Why does it matter?', fingerprint: triageTour.fingerprint }]);
  // while it answers, the thread links to the reviewer's pane
  await expect(questions.getByRole('status')).toContainText('The reviewer is answering');
  await expect(questions.getByRole('button', { name: 'Open pane' })).toBeVisible();
  // the stored answer renders as Markdown
  const answer = questions.locator('.review-ask-answer');
  await expect(answer).toContainText('Because c reaches the query unchecked.');
  await expect(answer.locator('strong')).toHaveText('c');
  // copying it keeps the Finding as a comment holding the answer, and the thread follows the comment
  await questions.getByRole('button', { name: 'Copy to comment' }).click();
  await expect(dialog.getByLabel('Comment on line 12')).toHaveValue('Unchecked constant\n\nc is never validated.\nAdd a guard.\n\nBecause **c** reaches the query unchecked.');
  await expect(suggestion).toHaveCount(0);
  await expect(diffPane.getByRole('region', { name: 'Questions for the reviewer' }).locator('.review-ask-question')).toHaveText('Why does it matter?');
});

test('asks the guide about diff lines from the gutter, with follow-ups, and copies an answer into a comment', async ({ page }) => {
  const asked: unknown[] = [];
  let turns: Array<{ id: string; question: string; askedAt: string; answer: string }> = [];
  let polls = 0;
  const anchor = { changeId: 'chg_route0001', file: 'src/route.ts', side: 'additions', startLine: 12, endLine: 12, excerpt: '+const c = 4;' };
  const { dialog } = await openTriageTour(page, { tour: { ...triageTour, guide: { agent: 'claude', conversation: 'g-1' } }, extra: async (route, url) => {
    if (url.pathname === '/api/worktrees/owen/review-tour/asks' && route.request().method() === 'POST') { asked.push(route.request().postDataJSON()); polls = 0; await route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob(`ask-${asked.length}`), threadId: 'ask_g1' } }); return true; }
    if (url.pathname === '/api/worktrees/owen/review-tour/asks') { await route.fulfill({ json: { status: 'ready', threads: turns.length === 0 ? [] : [{ id: 'ask_g1', target: 'guide', kind: 'claude', conversation: 'g-1', anchor, turns }], pending: [] } }); return true; }
    if (url.pathname.startsWith('/api/review-tour/asks/jobs/')) {
      polls += 1;
      if (polls < 3) { await route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob(url.pathname.split('/').at(-1)!) } }); return true; }
      const question = (asked.at(-1) as { question: string }).question;
      turns = [...turns, { id: `ask-${asked.length}`, question, askedAt: '2026-10-04T12:00:00.000Z', answer: question === 'What does c do?' ? 'It counts **retries**.' : 'Four is the limit.' }];
      await route.fulfill({ json: { status: 'ready' } });
      return true;
    }
    return false;
  } });
  const diffPane = dialog.getByLabel('Relevant changes');
  await expect(diffPane.getByText('const c = 4;')).toBeVisible();
  // with a guide to ask, the gutter "+" offers a comment or a question; Comment starts an inline comment
  await diffPane.getByText('const b = 3;').hover();
  await diffPane.locator('[data-utility-button]').click();
  await diffPane.getByRole('group', { name: 'Line 11' }).getByRole('button', { name: 'Comment' }).click();
  await expect(dialog.getByLabel('Comment on line 11')).toBeFocused();
  await dialog.getByRole('button', { name: 'Done' }).click();
  await diffPane.getByText('const c = 4;').hover();
  await diffPane.locator('[data-utility-button]').click();
  const choice = diffPane.getByRole('group', { name: 'Line 12' });
  await expect(choice.getByRole('button', { name: 'Comment' })).toBeVisible();
  await choice.getByRole('button', { name: 'Ask guide' }).click();
  await expect(choice).toHaveCount(0);
  const questions = diffPane.getByRole('region', { name: 'Questions for the guide' });
  await expect(questions.getByLabel('Question for the guide')).toBeFocused();
  await questions.getByLabel('Question for the guide').fill('What does c do?');
  await questions.getByRole('button', { name: 'Ask' }).click();
  await expect.poll(() => asked).toEqual([{ target: 'guide', lines: { changeId: 'chg_route0001', side: 'additions', startLine: 12, endLine: 12 }, question: 'What does c do?', fingerprint: triageTour.fingerprint }]);
  await expect(questions.getByRole('status')).toContainText('The guide is answering');
  await expect(questions.locator('.review-ask-answer')).toContainText('It counts retries.');
  await expect(questions.locator('.review-ask-answer strong')).toHaveText('retries');
  // a follow-up names the thread
  await questions.getByLabel('Question for the guide').fill('Why 4?');
  await questions.getByRole('button', { name: 'Ask' }).click();
  await expect.poll(() => asked.at(-1)).toEqual({ target: 'guide', threadId: 'ask_g1', question: 'Why 4?', fingerprint: triageTour.fingerprint });
  await expect(questions.locator('.review-ask-answer')).toHaveCount(2);
  // an answer copied to a comment starts one on the asked-about lines, and a second joins it
  await questions.getByRole('button', { name: 'Copy to comment' }).first().click();
  await expect(dialog.getByLabel('Comment on line 12')).toHaveValue('It counts **retries**.');
  await questions.getByRole('button', { name: 'Copy to comment' }).last().click();
  await expect(dialog.getByLabel('Comment on line 12')).toHaveValue('It counts **retries**.\n\nFour is the limit.');
});

test('scrolls the diff when the wheel turns over an answered question', async ({ page }) => {
  // a hunk tall enough to scroll, with a stored guide thread under line 12
  const routePatch = `diff --git a/src/route.ts b/src/route.ts\nindex 1111111..2222222 100644\n--- a/src/route.ts\n+++ b/src/route.ts\n@@ -10,4 +10,105 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;\n${Array.from({ length: 100 }, (_, index) => `+const line${index} = ${index};`).join('\n')}\n const d = 5;\n export {};\n`;
  const thread = { id: 'ask_g1', target: 'guide', kind: 'claude', conversation: 'g-1', anchor: { changeId: 'chg_route0001', file: 'src/route.ts', side: 'additions', startLine: 12, endLine: 12, excerpt: '+const c = 4;' }, turns: [{ id: 'ask-1', question: 'What does c do?', askedAt: '2026-10-04T12:00:00.000Z', answer: 'It counts **retries**.' }] };
  const tour = { ...triageTour, guide: { agent: 'claude', conversation: 'g-1' }, changes: [{ ...triageTour.changes[0], patch: routePatch }, triageTour.changes[1]] };
  const { dialog } = await openTriageTour(page, { tour, extra: async (route, url) => {
    if (url.pathname === '/api/worktrees/owen/review-tour/asks') { await route.fulfill({ json: { status: 'ready', threads: [thread], pending: [] } }); return true; }
    return false;
  } });
  const answer = dialog.locator('.review-ask-answer');
  await expect(answer).toContainText('It counts retries.');
  const diffs = dialog.locator('.review-tour-diff-scroll');
  await answer.hover();
  await page.mouse.wheel(0, 300);
  await expect.poll(() => diffs.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
});

test('reads the overview and step write-up at the terminal font size', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('rac.terminal-font-size', '17'));
  const { dialog } = await openTriageTour(page);
  await expect(dialog.locator('.review-tour-explanation p')).toHaveCSS('font-size', '17px');
  await dialog.getByRole('button', { name: 'Back' }).click();
  await expect(dialog.locator('.review-tour-overview p')).toHaveCSS('font-size', '17px');
});

test('restores a guide question still being answered, and keeps its thread when it fails unstored', async ({ page }) => {
  let fail = false;
  const anchor = { changeId: 'chg_route0001', file: 'src/route.ts', side: 'additions', startLine: 11, endLine: 12, excerpt: '+const b = 3;\n+const c = 4;' };
  const { dialog } = await openTriageTour(page, { tour: { ...triageTour, guide: { agent: 'claude', conversation: 'g-1' } }, extra: async (route, url) => {
    if (url.pathname === '/api/worktrees/owen/review-tour/asks') { await route.fulfill({ json: { status: 'ready', threads: [], pending: fail ? [] : [{ threadId: 'ask_p', target: 'guide', anchor, question: 'Still thinking?', job: pendingJob('ask-p') }] } }); return true; }
    if (url.pathname === '/api/review-tour/asks/jobs/ask-p') {
      if (!fail) { await route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob('ask-p'), run: { agentId: 'agent-review', needsInput: false } } }); return true; }
      await route.fulfill({ status: 500, json: { status: 'error', error: { code: 'generation_failed', retryable: true } } });
      return true;
    }
    return false;
  } });
  const diffPane = dialog.getByLabel('Relevant changes');
  const questions = diffPane.getByRole('region', { name: 'Questions for the guide' });
  // the reopened tour shows the question under its lines, with its pane
  await expect(questions.getByRole('status')).toContainText('The guide is answering');
  await expect(questions.locator('.review-ask-question')).toHaveText('Still thinking?');
  await expect(questions.getByRole('button', { name: 'Open pane' })).toBeVisible();
  // a first question that fails without being stored leaves its thread and the reason in view
  fail = true;
  await expect(questions.getByRole('alert')).toHaveText('The question failed. Try again.');
  await expect(questions.getByLabel('Question for the guide')).toBeVisible();
});

test('counts untriaged Findings per step and sends kept general Findings under General', async ({ page }) => {
  const { dialog, prompts } = await openTriageTour(page);
  const diffPane = dialog.getByLabel('Relevant changes');
  const progress = dialog.locator('.review-tour-progress');
  // the first step holds two anchored Findings and the general one
  await expect(progress.locator('.review-tour-finding-count')).toHaveText('3 findings');
  const general = dialog.getByRole('region', { name: 'General findings' });
  const noTests = general.getByRole('group', { name: 'Suggested comment: No tests' });
  await expect(noTests).toContainText('Nothing covers the route.');
  await expect(noTests).toContainText('src/route.ts · Correctness · Claude · high');

  // on a phone the general Findings sit in the step notes drawer, and its bar says so
  await page.setViewportSize({ width: 390, height: 844 });
  const notesBar = dialog.getByRole('button', { name: 'Show step notes' });
  await expect(notesBar).toContainText('1 general');
  await notesBar.click();
  await expect(dialog.getByRole('dialog', { name: 'Step notes' }).getByRole('group', { name: 'Suggested comment: No tests' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(diffPane.getByRole('group', { name: 'Suggested comment: Unchecked constant' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.setViewportSize({ width: 1600, height: 900 });

  // triage lowers the count; a kept general Finding becomes an editable, pre-filled note
  await diffPane.getByRole('group', { name: 'Suggested comment: Lost value' }).getByRole('button', { name: 'Dismiss' }).click();
  await expect(progress.locator('.review-tour-finding-count')).toHaveText('2 findings');
  await noTests.getByRole('button', { name: 'Keep' }).click();
  const note = general.getByLabel('General note: No tests');
  await expect(note).toBeFocused();
  await expect(note).toHaveValue('No tests\n\nNothing covers the route.');
  await expect(progress.locator('.review-tour-finding-count')).toHaveText('1 finding');
  await note.fill('Add a route test.');
  await dialog.getByRole('button', { name: 'Next' }).click();
  await expect(progress.locator('.review-tour-finding-count')).toHaveText('1 finding');
  await expect(dialog.getByRole('region', { name: 'General findings' })).toHaveCount(0);
  await diffPane.getByRole('group', { name: 'Suggested comment: Service naming' }).getByRole('button', { name: 'Dismiss' }).click();
  await expect(progress.locator('.review-tour-finding-count')).toHaveCount(0);

  // the summary lists the general Findings too and leads the change request with them
  await dialog.getByRole('button', { name: 'Review summary' }).click();
  const draft = dialog.getByLabel('Consolidated change request');
  await expect(draft).toHaveValue(/Comparison: triage-finge\n\n## General\n\n### src\/route\.ts\nAdd a route test\.$/u);
  const summaryGeneral = dialog.getByRole('region', { name: 'General findings' });
  await summaryGeneral.getByRole('button', { name: 'Remove' }).click();
  await expect(dialog.getByText('No feedback was recorded. You can finish without sending anything.')).toBeVisible();
  await summaryGeneral.getByRole('group', { name: 'Suggested comment: No tests' }).getByRole('button', { name: 'Keep' }).click();
  await summaryGeneral.getByLabel('General note: No tests').fill('Cover the route with a test.');
  await expect(draft).toHaveValue(/## General\n\n### src\/route\.ts\nCover the route with a test\.$/u);
  // a hand edit is never rebuilt behind the operator's back; Rebuild from feedback brings the built one back
  await draft.fill('Please add the route test.');
  await summaryGeneral.getByLabel('General note: No tests').fill('Cover the route with tests.');
  await expect(draft).toHaveValue('Please add the route test.');
  await dialog.getByRole('button', { name: 'Rebuild from feedback' }).click();
  await expect(draft).toHaveValue(/## General\n\n### src\/route\.ts\nCover the route with tests\.$/u);
  await expect(dialog.getByRole('button', { name: 'Rebuild from feedback' })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Send change request' }).click();
  await expect.poll(() => prompts).toHaveLength(1);
  expect(prompts[0]).toContain('## General\n\n### src/route.ts\nCover the route with tests.');
  expect(prompts[0]).not.toMatch(/Unchecked constant|Lost value|Service naming/u);
});

test('keeps triaged general Findings inside the step column', async ({ page }) => {
  const long = (title: string) => ({ severity: 'medium', title, body: `${title}. The lockfile fallback resolves npm 10 from the base image and the worker pins it.`, file: 'scripts/fallback-to-npm10-when-the-lockfile-was-written-by-npm12.sh' });
  const general = [{ id: 'g-one', ...long('The fallback reinstalls npm on every run even when the image already has the pinned version') }, { id: 'g-two', ...long('Nothing checks that the pinned npm version still reads lockfiles written by npm twelve') }];
  const { dialog } = await openTriageTour(page, { stored: { codeReview: { ...triageReview, general } } });
  const narration = dialog.locator('.review-tour-narration');
  const fits = () => narration.evaluate(element => element.scrollWidth <= element.clientWidth);
  expect(await fits()).toBe(true);
  const findings = dialog.getByRole('region', { name: 'General findings' });
  await findings.getByRole('group', { name: /^Suggested comment: The fallback/u }).getByRole('button', { name: 'Dismiss' }).click();
  expect(await fits()).toBe(true);
  await findings.getByRole('group', { name: /^Suggested comment: Nothing checks/u }).getByRole('button', { name: 'Keep' }).click();
  await findings.getByLabel(/^General note: Nothing checks/u).fill('Add a check that npm 10 reads an npm 12 lockfile.');
  expect(await fits()).toBe(true);
});

test('counts the Findings not reviewed on the summary and jumps back to them', async ({ page }) => {
  const { dialog } = await openTriageTour(page);
  const diffPane = dialog.getByLabel('Relevant changes');
  await dialog.getByRole('button', { name: 'Next' }).click();
  await dialog.getByRole('button', { name: 'Review summary' }).click();
  const untriaged = dialog.locator('.review-tour-untriaged');
  await expect(untriaged).toContainText('4 findings not reviewed');
  await expect(dialog.locator('.review-tour-summary li').nth(0).locator('.review-tour-finding-count')).toHaveText('3');
  await expect(dialog.locator('.review-tour-summary li').nth(1).locator('.review-tour-finding-count')).toHaveText('1');
  // the jump lands on the first step holding one
  await untriaged.getByRole('button', { name: 'Review findings' }).click();
  await expect(dialog.getByText('Step 1 of 2')).toBeVisible();
  await diffPane.getByRole('group', { name: 'Suggested comment: Unchecked constant' }).getByRole('button', { name: 'Dismiss' }).click();
  await diffPane.getByRole('group', { name: 'Suggested comment: Lost value' }).getByRole('button', { name: 'Dismiss' }).click();
  await dialog.getByRole('region', { name: 'General findings' }).getByRole('button', { name: 'Dismiss' }).click();
  await dialog.getByRole('button', { name: 'Review summary' }).click();
  await expect(untriaged).toContainText('1 finding not reviewed');
  await untriaged.getByRole('button', { name: 'Review findings' }).click();
  await expect(dialog.getByText('Step 2 of 2')).toBeVisible();
  await diffPane.getByRole('group', { name: 'Suggested comment: Service naming' }).getByRole('button', { name: 'Dismiss' }).click();
  // a general Finding left alone brings a phone back to the first step's notes drawer
  await dialog.getByRole('button', { name: 'Back' }).click();
  await dialog.getByRole('region', { name: 'General findings' }).getByRole('button', { name: 'Restore' }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await dialog.getByRole('button', { name: 'Review summary' }).click();
  await expect(untriaged).toContainText('1 finding not reviewed');
  await untriaged.getByRole('button', { name: 'Review findings' }).click();
  const drawer = dialog.getByRole('dialog', { name: 'Step notes' });
  await expect(drawer.getByRole('group', { name: 'Suggested comment: No tests' })).toBeVisible();
  await drawer.getByRole('button', { name: 'Dismiss' }).click();
  await page.keyboard.press('Escape');
  await dialog.getByRole('button', { name: 'Review summary' }).click();
  await expect(dialog.getByRole('heading', { name: 'Review complete' })).toBeVisible();
  await expect(untriaged).toHaveCount(0);
});

test('links a running interactive AI review to its pane and counts from its start', async ({ page }) => {
  let needsInput = false;
  const startedAt = new Date(Date.now() - 125_000).toISOString();
  const { dialog } = await openTriageTour(page, { stored: { codeReviewJob: pendingJob('review-run') }, codeReviewPoll: route => route.fulfill({ status: 202, json: { status: 'pending', job: { ...pendingJob('review-run'), startedAt }, run: { agentId: 'agent-review', needsInput } } }) });
  // the elapsed time counts from the server's start, not from when this page saw the job
  await expect(dialog.getByText(/^AI review running · 2m \d+s/u)).toBeVisible();
  await expect(dialog.locator('.review-tour-ai').getByRole('button', { name: 'Open pane' })).toBeVisible();
  needsInput = true;
  await expect(dialog.locator('.review-tour-ai')).toHaveText(/^AI review needs input·Open pane$/u);
  // Open pane selects the run's Agent; the review panel stays open beside it
  await dialog.locator('.review-tour-ai').getByRole('button', { name: 'Open pane' }).click();
  await expect(page).toHaveURL(/#agent=agent-review$/u);
});

test('links a tour run waiting on the operator to its pane', async ({ page }) => {
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, ...claudeReviewCapabilities, agents: [startSheetAgent, { ...startSheetAgent, id: 'agent-tour', sessionId: 'socket:$2', title: 'Tour · feature/review-tour' }], projects: [] } });
    if (await fulfillAgentSupport(route, url.pathname)) return;
    if (url.pathname === '/api/worktrees/owen/review-tour/jobs') return route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob('job-run') } });
    if (url.pathname === '/api/review-tour/jobs/job-run' && request.method() === 'GET') return route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob('job-run'), run: { agentId: 'agent-tour', needsInput: true } } });
    if (request.method() === 'DELETE') return route.fulfill({ status: 204 });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  await page.goto('/');
  const branchButton = page.getByRole('button', { name: /Git status: feature\/review-tour/ });
  await branchButton.click();
  await startReview(page);
  await branchButton.click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Generating…' }).click();
  const loading = page.getByRole('region', { name: 'Generating change tour' });
  await expect(loading.getByText('The tour needs input')).toBeVisible();
  await expect(loading.getByText('Claude asked a question in its pane. Answer it there to continue.')).toBeVisible();
  await loading.getByRole('button', { name: 'Open pane' }).click();
  await expect(page).toHaveURL(/#agent=agent-tour$/u);
});

test('starts the Worktree\'s guided review from a Review run\'s pane', async ({ page }) => {
  const jobPaths: string[] = [];
  const reviewer = { ...startSheetAgent, id: 'agent-review', sessionId: 'socket:$2', title: 'Review · Correctness', reviewRun: 'run_abcdefgh1234' };
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, ...claudeReviewCapabilities, agents: [reviewer, startSheetAgent], projects: [] } });
    if (await fulfillAgentSupport(route, url.pathname)) return;
    if (url.pathname.endsWith('/review-tour/jobs') && request.method() === 'POST') { jobPaths.push(url.pathname); return route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob('job-1') } }); }
    if (url.pathname === '/api/review-tour/jobs/job-1') return route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob('job-1') } });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  // the Review run's own pane is the one shown
  await page.goto('/#agent=agent-review');
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await startReview(page);
  // the review is the Worktree's, whichever of its Agents is shown
  await expect.poll(() => jobPaths).toEqual(['/api/worktrees/owen/review-tour/jobs']);
});

// An All PR tour whose route hunk has an added line above a later removed one: `+const x` is new 5
// and `-const y` old 7, two rows apart, so a range across them runs new 5 to old 7. The service hunk
// has the usual shape, `-old service` (old 4) above `+new service` (new 4).
const postRoutePatch = 'diff --git a/src/route.ts b/src/route.ts\nindex 1111111..2222222 100644\n--- a/src/route.ts\n+++ b/src/route.ts\n@@ -4,4 +4,4 @@\n const a = 1;\n+const x = 9;\n const b = 2;\n const c = 3;\n-const y = 8;\n';
const postTour = { title: 'Post tour', overview: 'Review the route constants.', scope: 'pr', base: 'origin/main', includeTests: false, includeDocs: false, fingerprint: 'post-fingerprint-123456', changes: [{ id: 'chg_route0001', file: 'src/route.ts', category: 'implementation', kind: 'hunk', patch: postRoutePatch }, { id: 'chg_service01', file: 'src/service.ts', category: 'implementation', kind: 'hunk', patch: 'diff --git a/src/service.ts b/src/service.ts\nindex 3333333..4444444 100644\n--- a/src/service.ts\n+++ b/src/service.ts\n@@ -4 +4 @@\n-old service\n+new service\n' }], steps: [{ id: 'route', title: 'Accept the request', explanation: 'The route renames its constants.', changeIds: ['chg_route0001'] }, { id: 'service', title: 'Apply the operation', explanation: 'The service performs the transition.', changeIds: ['chg_service01'] }] };
const openPullRequest = { number: 123, title: 'Review tour', status: 'open', url: 'https://github.com/owner/repo/pull/123' };
type PrReviewPost = { scope: string; reviewedCommit?: string; baseBranch?: string; includeTests: boolean; includeDocs: boolean; fingerprint: string; pullRequestNumber: number; sections: { key: string; markdown: string }[]; comments: { id: string; changeId: string; startSide: string; startLine: number; endSide: string; endLine: number; body: string }[]; replies: { threadId: string; body: string }[] };
const draftReview = { url: 'https://github.com/owner/repo/pull/123/files', pullRequest: { number: 123, url: openPullRequest.url } };
// a post GitHub takes whole: every section, and every comment on its lines
const postedWhole = (post: PrReviewPost, route: Route) => route.fulfill({ json: { status: 'ok', review: draftReview, sections: post.sections.map(({ key }) => ({ key, posted: true })), comments: post.comments.map(comment => ({ id: comment.id, result: 'line' })), replies: post.replies.map(({ threadId }) => ({ threadId, result: 'posted' })) } });
// the post's fixed fields for the post tour; a test adds its sections and comments
const postEnvelope = { scope: 'pr', includeTests: false, includeDocs: false, fingerprint: postTour.fingerprint, pullRequestNumber: 123, replies: [] };

// Restore the post tour on a Worktree with a pull request (or, with null, none), with `stored`
// beside it in the stored review (a Code review, say); `respond` answers each post. The returned `comparison` is the Worktree's current one: moving its fingerprint makes the
// tour stale, and Regenerate builds the tour again with it. `detail` answers the GitHub panel's read
// of the pull request (its description among it), with the Worktree in a github.com Project, and
// `start: false` leaves the tour on its overview.
async function openPostTour(page: Page, { scope = 'pr', pullRequest = openPullRequest as Record<string, unknown> | null, stored = {}, detail, start = true, respond = (_post: PrReviewPost, route: Route) => route.fulfill({ status: 500, json: { status: 'error', error: { code: 'post_failed', retryable: false } } }) }: { scope?: 'pr' | 'working'; pullRequest?: Record<string, unknown> | null; stored?: Record<string, unknown>; detail?: Record<string, unknown>; start?: boolean; respond?: (post: PrReviewPost, route: Route) => Promise<void> } = {}): Promise<{ dialog: ReturnType<Page['getByRole']>; posts: PrReviewPost[]; prompts: string[]; comparison: { fingerprint: string } }> {
  const posts: PrReviewPost[] = [];
  const prompts: string[] = [];
  const tour = { ...postTour, scope, base: scope === 'pr' ? 'origin/main' : 'HEAD' };
  const comparison = { fingerprint: tour.fingerprint };
  // each open restores the tour afresh, not the draft an earlier open in this page saved
  if (page.url().startsWith('http')) await page.evaluate(() => localStorage.removeItem('remote-agent-console:review-draft:owen'));
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, ...claudeReviewCapabilities, reviews: [{ worktreeId: 'owen', branch: 'feature/review-tour', savedAt: '2026-10-04T12:00:00.000Z', title: tour.title, scope, includeTests: false, includeDocs: false, fingerprint: tour.fingerprint }], agents: [{ ...startSheetAgent, ...(pullRequest === null ? {} : { pullRequest }) }], projects: detail === undefined ? [] : [{ id: 'repo', label: 'Repo', github: 'owner/repo', available: true, worktrees: [{ id: 'owen', projectId: 'repo', label: 'Owen', path: '/worktrees/owen', main: false, detached: false, locked: false, available: true, pinned: true, order: 0, branch: 'feature/review-tour' }] }] } });
    if (await fulfillAgentSupport(route, url.pathname)) return;
    if (url.pathname === '/api/worktrees/owen/review-tour') return route.fulfill({ json: { status: 'ready', review: { worktreeId: 'owen', branch: 'feature/review-tour', savedAt: '2026-10-04T12:00:00.000Z', tour, ...stored } } });
    if (url.pathname === '/api/worktrees/owen/review-tour/fingerprint') return route.fulfill({ json: { status: 'comparison', comparison: { scope, base: tour.base, includeTests: false, includeDocs: false, fingerprint: comparison.fingerprint } } });
    if (url.pathname === '/api/worktrees/owen/review-tour/jobs' && request.method() === 'POST') return route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob('job-regen') } });
    if (url.pathname === '/api/review-tour/jobs/job-regen') return request.method() === 'DELETE' ? route.fulfill({ status: 204 }) : route.fulfill({ json: { status: 'ready', tour: { ...tour, fingerprint: comparison.fingerprint } } });
    if (url.pathname === '/api/worktrees/owen/review-tour/pr-review' && request.method() === 'POST') { const post = request.postDataJSON() as PrReviewPost; posts.push(post); return respond(post, route); }
    if (url.pathname === '/api/agents/agent-1/prompt' && request.method() === 'POST') { prompts.push((request.postDataJSON() as { prompt: string }).prompt); return route.fulfill({ status: 204 }); }
    if (url.pathname === '/api/projects/repo/github/pulls/123' && detail !== undefined) return route.fulfill({ json: detail });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Open Review' }).click();
  const dialog = page.getByRole('region', { name: 'Post tour' });
  await expect(dialog).toBeVisible();
  if (start) await dialog.getByRole('button', { name: 'Start tour' }).click();
  return { dialog, posts, prompts, comparison };
}

// comment on one line of the visible step's diff
async function commentOnLine(dialog: ReturnType<Page['getByRole']>, text: string, label: string, body: string): Promise<void> {
  const diffPane = dialog.getByLabel('Relevant changes');
  await diffPane.getByText(text, { exact: true }).hover();
  await diffPane.locator('[data-utility-button]').click();
  await dialog.getByLabel(`Comment on ${label}`).fill(body);
  await dialog.getByRole('button', { name: 'Done' }).click();
}

// verify a restored tour resumes its notes, comments and step after the page reloads
test('resumes a tour\'s notes, comments and step after a reload', async ({ page }) => {
  const { dialog } = await openPostTour(page);
  await dialog.getByLabel('Feedback for this change').fill('Route reads well.');
  await commentOnLine(dialog, 'const x = 9;', 'line 5', 'Guard x.');
  await dialog.getByRole('button', { name: 'Next' }).click();
  await expect(dialog.getByText('The service performs the transition.')).toBeVisible();

  await page.reload();
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Open Review' }).click();
  await expect(dialog.getByText('The service performs the transition.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Back' }).click();
  await expect(dialog.getByLabel('Feedback for this change')).toHaveValue('Route reads well.');
  await expect(dialog.getByLabel('Relevant changes').locator('.review-tour-inline-comment')).toContainText('Guard x.');
});

// a ready tour starts the next one from its own header: Cancel keeps it, unposted work is confirmed
// first, and the new tour (here Since my review) takes its place
test('starts a new review from an open tour, confirming before its unposted comments are discarded', async ({ page }) => {
  const reviewedCommit = `a1b2c3d${'0'.repeat(33)}`;
  const sinceTour = { title: 'Review fixes', overview: 'The author answered the review.', scope: 'since-review', reviewedCommit, baseBranch: 'main', base: 'a1b2c3d (rebased)', includeTests: false, includeDocs: false, fingerprint: 'since-review-1234567890', changes: [{ id: 'chg_route0001', file: 'src/route.ts', category: 'implementation', kind: 'hunk', patch: postRoutePatch }], steps: [{ id: 'route', title: 'Fix the route', explanation: 'The route now validates.', changeIds: ['chg_route0001'] }] };
  const jobRequests: unknown[] = [];
  let generated = false;
  const { dialog } = await openPostTour(page);
  await page.route('**/api/worktrees/owen/review-tour/since-review', route => route.fulfill({ json: { status: 'available', reviewedCommit, baseBranch: 'main', head: 'f'.repeat(40) } }));
  await page.route('**/api/worktrees/owen/review-tour/jobs', route => { jobRequests.push(route.request().postDataJSON()); return route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob('job-new') } }); });
  await page.route('**/api/review-tour/jobs/job-new', route => route.fulfill(generated ? { json: { status: 'ready', tour: sinceTour } } : { status: 202, json: { status: 'pending', job: pendingJob('job-new') } }));
  await commentOnLine(dialog, 'const x = 9;', 'line 5', 'Guard x.');

  // Cancel returns to the tour as it was
  await dialog.getByRole('button', { name: 'New review…' }).click();
  const sheet = page.getByRole('dialog', { name: 'Start guided review' });
  await sheet.getByRole('button', { name: 'Cancel' }).click();
  await expect(sheet).toHaveCount(0);
  await expect(dialog.getByLabel('Relevant changes').locator('.review-tour-inline-comment')).toContainText('Guard x.');

  // declining the confirm keeps the tour and starts nothing
  await dialog.getByRole('button', { name: 'New review…' }).click();
  await sheet.getByRole('button', { name: 'Since my review (a1b2c3d)' }).click();
  const confirms: string[] = [];
  page.once('dialog', prompt => { confirms.push(prompt.message()); void prompt.dismiss(); });
  await sheet.getByRole('button', { name: 'Start', exact: true }).click();
  await expect.poll(() => confirms).toEqual([expect.stringContaining('1 comment')]);
  await expect(sheet).toBeVisible();
  expect(jobRequests).toEqual([]);
  await sheet.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog.getByLabel('Relevant changes').locator('.review-tour-inline-comment')).toContainText('Guard x.');

  // accepting it replaces the tour and its draft
  await dialog.getByRole('button', { name: 'New review…' }).click();
  await sheet.getByRole('button', { name: 'Since my review (a1b2c3d)' }).click();
  page.once('dialog', prompt => void prompt.accept());
  await sheet.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect.poll(() => jobRequests).toEqual([expect.objectContaining({ scope: 'since-review', reviewedCommit, baseBranch: 'main' })]);
  await expect(dialog).toHaveCount(0);
  // the old tour's draft is gone as soon as the server takes the start, not only once the new tour is saved over it
  await expect.poll(() => page.evaluate(() => localStorage.getItem('remote-agent-console:review-draft:owen'))).toBeNull();
  generated = true;
  await page.route('**/api/worktrees/owen/review-tour/fingerprint**', route => route.fulfill({ json: { status: 'comparison', comparison: { scope: 'since-review', reviewedCommit, baseBranch: 'main', base: sinceTour.base, includeTests: false, includeDocs: false, fingerprint: sinceTour.fingerprint } } }));
  await page.getByRole('button', { name: /Git status: feature\/review-tour/ }).click();
  await page.getByRole('region', { name: 'Changed files' }).getByRole('button', { name: 'Open Review' }).click();
  const replaced = page.getByRole('region', { name: 'Review fixes' });
  await replaced.getByRole('button', { name: 'Start tour' }).click();
  await expect(replaced.getByLabel('Relevant changes').getByText('const x = 9;', { exact: true })).toBeVisible();
  await expect(replaced.locator('.review-tour-inline-comment')).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('remote-agent-console:review-draft:owen'))).not.toContain('Guard x.');
});

// verify a tour started in another Worktree neither replaces this one's review nor, when this one is
// opened again, cancels its own generation
test('keeps one review per Worktree while another generates', async ({ page }) => {
  const deleted: string[] = [];
  let deltaReady = false;
  const tours: Record<string, object> = { owen: { ...postTour, title: 'Owen tour', scope: 'working', base: 'HEAD', fingerprint: 'owen-fingerprint-123456' }, delta: { ...postTour, title: 'Delta tour', scope: 'working', base: 'HEAD', fingerprint: 'delta-fingerprint-123456' } };
  const agent = (id: string, worktreeId: string, worktreeLabel: string, worktreeOrder: number) => ({ ...startSheetAgent, id, sessionId: `socket:$${worktreeOrder + 1}`, home: `/worktrees/${worktreeId}`, worktreeId, worktreeLabel, worktreeOrder });
  await installAgentWebSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, ...claudeReviewCapabilities, agents: [agent('agent-1', 'owen', 'Owen', 0), agent('agent-2', 'delta', 'Delta', 1)], projects: [] } });
    if (await fulfillAgentSupport(route, url.pathname)) return;
    const started = /^\/api\/worktrees\/(owen|delta)\/review-tour\/jobs$/u.exec(url.pathname)?.[1];
    if (started !== undefined && request.method() === 'POST') return route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob(`job-${started}`) } });
    const polled = /^\/api\/review-tour\/jobs\/job-(owen|delta)$/u.exec(url.pathname)?.[1];
    if (polled !== undefined && request.method() === 'DELETE') { deleted.push(url.pathname); return route.fulfill({ status: 204 }); }
    if (polled !== undefined) return polled === 'delta' && !deltaReady ? route.fulfill({ status: 202, json: { status: 'pending', job: pendingJob(`job-${polled}`) } }) : route.fulfill({ json: { status: 'ready', tour: tours[polled] } });
    const checked = /^\/api\/worktrees\/(owen|delta)\/review-tour\/fingerprint$/u.exec(url.pathname)?.[1];
    if (checked !== undefined) return route.fulfill({ json: { status: 'comparison', comparison: { scope: 'working', base: 'HEAD', includeTests: false, includeDocs: false, fingerprint: (tours[checked] as { fingerprint: string }).fingerprint } } });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  await page.goto('/');
  const branchButton = page.getByRole('button', { name: /Git status: feature\/review-tour/ });
  const changedFiles = page.getByRole('region', { name: 'Changed files' });
  const startWorkingReview = async () => {
    await branchButton.click();
    await changedFiles.getByRole('button', { name: 'Working' }).click();
    await startReview(page);
  };

  // Owen's tour, with a comment on it
  await startWorkingReview();
  await expect(branchButton).not.toHaveAttribute('aria-busy');
  await branchButton.click();
  await changedFiles.getByRole('button', { name: 'Open Review' }).click();
  const owen = page.getByRole('region', { name: 'Owen tour' });
  await owen.getByRole('button', { name: 'Start tour' }).click();
  await commentOnLine(owen, 'const x = 9;', 'line 5', 'Guard x.');

  // Delta's tour starts, and is still generating when Owen's is in view again
  await page.getByRole('tab', { name: /^Delta/u }).click();
  await expect(owen).toHaveCount(0);
  await startWorkingReview();
  await expect(branchButton).toHaveAttribute('aria-busy', 'true');
  await page.getByRole('tab', { name: /^Owen/u }).click();
  await expect(owen.getByLabel('Relevant changes').locator('.review-tour-inline-comment')).toContainText('Guard x.');

  // Delta's generation carried on to its tour
  deltaReady = true;
  await page.getByRole('tab', { name: /^Delta/u }).click();
  await expect(branchButton).not.toHaveAttribute('aria-busy');
  await branchButton.click();
  await changedFiles.getByRole('button', { name: 'Open Review' }).click();
  await expect(page.getByRole('region', { name: 'Delta tour' })).toBeVisible();
  expect(deleted).toEqual([]);
});

test('shows the pull request description on an All PR tour overview', async ({ page }) => {
  // the GitHub module's detail of the pull request
  const detail = { fetchedAt: Date.now(), pullRequest: { number: 123, url: openPullRequest.url, threads: [], reviews: [], comments: [], description: { id: 'PR1', author: 'octocat', bot: false, body: '<!-- template hint -->\nRetry with **backoff**.', createdAt: '2026-10-01T00:00:00Z', url: openPullRequest.url } } };
  const { dialog } = await openPostTour(page, { detail, start: false });
  const description = dialog.locator('.review-tour-pr-description');
  await expect(description.getByText('by @octocat')).toBeVisible();
  await expect(description.locator('strong', { hasText: 'backoff' })).toBeVisible();
  await expect(description).not.toContainText('template hint');
  await expect(description.getByRole('link', { name: 'View on GitHub' })).toHaveAttribute('href', openPullRequest.url);

  // a Working tour leaves the pull request out of its overview
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  const working = await openPostTour(page, { scope: 'working', detail, start: false });
  await expect(working.dialog.getByRole('button', { name: 'Start tour' })).toBeVisible();
  await expect(working.dialog.locator('.review-tour-pr-description')).toHaveCount(0);
});

// upstream PR numbers are not interchangeable with the fork's own PR numbers
test('reads an upstream PR description without offering origin-only draft posting', async ({ page }) => {
  const repository = 'upstream/repo';
  const pullRequest = { ...openPullRequest, repository, url: `https://github.com/${repository}/pull/123` };
  const detail = { pullRequest: { description: { author: 'octocat', body: 'The upstream description.', url: pullRequest.url } } };
  const described = page.waitForRequest(request => new URL(request.url()).pathname === '/api/projects/repo/github/pulls/123');
  const { dialog } = await openPostTour(page, { pullRequest, detail, start: false });

  expect(new URL((await described).url()).searchParams.get('repository')).toBe(repository);
  await expect(dialog.locator('.review-tour-pr-description')).toContainText('The upstream description.');
  await dialog.getByRole('button', { name: 'Start tour' }).click();
  await dialog.getByLabel('Feedback for this change').fill('Route reads well.');
  await dialog.getByRole('button', { name: 'Next' }).click();
  await dialog.getByRole('button', { name: 'Review summary' }).click();
  await expect(dialog.getByRole('button', { name: 'Send change request' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Post to PR #123' })).toHaveCount(0);
});

test('offers Post to PR on an All PR tour only for a branch with an open or draft pull request', async ({ page }) => {
  for (const [options, offered] of [[{ pullRequest: null }, false], [{ scope: 'working' as const }, false], [{ pullRequest: { ...openPullRequest, status: 'merged' } }, false], [{ pullRequest: { ...openPullRequest, status: 'draft' } }, true]] as const) {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    const { dialog } = await openPostTour(page, options);
    await dialog.getByLabel('Feedback for this change').fill('Route reads well.');
    await dialog.getByRole('button', { name: 'Next' }).click();
    await dialog.getByRole('button', { name: 'Review summary' }).click();
    await expect(dialog.getByRole('button', { name: 'Send change request' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Post to PR #123' })).toHaveCount(offered ? 1 : 0);
  }
});

test('posts inline comments and notes to the pull request as a draft review and retries the failed ones', async ({ page }) => {
  const { dialog, posts, prompts } = await openPostTour(page, { respond: (post, route) => {
    const byBody = (body: string) => post.comments.find(comment => comment.body === body)?.id ?? '';
    // the first post places one comment on its lines, one as a file-level comment and fails one
    if (posts.length === 1) return route.fulfill({ json: { status: 'ok', review: draftReview, sections: post.sections.map(({ key }) => ({ key, posted: true })), comments: [{ id: byBody('Guard x.'), result: 'line' }, { id: byBody('Name a.'), result: 'file', reason: 'The lines are not in the pull request diff.' }, { id: byBody('Rename the service.'), result: 'failed', reason: 'GitHub rejected the thread.' }] } });
    return postedWhole(post, route);
  } });
  await commentOnLine(dialog, 'const x = 9;', 'line 5', 'Guard x.');
  await commentOnLine(dialog, 'const a = 1;', 'line 4', 'Name a.');
  await dialog.getByLabel('Feedback for this change').fill('Route reads well.');
  await dialog.getByRole('button', { name: 'Next' }).click();
  await commentOnLine(dialog, 'new service', 'line 4', 'Rename the service.');
  await dialog.getByRole('button', { name: 'Review summary' }).click();

  // the post carries the notes, without the agent-directed intro, and every comment with its lines
  await dialog.getByRole('button', { name: 'Post to PR #123' }).click();
  await expect.poll(() => posts.length).toBe(1);
  const [guardId, nameId, failedId] = posts[0]!.comments.map(comment => comment.id);
  expect(posts[0]).toEqual({ ...postEnvelope, sections: [{ key: 'step:route', markdown: '## Accept the request\n\nRoute reads well.' }], comments: [
    { id: guardId, changeId: 'chg_route0001', startSide: 'additions', startLine: 5, endSide: 'additions', endLine: 5, body: 'Guard x.' },
    { id: nameId, changeId: 'chg_route0001', startSide: 'additions', startLine: 4, endSide: 'additions', endLine: 4, body: 'Name a.' },
    { id: failedId, changeId: 'chg_service01', startSide: 'additions', startLine: 4, endSide: 'additions', endLine: 4, body: 'Rename the service.' }
  ] });

  // the summary links the draft review and lists the file-level and failed comments with their reasons
  const posted = dialog.getByRole('region', { name: 'Draft review on GitHub' });
  const link = posted.getByRole('link', { name: 'Draft review on PR #123 — finish it on GitHub' });
  await expect(link).toHaveAttribute('href', 'https://github.com/owner/repo/pull/123/files');
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(posted).toContainText('1 line comment · 1 file-level comment · notes in the review body');
  await expect(posted.getByRole('list', { name: 'File-level comments' })).toContainText('src/route.ts:4 (new)The lines are not in the pull request diff.');
  await expect(posted.getByRole('status').filter({ hasText: '1 comment failed' })).toBeVisible();
  await expect(posted.getByRole('list', { name: 'Failed comments' })).toContainText('src/service.ts:4 (new)GitHub rejected the thread.');
  await expect(posted).toContainText('Comments and notes already posted are not updated by later edits');
  await page.screenshot({ path: `${process.env.TMPDIR ?? '/tmp'}/review-pr-post-desktop.png` });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(posted.getByRole('button', { name: 'Retry failed' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: `${process.env.TMPDIR ?? '/tmp'}/review-pr-post-phone.png` });
  await page.setViewportSize({ width: 1600, height: 900 });

  // with a new comment and a first-time note waiting, Retry still re-posts only the failed comment
  await dialog.getByRole('button', { name: 'Back to tour' }).click();
  await commentOnLine(dialog, 'old service', 'line 4', 'Why drop it?');
  await dialog.getByLabel('Feedback for this change').fill('Service looks fine.');
  await dialog.getByRole('button', { name: 'Review summary' }).click();
  await expect(posted).toContainText('1 comment and 1 note not posted yet.');
  await posted.getByRole('button', { name: 'Retry failed' }).click();
  await expect.poll(() => posts.length).toBe(2);
  expect(posts[1]).toEqual({ ...postEnvelope, sections: [], comments: [posts[0]!.comments[2]] });
  await expect(posted).toContainText('2 line comments · 1 file-level comment · notes in the review body');
  await expect(posted.getByRole('list', { name: 'Failed comments' })).toHaveCount(0);

  // the next Post sends the new comment and only the new note's section
  await dialog.getByRole('button', { name: 'Post to PR #123' }).click();
  await expect.poll(() => posts.length).toBe(3);
  expect(posts[2]).toEqual({ ...postEnvelope, sections: [{ key: 'step:service', markdown: '## Apply the operation\n\nService looks fine.' }], comments: [{ id: posts[2]!.comments[0]?.id, changeId: 'chg_service01', startSide: 'deletions', startLine: 4, endSide: 'deletions', endLine: 4, body: 'Why drop it?' }] });
  // with everything posted the button says so, and sending to the agent still works
  await expect(dialog.getByRole('button', { name: 'Posted to PR #123' })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Send change request' }).click();
  await expect.poll(() => prompts.length).toBe(1);
  expect(prompts[0]).toContain('Guard x.');

  // a changed note is posted again on its own
  await dialog.getByRole('button', { name: 'Back to tour' }).click();
  await dialog.getByRole('button', { name: 'Back' }).click();
  await dialog.getByLabel('Feedback for this change').fill('Route reads very well.');
  await dialog.getByRole('button', { name: 'Review summary' }).click();
  await dialog.getByRole('button', { name: 'Post to PR #123' }).click();
  await expect.poll(() => posts.length).toBe(4);
  expect(posts[3]).toEqual({ ...postEnvelope, sections: [{ key: 'step:route', markdown: '## Accept the request\n\nRoute reads very well.' }], comments: [] });
});

test('explains a refused post and offers to try again only when retrying can help', async ({ page }) => {
  const refusals = [
    { status: 409, error: { code: 'head_mismatch', retryable: true, message: 'Your local commit does not match the pull request\'s head on GitHub. Push your commits (or pull), then post again.', localHead: 'abc1234def567', pullRequestHead: '9876543fedcba' } },
    { status: 502, error: { code: 'github_failed', retryable: true, message: 'GitHub could not add the comments: Bad gateway' } },
    { status: 409, error: { code: 'pull_request_mismatch', retryable: false, message: 'The branch\'s pull request is now #124, not #123. Reopen the review, then post again.' } }
  ];
  const { dialog, posts } = await openPostTour(page, { respond: (_post, route) => { const { status, error } = refusals[posts.length - 1]!; return route.fulfill({ status, json: { status: 'error', error } }); } });
  await commentOnLine(dialog, 'const x = 9;', 'line 5', 'Guard x.');
  await dialog.getByRole('button', { name: 'Next' }).click();
  await dialog.getByRole('button', { name: 'Review summary' }).click();
  const post = dialog.getByRole('button', { name: 'Post to PR #123' });
  await post.click();
  // the server's message is shown, and the failure takes focus
  const failure = dialog.getByRole('alert').filter({ has: page.locator('.review-tour-error') });
  await expect(failure).toContainText('Your local commit does not match the pull request\'s head on GitHub. Push your commits (or pull), then post again.');
  await expect(failure).toBeFocused();
  await expect(dialog.getByRole('region', { name: 'Draft review on GitHub' })).toHaveCount(0);
  await expect(post).toBeEnabled();
  // a retryable failure offers Try again; GitHub's 502 is the post's failure, not a lost console, so
  // the reconnecting overlay never shows, even briefly
  await page.evaluate(() => {
    const seen = window as unknown as { reconnectingSeen?: boolean };
    seen.reconnectingSeen = false;
    new MutationObserver(() => { if (document.querySelector('[aria-label="Reconnecting to console"]') !== null) seen.reconnectingSeen = true; }).observe(document.body, { childList: true, subtree: true });
  });
  await failure.getByRole('button', { name: 'Try again' }).click();
  await expect(failure).toContainText('GitHub could not add the comments: Bad gateway');
  expect(await page.evaluate(() => (window as unknown as { reconnectingSeen?: boolean }).reconnectingSeen)).toBe(false);
  await expect(dialog).toBeVisible();
  // a final refusal offers no Try again
  await failure.getByRole('button', { name: 'Try again' }).click();
  await expect(failure).toContainText('The branch\'s pull request is now #124, not #123.');
  await expect(failure.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  expect(posts).toHaveLength(3);
  expect(posts.every(candidate => candidate.comments.length === 1 && candidate.comments[0]!.body === 'Guard x.')).toBe(true);
});

test('posts notes alone, each section under its own heading', async ({ page }) => {
  const general = [{ id: 'g-route', severity: 'medium', title: 'No tests', body: 'Nothing covers the route.', file: 'src/route.ts' }, { id: 'g.docs', severity: 'low', title: 'No docs', body: 'Nothing documents it.' }];
  const { dialog, posts } = await openPostTour(page, { respond: postedWhole, stored: { codeReview: { fingerprint: postTour.fingerprint, preset: { id: 'correctness', label: 'Correctness', agent: 'claude' }, completedAt: '2026-10-04T12:00:00.000Z', findings: [], general } } });
  const findings = dialog.getByRole('region', { name: 'General findings' });
  await findings.getByRole('group', { name: 'Suggested comment: No tests' }).getByRole('button', { name: 'Keep' }).click();
  await findings.getByLabel('General note: No tests').fill('Add a route test.');
  await findings.getByRole('group', { name: 'Suggested comment: No docs' }).getByRole('button', { name: 'Keep' }).click();
  await findings.getByLabel('General note: No docs').fill('Document the route.');
  await dialog.getByRole('button', { name: 'Next' }).click();
  await dialog.getByLabel('Feedback for this change').fill('Service looks fine.');
  await dialog.getByRole('button', { name: 'Review summary' }).click();
  await dialog.getByRole('button', { name: 'Post to PR #123' }).click();
  await expect.poll(() => posts.length).toBe(1);
  // each section stands alone, since the server appends it as its own chunk; an id outside the key
  // alphabet is keyed by its digest
  expect(posts[0]).toEqual({ ...postEnvelope, sections: [
    { key: 'general:g-route', markdown: '## General — src/route.ts\n\nAdd a route test.' },
    { key: expect.stringMatching(/^general:h[0-9a-f]+$/u), markdown: '## General\n\nDocument the route.' },
    { key: 'step:service', markdown: '## Apply the operation\n\nService looks fine.' }
  ], comments: [] });
  const posted = dialog.getByRole('region', { name: 'Draft review on GitHub' });
  await expect(posted).toContainText('0 line comments · 0 file-level comments · notes in the review body');
  await expect(dialog.getByRole('button', { name: 'Posted to PR #123' })).toBeDisabled();
});

test('orders a comment range across both sides by its rows in the diff', async ({ page }) => {
  const { dialog, posts } = await openPostTour(page, { respond: postedWhole });
  const diffPane = dialog.getByLabel('Relevant changes');
  await expect(diffPane.getByText('const y = 8;', { exact: true })).toBeVisible();
  // `+const x` (new 5) sits above `-const y` (old 7), picked top-down or bottom-up
  const added = diffPane.locator('[data-line-type="change-addition"][data-column-number="5"]');
  const removed = diffPane.locator('[data-line-type="change-deletion"][data-column-number="7"]');
  await added.click();
  await removed.click({ modifiers: ['Shift'] });
  await diffPane.locator('[data-utility-button]').click();
  await dialog.getByLabel('Comment on lines new 5 – old 7').fill('Top down.');
  await dialog.getByRole('button', { name: 'Done' }).click();
  await removed.click();
  await added.click({ modifiers: ['Shift'] });
  await diffPane.locator('[data-utility-button]').click();
  await dialog.getByLabel('Comment on lines new 5 – old 7').fill('Bottom up.');
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(diffPane.locator('.review-tour-inline-comment').filter({ hasText: 'Lines new 5 – old 7' })).toHaveCount(2);
  // the usual shape, `-old service` above `+new service`, picked bottom-up, starts on the removed line
  await dialog.getByRole('button', { name: 'Next' }).click();
  await diffPane.locator('[data-line-type="change-addition"][data-column-number="4"]').click();
  await diffPane.locator('[data-line-type="change-deletion"][data-column-number="4"]').click({ modifiers: ['Shift'] });
  await diffPane.locator('[data-utility-button]').click();
  await dialog.getByLabel('Comment on lines old 4 – new 4').fill('Usual shape.');
  await dialog.getByRole('button', { name: 'Done' }).click();
  await dialog.getByRole('button', { name: 'Review summary' }).click();
  // the change request quotes the rows between them, and the post sends each range in that order
  await expect(dialog.getByLabel('Consolidated change request')).toHaveValue(/### src\/route\.ts new 5 – old 7\n```diff\n\+const x = 9;\n const b = 2;\n const c = 3;\n-const y = 8;\n```\nTop down\./u);
  await dialog.getByRole('button', { name: 'Post to PR #123' }).click();
  await expect.poll(() => posts.length).toBe(1);
  expect(Object.keys(posts[0]!).sort()).toEqual(['comments', 'fingerprint', 'includeDocs', 'includeTests', 'pullRequestNumber', 'replies', 'scope', 'sections']);
  expect(posts[0]!.comments.map(({ startSide, startLine, endSide, endLine, body }) => ({ startSide, startLine, endSide, endLine, body }))).toEqual([
    { startSide: 'additions', startLine: 5, endSide: 'deletions', endLine: 7, body: 'Top down.' },
    { startSide: 'additions', startLine: 5, endSide: 'deletions', endLine: 7, body: 'Bottom up.' },
    { startSide: 'deletions', startLine: 4, endSide: 'additions', endLine: 4, body: 'Usual shape.' }
  ]);
});

test('posts all of the feedback again after the tour is regenerated', async ({ page }) => {
  const { dialog, posts, comparison } = await openPostTour(page, { respond: postedWhole });
  await commentOnLine(dialog, 'const x = 9;', 'line 5', 'Guard x.');
  await dialog.getByLabel('Feedback for this change').fill('Route reads well.');
  await dialog.getByRole('button', { name: 'Next' }).click();
  await dialog.getByRole('button', { name: 'Review summary' }).click();
  await dialog.getByRole('button', { name: 'Post to PR #123' }).click();
  await expect(dialog.getByRole('button', { name: 'Posted to PR #123' })).toBeDisabled();

  // the Worktree moves, the tour goes stale, and Regenerate rebuilds it with the same steps and Changes
  comparison.fingerprint = 'post-fingerprint-regenerated';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await dialog.getByRole('button', { name: 'Regenerate' }).click();
  await dialog.getByRole('button', { name: 'Start tour' }).click();
  await expect(dialog.getByText('Step 1 of 2')).toBeVisible();
  await dialog.getByRole('button', { name: 'Next' }).click();
  await dialog.getByRole('button', { name: 'Review summary' }).click();
  await expect(dialog.getByRole('region', { name: 'Draft review on GitHub' })).toHaveCount(0);
  // the regenerated tour posts its comments and notes again, for a draft that may have been replaced
  await dialog.getByRole('button', { name: 'Post to PR #123' }).click();
  await expect.poll(() => posts.length).toBe(2);
  expect(posts[1]).toEqual({ ...posts[0], fingerprint: 'post-fingerprint-regenerated' });
});
