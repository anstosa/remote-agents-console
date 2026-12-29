import { expect, test, type Page } from '@playwright/test';

// a console with a Pi Agent in the Worktree Cora and the Conductor in its directory Project
async function mockConsole(page: Page, lifecycle: 'live' | 'exited' = 'live', dynamicWorktrees = true) {
  const posted: string[] = [];
  await page.route('**/api/**', route => {
    const request = route.request();
    const url = new URL(request.url());
    // acknowledge workspace selection separately from conductor power actions
    if (url.pathname.endsWith('/notifications/dismiss')) return route.fulfill({ status: 204 });
    if (request.method() !== 'GET' && url.pathname.startsWith('/api/agents/')) posted.push(`${request.method()} ${url.pathname}`);
    // publish the server-wide launcher density
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device', dynamicWorktrees } });
    if (url.pathname === '/api/dashboard') {
      const worktree = { id: 'cora', projectId: 'app', label: 'Cora', path: '/worktrees/cora', main: false, detached: false, locked: false, branch: 'cora', available: true, pinned: true, order: 0 };
      const place = { id: 'home:/srv/conductor', kind: 'directory', projectId: 'home', label: 'Conductor', home: '/srv/conductor', pinned: true };
      const model = { id: 'openai/gpt-5.6', name: 'GPT-5.6', effort: 'medium' };
      const worker = { id: 'agent-1', transport: 'structured', panel: 'transcript', home: '/worktrees/cora', worktreeId: 'cora', placeId: 'cora', projectId: 'app', title: '', kind: 'pi', attention: 'finished', structured: { lifecycle: 'live', revision: 1, model, switchable: true }, queuedPromptCount: 0 };
      const conductor = { id: 'conductor-1', transport: 'structured', panel: 'transcript', home: place.home, placeId: place.id, projectId: 'home', title: '', kind: 'pi', sandboxed: true, attention: 'finished', structured: { lifecycle, role: 'conductor', revision: 1, model, switchable: false }, queuedPromptCount: 0 };
      return route.fulfill({ json: { generation: 1, agents: [worker, conductor], places: [place], projects: [{ id: 'app', label: 'App', available: true, worktrees: [worktree] }, { id: 'home', label: 'Conductor', mode: 'directory', available: true, worktrees: [] }] } });
    }
    if (url.pathname === '/api/push/public-key') return route.fulfill({ json: {} });
    if (url.pathname.endsWith('/transcript')) return route.fulfill({ json: { items: [], status: { extension: [] } } });
    if (url.pathname.endsWith('/restart')) return route.fulfill({ status: 204 });
    if (url.pathname.endsWith('/conversations')) return route.fulfill({ json: { conversations: [], canResume: true } });
    if (url.pathname.endsWith('/prompt-history') || url.pathname.endsWith('/queued-prompts')) return route.fulfill({ json: { prompts: [] } });
    if (url.pathname.endsWith('/conversation')) return route.fulfill({ json: {} });
    if (url.pathname.endsWith('/notes')) return route.fulfill({ json: { notes: [] } });
    if (url.pathname.endsWith('/panes')) return route.fulfill({ json: { panes: [] } });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  return posted;
}

// show the conductor model in the footer without making it switchable
test('the Conductor\'s tab comes first, and its Panel offers Restart and Compact but no Clear, Turn off or model switch', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const posted = await mockConsole(page);
  await page.goto('/#agent=conductor-1');
  await expect(page.getByRole('tab').first()).toContainText('Conductor');
  const header = page.locator('.log-split > .log-output .panel-header');
  const status = page.getByRole('status', { name: 'Status line', exact: true });
  await expect(status.locator('.model-chip')).toHaveText('GPT-5.6 · medium');
  await expect(status.getByRole('button', { name: /GPT-5\.6/u })).toHaveCount(0);
  await expect(header.getByText('GPT-5.6 · medium', { exact: true })).toHaveCount(0);

  await header.getByRole('button', { name: 'Agent power options' }).click();
  const menu = page.getByRole('menu', { name: 'Agent power options' });
  await expect(menu.getByRole('menuitem')).toHaveText(['Restart', 'Compact…']);
  await menu.getByRole('menuitem', { name: 'Restart' }).click();
  await expect.poll(() => posted).toEqual(['POST /api/agents/conductor-1/restart']);
});

test('an Exited Conductor offers Resume and no Close', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockConsole(page, 'exited');
  await page.goto('/#agent=conductor-1');
  const exited = page.locator('.transcript-exited');
  await expect(exited.getByRole('button', { name: 'Resume' })).toBeVisible();
  await expect(exited.getByRole('button', { name: 'Close' })).toHaveCount(0);
});

// keep directory projects at the same density as single-worktree projects
for (const width of [1280, 360]) {
  // preserve expanded directory rows only in dynamic mode
  for (const dynamicWorktrees of [false, true]) {
    // verify the conductor's real launcher controls at each responsive density
    test(`the Conductor launcher uses ${dynamicWorktrees ? 'a directory row' : 'only its project title'} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await mockConsole(page, 'live', dynamicWorktrees);
      await page.goto('/');
      const launcherButton = page.getByRole('tablist', { name: 'Agents and worktrees' }).getByRole('button', { name: 'Launch agent', exact: true }).filter({ visible: true });
      const picker = page.locator('.workspace-dropdown:visible');
      await expect(launcherButton.or(picker).first()).toBeVisible();
      // phones expose the launcher through the workspace picker
      if (await launcherButton.isVisible()) await launcherButton.click();
      else {
        await picker.click();
        await page.getByRole('button', { name: /New Workspace/u }).click();
      }
      const launcher = page.getByRole('group', { name: 'Agent launcher' });
      const conductor = launcher.getByRole('group', { name: 'Conductor', exact: true });
      const header = conductor.locator('.launcher-project-header');
      const controls = dynamicWorktrees ? conductor.locator('.launcher-row') : header;
      await expect(conductor.locator('.launcher-row')).toHaveCount(dynamicWorktrees ? 1 : 0);
      await expect(controls.getByRole('button', { name: 'Unpin Conductor', exact: true })).toBeVisible();
      // compact controls stay on the title line without horizontal overflow
      if (!dynamicWorktrees) {
        const title = await header.locator(':scope > span').boundingBox();
        const open = await controls.getByRole('button', { name: 'Open Conductor', exact: true }).boundingBox();
        // require rendered bounds before checking alignment
        if (title === null || open === null) throw new Error('conductor header did not render');
        expect(Math.abs(title.y + title.height / 2 - (open.y + open.height / 2))).toBeLessThanOrEqual(1);
        expect(await header.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
      }
      await controls.getByRole('button', { name: 'Open Conductor', exact: true }).click();
      await expect(launcher).toHaveCount(0);
      await expect(page.getByRole('status', { name: 'Status line', exact: true }).locator('.model-chip')).toHaveText('GPT-5.6 · medium');
    });
  }
}
