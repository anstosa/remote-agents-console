import { expect, test, type Page } from '@playwright/test';
import { dashboardSocketReady, emitDashboard, installDashboardSocket } from './dashboard-socket-fixture.js';

const source = { id: 'scratch-source', placeId: 'scratch:/tmp/feedback-source', home: '/tmp/feedback-source', displayLabel: 'Source scratch' };
const sibling = { ...source, id: 'scratch-sibling' };
const other = { id: 'scratch-other', placeId: 'scratch:/tmp/feedback-other', home: '/tmp/feedback-other', displayLabel: 'Other scratch' };
const draft = 'Keep my rejected Scratch draft';
const error = 'Unable to queue the prompt.';

// provide one Scratch workspace with two agents and a separate unaffected workspace
function scratchDashboard(generation: number, sourceOpen = true) {
  const live = { transport: 'structured', panel: 'transcript', kind: 'codex', attention: 'finished', title: '', structured: { lifecycle: 'live', revision: 1 } };
  return {
    generation,
    projects: [],
    // retain the originating agent identity when its workspace reopens
    agents: (sourceOpen ? [source, sibling, other] : [other]).map(agent => ({ ...live, ...agent })),
    // keep Scratch tabs independent of Worktree identity
    places: (sourceOpen ? [source, other] : [other]).map(agent => ({ id: agent.placeId, kind: 'scratch', projectId: 'scratch', label: agent.displayLabel, home: agent.home, pinned: false }))
  };
}

// delay the failure until the browser has changed workspace or agent selection
async function mockScratchFailure(page: Page) {
  await installDashboardSocket(page);
  let rejectPrompt!: () => void;
  // release the mocked server response from the test
  const rejection = new Promise<void>(resolve => { rejectPrompt = resolve; });
  // route the console and hold only the originating composer request
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    // serve the authenticated dashboard and its update stream
    if (path === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (path === '/api/dashboard') return route.fulfill({ json: scratchDashboard(1) });
    if (path === '/api/dashboard/ticket') return route.fulfill({ json: { ticket: 'dashboard-ticket' } });
    // do not resolve the rejected submission before its originating selection changes
    if (path === `/api/agents/${source.id}/prompt`) {
      expect(route.request().postDataJSON()).toEqual({ prompt: draft, attachments: [] });
      await rejection;
      return route.fulfill({ status: 409 });
    }
    // keep the composer and queues empty until the test submits a draft
    if (path.endsWith('/transcript')) return route.fulfill({ json: { items: [] } });
    if (path.endsWith('/queued-prompts') || path.endsWith('/prompt-history')) return route.fulfill({ json: { prompts: [] } });
    if (path.endsWith('/commands')) return route.fulfill({ json: { commands: [] } });
    return route.fulfill({ json: {} });
  });
  await page.goto(`/#agent=${source.id}`);
  await expect.poll(() => dashboardSocketReady(page)).toBe(true);
  const input = page.getByRole('textbox', { name: 'Prompt', exact: true });
  await expect(input).toHaveAttribute('data-prompt-id', source.id);
  await input.fill(draft);
  // establish the POST is in flight before moving to another selection
  const submitted = page.waitForRequest(request => new URL(request.url()).pathname === `/api/agents/${source.id}/prompt`);
  await input.press('Enter');
  await submitted;
  await expect(input).toHaveValue('');
  return {
    input,
    toast: page.locator('.toast-region').getByRole('alert').filter({ hasText: error }),
    // wait for draft recovery so negative toast assertions follow client handling
    reject: async () => {
      rejectPrompt();
      // the draft store can recover even when its editor is unmounted
      await expect.poll(() => page.evaluate(id => localStorage.getItem(`remote-agent-console:prompt-draft:${id}`), source.id)).toBe(draft);
    }
  };
}

// attribute even a delayed failure to the exact composer that sent it
test('keeps a delayed Scratch composer failure with its originating tab and sibling selection', async ({ page }) => {
  const { input, toast, reject } = await mockScratchFailure(page);
  // select the sibling without leaving the originating workspace
  await page.evaluate(id => { location.hash = `#agent=${id}`; }, sibling.id);
  await expect(input).toHaveAttribute('data-prompt-id', sibling.id);
  await reject();
  await expect(toast).toHaveCount(0);
  await expect(input).toHaveValue('');

  // return explicitly to the owner of the rejected prompt
  await page.evaluate(id => { location.hash = `#agent=${id}`; }, source.id);
  await expect(input).toHaveAttribute('data-prompt-id', source.id);
  await expect(input).toHaveValue(draft);
  await expect(toast).toBeVisible();
  await expect(page.getByRole('region', { name: 'Prompt composer' }).getByRole('alert')).toHaveCount(0);

  // check both boundaries again after the toast has become visible
  await page.evaluate(id => { location.hash = `#agent=${id}`; }, sibling.id);
  await expect(input).toHaveAttribute('data-prompt-id', sibling.id);
  await expect(toast).toHaveCount(0);
  await page.getByRole('tab', { name: /^Other scratch —/u }).click();
  await expect(input).toHaveAttribute('data-prompt-id', other.id);
  await expect(toast).toHaveCount(0);
});

// discard a late error after its workspace closes, even if that tab is reopened
test('discards a delayed composer toast when its Scratch tab closes', async ({ page }) => {
  const { input, toast, reject } = await mockScratchFailure(page);
  const sourceTab = page.getByRole('tab', { name: /^Source scratch —/u });
  // simulate closure reported by another client while the response is pending
  await emitDashboard(page, scratchDashboard(2, false));
  await expect(sourceTab).toHaveCount(0);
  await expect(input).toHaveAttribute('data-prompt-id', other.id);
  await reject();
  await expect(toast).toHaveCount(0);

  await emitDashboard(page, scratchDashboard(3));
  await expect(sourceTab).toBeVisible();
  // target the recreated source composer rather than the last selected sibling
  await page.evaluate(id => { location.hash = `#agent=${id}`; }, source.id);
  await expect(input).toHaveAttribute('data-prompt-id', source.id);
  await expect(input).toHaveValue(draft);
  await expect(toast).toHaveCount(0);
});
