import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import { expectBreathingProgressBorder, expectProgressBorder, expectReducedMotionProgress } from './progress-border-assertions';
import { mockAccountSocket, openCodexAccounts } from './account-fixture';
import { dropPane, installPaneMock, paneConnectCount, pushBytes, seedPaneSize } from './pane-stream-mock';

test.describe.configure({ timeout: 60_000 });

type RestartStatus = {
  pending: boolean;
  targets: Array<'rac' | 'cloudflared'>;
  effective: 'known' | 'unknown';
  restartAvailable: boolean;
  operation?: { id: string; state: 'queued' | 'running' | 'complete' | 'failed'; phase?: string; error?: string };
};

type RestartFixture = {
  status: RestartStatus;
  restartRequests: number;
};

type Gate = {
  promise: Promise<void>;
  release: () => void;
};

// hold one mocked boundary until its pending state is observable
function createGate(): Gate {
  let release: () => void = () => undefined;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

// mount one authenticated console with only settings mutations mocked
async function mountRestartFixture(page: Page, fixture: RestartFixture, restart: (route: Route, fixture: RestartFixture) => Promise<void>) {
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    // restore one controlling browser
    if (path === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    // render the empty dashboard shell
    if (path === '/api/dashboard') return route.fulfill({ json: { generation: 1, agents: [], projects: [] } });
    // expose the mutable restart lifecycle
    if (path === '/api/settings/status') return route.fulfill({ json: fixture.status });
    // isolate the restart mutation from the host
    if (path === '/api/settings/restart' && request.method() === 'POST') {
      fixture.restartRequests += 1;
      return restart(route, fixture);
    }
    // disable agent updates
    if (path === '/api/agents/updates') return route.fulfill({ json: { agents: [] } });
    // disable host updates
    if (path === '/api/server/update-available') return route.fulfill({ json: { available: false } });
    // disable push enrollment
    if (path === '/api/push/public-key') return route.fulfill({ json: {} });
    // keep visibility refreshes from latching a client update
    if (path === '/api/ui-version') return route.fulfill({ json: {} });
    return route.fulfill({ status: 404, json: { error: `not mocked: ${path}` } });
  });
  await page.goto('/');
}

// reject autonomous progress loops after the mount sentinel has completed
const activeProgressAnimations = (control: Locator) => control.evaluate(element =>
  element.getAnimations({ subtree: true }).filter(animation => animation instanceof CSSAnimation && animation.animationName.startsWith('progress-') && (animation.playState === 'running' || animation.pending)).length);

// keep startup progress recognizable without a painted sweep
test('frames startup with a breathing border and static reduced-motion treatment', async ({ page }) => {
  const sessionGate = createGate();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  // hold authentication on the initial loading screen
  await page.route('**/api/auth/session', async route => {
    await sessionGate.promise;
    return route.fulfill({ json: { csrfToken: 'csrf-token', active: false } });
  });
  await page.goto('/');

  const loader = page.locator('main.loading-screen .loading-console.progress-border');
  const ring = loader.locator(':scope > .update-progress-ring');
  try {
    await expect(loader).toContainText('Restoring secure session');
    await expect(loader.locator('.loading-bars')).toHaveCount(0);
    await expectProgressBorder(loader, 'mauve', 'loading');
    await expectBreathingProgressBorder(loader, 'loading');
    expect(await activeProgressAnimations(loader)).toBe(0);
    await expect.poll(() => loader.locator('.loading-line').evaluate(element => ({ animations: element.getAnimations().length, transform: getComputedStyle(element).transform }))).toEqual({ animations: 0, transform: 'none' });

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expectReducedMotionProgress(loader, 'mauve', 'loading');
    expect(await activeProgressAnimations(loader)).toBe(0);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await expectProgressBorder(loader, 'mauve', 'loading');
    await expectBreathingProgressBorder(loader, 'loading');
    await page.evaluate(() => { document.documentElement.dataset.motion = 'reduced'; });
    await expectReducedMotionProgress(loader, 'mauve', 'loading');
    await page.evaluate(() => { delete document.documentElement.dataset.motion; });
    await expectProgressBorder(loader, 'mauve', 'loading');
    await expectBreathingProgressBorder(loader, 'loading');
  } finally {
    // release authentication during failed assertions too
    sessionGate.release();
  }
  await expect(page.getByRole('button', { name: 'Take control', exact: true })).toBeVisible();
  await expect(ring).toHaveCount(0);
});

// reserve account rows without borrowing mutation motion
test('uses skeleton rows while ChatGPT accounts load', async ({ page }) => {
  const accountsGate = createGate();
  await mockAccountSocket(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    // restore one controlling browser
    if (path === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    // expose configured Codex without live agents
    if (path === '/api/dashboard') return route.fulfill({ json: { generation: 1, adapters: { codex: { program: '/usr/local/bin/codex', launchable: true, stateSource: 'title' } }, scratchLaunch: { kind: 'codex', origin: 'default' }, agents: [], projects: [] } });
    // authorize the inert dashboard socket
    if (path === '/api/dashboard/ticket') return route.fulfill({ json: { ticket: 'dashboard-ticket' } });
    // hold the real account boundary
    if (path === '/api/codex/accounts' && request.method() === 'GET') {
      await accountsGate.promise;
      return route.fulfill({ json: { accounts: [] } });
    }
    // disable push enrollment
    if (path === '/api/push/public-key') return route.fulfill({ json: {} });
    return route.fulfill({ json: {} });
  });

  const accounts = await openCodexAccounts(page);
  const loader = accounts.getByRole('status', { name: 'Loading accounts and usage' });
  try {
    await expect(loader).toBeVisible();
    await expect(accounts.locator('.account-skeleton')).toHaveCount(3);
    await expect(accounts.locator('.progress-border, .update-progress-ring')).toHaveCount(0);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    expect(await loader.evaluate(element => element.getAnimations({ subtree: true }).length)).toBe(0);
  } finally {
    // release the account read during failed assertions too
    accountsGate.release();
  }
  await expect(loader).toHaveCount(0);
});

// keep branch skeletons independent from an existing connection loader
test('keeps branch and agent connection skeletons free of loading borders', async ({ page }) => {
  const branchesGate = createGate();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await installPaneMock(page);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    // restore one controlling browser
    if (path === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    // expose one connected worktree
    if (path === '/api/dashboard') return route.fulfill({ json: { generation: 1, agents: [{ id: 'agent-1', kind: 'codex', sessionId: 'socket:$1', home: '/worktrees/cora', worktreeId: 'cora', worktreeLabel: 'Cora', branch: 'feature/current', gitStatus: { files: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 }, title: 'Ready' }], projects: [] } });
    // authorize the mocked pane stream
    if (path === '/api/panes/ticket') return route.fulfill({ json: { ticket: 'log-ticket' } });
    // provide empty saved prompts
    if (path === '/api/agents/agent-1/saved-prompts') return route.fulfill({ json: { prompts: [] } });
    // hold repository choices after the connection loader starts
    if (path === '/api/worktrees/cora/switch-prs') {
      await branchesGate.promise;
      return route.fulfill({ json: { enabled: true, pullRequests: [], otherPullRequests: [], branches: [], pullRequestsSupported: true } });
    }
    // disable push enrollment
    if (path === '/api/push/public-key') return route.fulfill({ json: {} });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });

  await page.goto('/');
  const connection = page.locator('.agent-output .log-canvas > .streamed-terminal-status');
  await expect(connection).toBeVisible();
  await expect(connection).toHaveAttribute('aria-busy', 'true');
  const agentSkeleton = connection.locator('.output-skeleton-agent');
  await expect(agentSkeleton).toBeVisible();
  const starter = agentSkeleton.locator(':scope > .output-skeleton-group');
  await expect(starter).toHaveCount(1);
  await expect(starter).toHaveAttribute('data-agent-starter', 'codex');
  await expect(starter.locator('.output-skeleton-welcome')).toBeVisible();
  await expect(starter.locator('.output-skeleton-prompt > .output-skeleton-line')).toHaveCount(2);
  await expect(starter.locator('.output-skeleton-logo')).toHaveCount(0);
  await expect(starter.locator('.output-skeleton-paragraph, .output-skeleton-tool')).toHaveCount(0);
  await expect(agentSkeleton.locator('.output-skeleton-terminal, .output-skeleton-command')).toHaveCount(0);
  await expect(connection.locator('.progress-border, .update-progress-ring')).toHaveCount(0);
  const canvas = page.locator('.agent-output .log-canvas');
  // measure full panel coverage and the compact starter separately
  const measureAgentSkeleton = async () => {
    const [canvasBox, skeletonBox, starterBox] = await Promise.all([
      canvas.boundingBox(),
      agentSkeleton.boundingBox(),
      starter.boundingBox()
    ]);
    // return an empty measurement before geometry exists
    if (canvasBox === null || skeletonBox === null || starterBox === null) return { coverage: 0, artworkTop: 1, artworkHeight: 1, fitsWidth: false };
    return {
      coverage: skeletonBox.height / canvasBox.height,
      artworkTop: (starterBox.y - canvasBox.y) / canvasBox.height,
      artworkHeight: starterBox.height / canvasBox.height,
      fitsWidth: starterBox.x >= canvasBox.x && starterBox.x + starterBox.width <= canvasBox.x + canvasBox.width
    };
  };
  await expect.poll(async () => (await measureAgentSkeleton()).coverage).toBeGreaterThanOrEqual(0.9);
  await expect.poll(async () => (await measureAgentSkeleton()).artworkTop).toBeLessThan(0.15);
  await expect.poll(async () => (await measureAgentSkeleton()).artworkHeight).toBeLessThan(0.45);
  await expect.poll(async () => (await measureAgentSkeleton()).fitsWidth).toBe(true);
  if (process.env.SHOT_DIR) await canvas.screenshot({ path: `${process.env.SHOT_DIR}/connection-agent-desktop.png` });
  await page.setViewportSize({ width: 320, height: 900 });
  await expect.poll(async () => (await measureAgentSkeleton()).coverage).toBeGreaterThanOrEqual(0.9);
  await expect.poll(async () => (await measureAgentSkeleton()).artworkTop).toBeLessThan(0.15);
  await expect.poll(async () => (await measureAgentSkeleton()).artworkHeight).toBeLessThan(0.45);
  await expect.poll(async () => (await measureAgentSkeleton()).fitsWidth).toBe(true);
  if (process.env.SHOT_DIR) await canvas.screenshot({ path: `${process.env.SHOT_DIR}/connection-agent-phone.png` });
  await page.setViewportSize({ width: 320, height: 1200 });
  await expect(starter).toHaveCount(1);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('button', { name: /^Git status:/u }).click();
  const branchPanel = page.getByRole('region', { name: 'Changed files' });
  const branches = branchPanel.getByRole('tab', { name: 'Branches', exact: true });
  try {
    await expect(branches).toBeDisabled();
    await expect(branches).toHaveAttribute('aria-busy', 'true');
    await expect(branches.locator('.git-tab-skeleton')).toHaveCount(1);
    await expect(branchPanel.locator('.progress-border, .update-progress-ring')).toHaveCount(0);
    await expect(page.locator('.progress-loading:has(> .update-progress-ring)')).toHaveCount(0);

    await page.emulateMedia({ reducedMotion: 'reduce' });
    expect(await connection.evaluate(element => element.getAnimations({ subtree: true }).length)).toBe(0);
    expect(await branchPanel.evaluate(element => element.getAnimations({ subtree: true }).length)).toBe(0);
  } finally {
    // release repository choices during failed assertions too
    branchesGate.release();
  }
  await expect(branches.locator(':scope > .update-progress-ring')).toHaveCount(0);
  await expect(connection).toBeVisible();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await seedPaneSize(page, 'agent-1');
  await pushBytes(page, 'agent-1', 'Cached agent output\r\n');
  await expect(connection).toBeHidden();
  // measure cached bars against the actual xterm grid rather than the generic transcript
  const measureGrid = () => canvas.evaluate(element => {
    const screen = element.querySelector('.xterm-screen')!.getBoundingClientRect();
    return { x: screen.x, y: screen.y, width: screen.width / Number((element as HTMLElement).dataset.cols), height: screen.height / Number((element as HTMLElement).dataset.rows) };
  });
  // check that loading preserves positions and widths without copying output text
  const expectCachedShape = async (grid: Awaited<ReturnType<typeof measureGrid>>, runs: number[][]) => {
    await expect(agentSkeleton).toHaveClass(/\boutput-skeleton-cached\b/u);
    await expect(agentSkeleton).toHaveText('');
    const bars = agentSkeleton.locator('.skeleton');
    await expect(bars).toHaveCount(runs.length);
    // compare each run in terminal cell coordinates
    for (const [index, [row, column, width]] of runs.entries()) {
      const bar = (await bars.nth(index).boundingBox())!;
      expect(bar.x - grid.x).toBeCloseTo(column! * grid.width, 0);
      expect(bar.width).toBeCloseTo(width! * grid.width, 0);
      expect(bar.y + bar.height / 2 - grid.y).toBeCloseTo((row! + 0.5) * grid.height, 0);
    }
  };
  // cache the live viewport, including indentation, a blank row and wide glyphs
  await pushBytes(page, 'agent-1', '\x1b[H\x1b[2J  lead\r\n\r\n    界界  abc\r\n');
  await expect(canvas.locator('.terminal-selection-surface')).toContainText('界界');
  const liveGrid = await measureGrid();
  const connects = await paneConnectCount(page, 'agent-1');
  await dropPane(page, 'agent-1');
  await expect.poll(() => paneConnectCount(page, 'agent-1')).toBeGreaterThan(connects);
  await expect(connection).toBeVisible();
  await expect(connection).toContainText('Reconnecting…');
  await expectCachedShape(liveGrid, [[0, 2, 4], [2, 4, 4], [2, 10, 3]]);
  await expect(connection.locator('.progress-border, .update-progress-ring')).toHaveCount(0);
  await seedPaneSize(page, 'agent-1');
  await pushBytes(page, 'agent-1', '   Fresh agent output\r\n');
  await expect(connection).toBeHidden();
  await expect(canvas.locator('.terminal-selection-surface')).toContainText('Fresh agent output');
  const freshGrid = await measureGrid();
  // a reload reuses the latest geometry before the replacement pane sends bytes
  await page.reload();
  await expect(connection).toBeVisible();
  await expect(connection).toContainText('Connecting');
  await expectCachedShape(freshGrid, [[0, 3, 18]]);
  // enforce anonymous numeric storage as well as anonymous rendered bars
  const savedShape = await page.evaluate(() => {
    const entries: Array<[string, [number, number, number[][]]]> = JSON.parse(sessionStorage.getItem('rac.agent-output-shapes.v1') ?? '[]');
    // inspect only this agent's persisted geometry
    return entries.find(([key]) => key === 'agent-1')?.[1];
  });
  expect(savedShape).toEqual([expect.any(Number), expect.any(Number), [[0, 3, 18]]]);
  // bound the cell dimensions while the exact run assertion bounds every coordinate
  expect(savedShape?.slice(0, 2).every(value => typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 4)).toBe(true);
});

// match cold agent artwork to the native adapter without inventing conversation output
test('matches cold agent skeletons to their terminal adapters', async ({ page }) => {
  let agentKind: 'omx' | 'claude' | undefined = 'omx';
  await installPaneMock(page);
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    // restore one controlling browser
    if (path === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    // expose one cold terminal agent with the current adapter
    if (path === '/api/dashboard') return route.fulfill({ json: { generation: 1, agents: [{ id: 'agent-1', ...(agentKind === undefined ? {} : { kind: agentKind }), sessionId: 'socket:$1', home: '/worktrees/cora', worktreeId: 'cora', worktreeLabel: 'Cora', branch: 'feature/current', gitStatus: { files: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 }, title: 'Ready' }], projects: [] } });
    // authorize the mocked pane stream
    if (path === '/api/panes/ticket') return route.fulfill({ json: { ticket: 'log-ticket' } });
    // provide empty saved prompts
    if (path === '/api/agents/agent-1/saved-prompts') return route.fulfill({ json: { prompts: [] } });
    // disable push enrollment
    if (path === '/api/push/public-key') return route.fulfill({ json: {} });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });

  const variants = [
    { kind: 'omx' as const, starter: 'codex', promptLines: 2, welcome: 1, logo: 0 },
    { kind: 'claude' as const, starter: 'claude', promptLines: 1, welcome: 1, logo: 1 },
    { kind: undefined, starter: 'generic', promptLines: 2, welcome: 0, logo: 0 }
  ];
  // reload one empty pane per adapter so retained output cannot mask its starter
  for (const variant of variants) {
    agentKind = variant.kind;
    await page.goto('/');
    const skeleton = page.locator('.agent-output .output-skeleton-agent');
    await expect(skeleton).toBeVisible();
    const group = skeleton.locator(':scope > .output-skeleton-group');
    await expect(group).toHaveCount(1);
    await expect(group).toHaveAttribute('data-agent-starter', variant.starter);
    await expect(group.locator('.output-skeleton-welcome')).toHaveCount(variant.welcome);
    await expect(group.locator('.output-skeleton-logo')).toHaveCount(variant.logo);
    // keep exactly one prompt with the expected marker and optional hint
    const prompt = group.locator(':scope > .output-skeleton-prompt');
    await expect(prompt).toHaveCount(1);
    await expect(prompt.locator(':scope > .output-skeleton-line')).toHaveCount(variant.promptLines);
    await expect(group.locator('.output-skeleton-paragraph, .output-skeleton-tool')).toHaveCount(0);
    // capture the native claude welcome for visual comparison when requested
    if (variant.kind === 'claude' && process.env.SHOT_DIR) await page.locator('.agent-output .log-canvas').screenshot({ path: `${process.env.SHOT_DIR}/connection-agent-claude.png` });
  }
});

// distinguish cleanup skeletons from the user-confirmed cleanup mutation
test('uses skeleton rows for cleanup reads and working motion only for cleanup submission', async ({ page }) => {
  const initialReadGate = createGate();
  const cachedReadGate = createGate();
  const submissionGate = createGate();
  let cleanupReads = 0;
  let cleanupSubmissions = 0;
  const targets = [{ id: 'agent-1', kind: 'stale-agent', label: 'Stale Codex agent', detail: 'old-agent at /worktrees/removed' }];
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    // restore one controlling browser
    if (path === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    // expose one pending cleanup target
    if (path === '/api/dashboard') return route.fulfill({ json: { generation: 1, cleanupPending: 1, agents: [], projects: [] } });
    // hold each cleanup read independently
    if (path === '/api/cleanup' && request.method() === 'GET') {
      cleanupReads += 1;
      await (cleanupReads === 1 ? initialReadGate.promise : cachedReadGate.promise);
      return route.fulfill({ json: { targets } });
    }
    // hold the explicit cleanup action
    if (path === '/api/cleanup' && request.method() === 'POST') {
      cleanupSubmissions += 1;
      await submissionGate.promise;
      return route.fulfill({ json: { targets: [] } });
    }
    // disable push enrollment
    if (path === '/api/push/public-key') return route.fulfill({ json: {} });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });

  await page.goto('/');
  const more = page.getByRole('button', { name: 'More options' });
  const cleanupTrigger = page.locator('.place-menu').getByRole('button', { name: 'Cleanup', exact: true });
  await more.click();
  await cleanupTrigger.click();
  const dialog = page.getByRole('dialog', { name: 'Cleanup', exact: true });
  try {
    await expect(dialog.getByRole('status', { name: 'Loading cleanup targets' })).toBeVisible();
    await expect(dialog.locator('.cleanup-skeleton')).toHaveCount(3);
    await expect(dialog.getByRole('checkbox')).toHaveCount(0);
    await expect(dialog.locator('.progress-border')).toHaveCount(0);
    await expect(dialog.locator('.cleanup-actions button')).toBeDisabled();
    // keep the loading state visible after a backdrop click
    await dialog.click({ position: { x: 4, y: 4 } });
    await expect(dialog.getByRole('status', { name: 'Loading cleanup targets' })).toBeVisible();
    // capture the held cleanup read on demand
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/cleanup-desktop.png` });
  } finally {
    // release the initial read during failed assertions too
    initialReadGate.release();
  }
  await expect(dialog.getByRole('checkbox', { name: /Stale Codex agent/u })).toBeVisible();

  await dialog.getByRole('button', { name: 'Close cleanup' }).click();
  await more.click();
  await cleanupTrigger.click();
  try {
    await expect.poll(() => cleanupReads).toBe(2);
    await expect(dialog.getByRole('status', { name: 'Loading cleanup targets' })).toBeVisible();
    await expect(dialog.locator('.cleanup-skeleton')).toHaveCount(3);
    await expect(dialog.getByText('Stale Codex agent')).toHaveCount(0);
    await expect(dialog.getByRole('checkbox')).toHaveCount(0);
    await expect(dialog.locator('.progress-border')).toHaveCount(0);
  } finally {
    // release the cached-list read during failed assertions too
    cachedReadGate.release();
  }

  await dialog.getByRole('button', { name: 'Cleanup', exact: true }).click();
  const footerProgress = dialog.getByRole('button', { name: 'Working…', exact: true });
  try {
    await expect.poll(() => cleanupSubmissions).toBe(1);
    // keep the working state visible after a backdrop click
    await dialog.click({ position: { x: 4, y: 4 } });
    await expectProgressBorder(footerProgress, 'red', 'working');
    await expectBreathingProgressBorder(footerProgress, 'working');
    expect(await activeProgressAnimations(footerProgress)).toBe(0);
    // keep the mutation feedback moving until the held request settles
    await page.emulateMedia({ reducedMotion: 'reduce' });
    expect(await activeProgressAnimations(footerProgress)).toBe(0);
  } finally {
    // release the mutation during failed assertions too
    submissionGate.release();
  }
  await expect(dialog).toHaveCount(0);
});

// distinguish note list skeletons from explicit note creation
test('uses a toolbar skeleton for note reads and working motion for note creation', async ({ page }) => {
  const readGate = createGate();
  const creationGate = createGate();
  let noteReads = 0;
  let noteCreations = 0;
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    // restore one controlling browser
    if (path === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    // expose one worktree with persistent notes
    if (path === '/api/dashboard') return route.fulfill({ json: { generation: 1, agents: [{ id: 'agent-1', sessionId: 'socket:$1', home: '/worktrees/cora', worktreeId: 'cora', worktreeLabel: 'Cora', title: 'Ready' }], projects: [] } });
    // authorize the mocked agent stream
    if (path === '/api/panes/ticket') return route.fulfill({ json: { ticket: 'log-ticket' } });
    // provide empty saved prompts
    if (path === '/api/agents/agent-1/saved-prompts') return route.fulfill({ json: { prompts: [] } });
    // hold the foreground note read
    if (path === '/api/worktrees/cora/notes' && request.method() === 'GET') {
      noteReads += 1;
      await readGate.promise;
      return route.fulfill({ json: { notes: [] } });
    }
    // hold the explicit create action
    if (path === '/api/worktrees/cora/notes' && request.method() === 'POST') {
      noteCreations += 1;
      await creationGate.promise;
      return route.fulfill({ status: 201, json: { id: 'note-1', text: '' } });
    }
    // disable push enrollment
    if (path === '/api/push/public-key') return route.fulfill({ json: {} });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });

  await page.goto('/');
  const notes = page.locator('.notes-toggle');
  try {
    await expect.poll(() => noteReads).toBe(1);
    await expect(notes).toHaveClass(/notes-read-loading/u);
    await expect(notes.locator('.notes-button-skeleton')).toHaveCount(1);
    await expect(notes.locator('.update-progress-ring')).toHaveCount(0);
    await expect(notes).not.toHaveClass(/progress-border/u);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    expect(await notes.evaluate(element => element.getAnimations({ subtree: true }).length)).toBe(0);
    // capture the reduced-motion note skeleton on demand
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/notes-reduced-motion.png` });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
  } finally {
    // release the note read during failed assertions too
    readGate.release();
  }
  await expect(notes).not.toHaveAttribute('aria-busy');

  await notes.click();
  await page.getByRole('button', { name: '+ New note', exact: true }).click();
  try {
    await expect.poll(() => noteCreations).toBe(1);
    await expect(notes).not.toHaveClass(/(?:^|\s)progress-(?:icon|status)-button(?:\s|$)/u);
    await expectProgressBorder(notes, 'blue', 'working');
    await expectBreathingProgressBorder(notes, 'working');
    await page.setViewportSize({ width: 390, height: 844 });
    const phoneGeometry = await notes.boundingBox();
    await expectProgressBorder(notes, 'blue', 'working');
    await expectBreathingProgressBorder(notes, 'working');
    expect(await notes.boundingBox()).toEqual(phoneGeometry);
  } finally {
    // release note creation during failed assertions too
    creationGate.release();
  }
  await expect(page.getByRole('dialog', { name: 'Note', exact: true })).toBeVisible();
  await expect(notes).not.toHaveAttribute('aria-busy');
});

// keep the blue pending border painted before the real document reload begins
test('paints reload progress before navigating to the fresh client', async ({ page }) => {
  const fixture: RestartFixture = {
    status: { pending: false, targets: [], effective: 'known', restartAvailable: true },
    restartRequests: 0
  };
  let navigations = 0;
  page.on('framenavigated', frame => {
    // count only document navigation
    if (frame === page.mainFrame()) navigations += 1;
  });
  await mountRestartFixture(page, fixture, async route => route.fulfill({ status: 500, json: { error: 'unexpected restart' } }));
  const initialNavigations = navigations;
  await page.route('**/api/ui-version', route => route.fulfill({ json: { version: '/assets/index-new.js' } }));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));

  const notification = page.getByRole('status', { name: 'UI update available' });
  const reload = notification.getByRole('button', { name: 'Reload UI' });
  await expect(reload).toBeVisible();
  await expect(reload).toHaveAttribute('aria-busy', 'false');
  await expect(reload.locator(':scope > .update-progress-ring')).toHaveCount(0);
  await expect(reload.locator('.spinner')).toHaveCount(0);
  // compare the action with the current theme rather than one fixed palette
  const expectedBlue = await reload.evaluate(element => getComputedStyle(element).getPropertyValue('--blue').trim());

  type ReloadPaint = {
    busy: string | null;
    disabled: boolean;
    kind: 'loading' | 'working';
    progress: string;
    activeProgressAnimations: number;
    borderPainted: boolean;
    parentAnimations: number;
    parentTransform: string;
    ringVisible: boolean;
    spinnerPainted: boolean;
  };
  let painted: ReloadPaint | undefined;
  await page.exposeFunction('reportReloadPaint', (snapshot: ReloadPaint) => { painted = snapshot; });
  await reload.evaluate((button: HTMLButtonElement) => {
    const observer = new MutationObserver(() => {
      // report only the committed pending state
      if (button.getAttribute('aria-busy') !== 'true') return;
      observer.disconnect();
      window.requestAnimationFrame(() => {
        const ring = button.querySelector<HTMLElement>(':scope > .update-progress-ring');
        // identify a missing pending indicator before reading its rendered state
        if (ring === null) throw new Error('pending reload button has no progress border');
        const style = getComputedStyle(button);
        const bounds = ring.getBoundingClientRect();
        const borderOpacity = Number.parseFloat(getComputedStyle(ring, '::before').opacity);
        void (window as unknown as { reportReloadPaint: (snapshot: ReloadPaint) => Promise<void> }).reportReloadPaint({
          busy: button.getAttribute('aria-busy'),
          disabled: button.disabled,
          kind: button.classList.contains('progress-loading') ? 'loading' : 'working',
          progress: style.getPropertyValue('--progress-ring-color').trim(),
          activeProgressAnimations: button.getAnimations({ subtree: true }).filter(animation => animation instanceof CSSAnimation && animation.animationName.startsWith('progress-') && (animation.playState === 'running' || animation.pending)).length,
          borderPainted: borderOpacity >= 0.35 && borderOpacity <= 1,
          parentAnimations: button.getAnimations().length,
          parentTransform: style.transform,
          ringVisible: bounds.width > 0 && bounds.height > 0 && getComputedStyle(ring).visibility === 'visible',
          spinnerPainted: getComputedStyle(ring, '::after').transform !== 'none'
        });
      });
    });
    observer.observe(button, { attributes: true, childList: true, subtree: true });
  });

  const click = reload.click({ noWaitAfter: true });
  await expect.poll(() => painted).toEqual({
    busy: 'true',
    disabled: true,
    kind: 'loading',
    progress: expectedBlue,
    activeProgressAnimations: 0,
    borderPainted: true,
    parentAnimations: 0,
    parentTransform: 'none',
    ringVisible: true,
    spinnerPainted: true
  });
  await expect.poll(() => navigations).toBeGreaterThan(initialNavigations);
  await click;
  expect(fixture.restartRequests).toBe(0);
});

// keep restart progress in the fullscreen handoff until durable status settles
test('keeps restart progress fullscreen until the operation settles', async ({ page }) => {
  const restartGate = createGate();
  const fixture: RestartFixture = {
    status: { pending: true, targets: ['rac'], effective: 'known', restartAvailable: true },
    restartRequests: 0
  };
  // hold the mutation before publishing the queued operation
  await mountRestartFixture(page, fixture, async route => {
    await restartGate.promise;
    fixture.status = { pending: true, targets: ['rac'], effective: 'known', restartAvailable: true, operation: { id: 'restart-1', state: 'queued', phase: 'Waiting for the host applier' } };
    await route.fulfill({ json: fixture.status });
  });

  const notice = page.getByRole('status', { name: 'Restart pending' });
  const restart = notice.getByRole('button', { name: 'Restart', exact: true });
  await expect(restart).toBeEnabled();
  await expect(restart.locator('.update-progress-ring')).toHaveCount(0);

  const loader = page.getByRole('alert', { name: 'Preparing restart', exact: true });
  const card = loader.locator(':scope > .fullscreen-card');
  let queuedStatusRead: Promise<unknown> | undefined;
  try {
    await restart.click();
    await expect.poll(() => fixture.restartRequests).toBe(1);
    await expect(loader).toBeVisible();
    await expect(notice).toHaveCount(0);
    await expectProgressBorder(card, 'mauve');
    await expectBreathingProgressBorder(card);
    queuedStatusRead = page.waitForResponse(async response => new URL(response.url()).pathname === '/api/settings/status' && response.request().method() === 'GET' && (await response.json() as RestartStatus).operation?.state === 'queued');
  } finally {
    // release the mocked restart during failed assertions too
    restartGate.release();
  }
  await queuedStatusRead;
  // keep the same painted progress card through the next user-facing step
  fixture.status = { pending: true, targets: ['rac'], effective: 'known', restartAvailable: true, operation: { id: 'restart-1', state: 'running', phase: 'claimed' } };
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  const checking = page.getByRole('alert', { name: 'Checking saved settings', exact: true });
  await expectProgressBorder(checking.locator(':scope > .fullscreen-card'), 'mauve');

  fixture.status = { pending: false, targets: [], effective: 'known', restartAvailable: true, operation: { id: 'restart-1', state: 'complete' } };
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(loader).toHaveCount(0);
  await expect(page.locator('.fullscreen-loader .update-progress-ring')).toHaveCount(0);
});

// keep a failed retry inside the reduced-motion fullscreen handoff
test('shows a reduced-motion fullscreen retry spinner and stops it after failure', async ({ page }) => {
  const restartGate = createGate();
  const fixture: RestartFixture = {
    status: { pending: true, targets: ['rac'], effective: 'known', restartAvailable: true, operation: { id: 'restart-1', state: 'failed', error: 'First restart failed.' } },
    restartRequests: 0
  };
  await page.emulateMedia({ reducedMotion: 'reduce' });
  // hold the retry before returning its second failure
  await mountRestartFixture(page, fixture, async route => {
    await restartGate.promise;
    await route.fulfill({ status: 409, json: { error: 'Retry rejected by fixture.' } });
  });

  const notice = page.getByRole('alert', { name: 'Restart failed', exact: true });
  const retry = notice.getByRole('button', { name: 'Retry restart', exact: true });
  await expect(retry).toBeEnabled();
  await expect(retry.locator('.update-progress-ring')).toHaveCount(0);

  const loader = page.getByRole('alert', { name: 'Preparing restart', exact: true });
  const card = loader.locator(':scope > .fullscreen-card');
  try {
    await retry.click();
    await expect.poll(() => fixture.restartRequests).toBe(1);
    await expect(loader).toBeVisible();
    await expect(notice).toHaveCount(0);
    await expectReducedMotionProgress(card, 'mauve');

    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => { document.documentElement.dataset.motion = 'reduced'; });
    await expectReducedMotionProgress(card, 'mauve');
    await page.evaluate(() => { delete document.documentElement.dataset.motion; });
    await expectProgressBorder(card, 'mauve');
    await expectBreathingProgressBorder(card);
  } finally {
    // release the mocked retry during failed assertions too
    restartGate.release();
  }
  await expect(loader).toHaveCount(0);
  await expect(retry).toBeEnabled();
  await expect(retry).not.toHaveAttribute('aria-busy');
  await expect(retry.locator('.update-progress-ring')).toHaveCount(0);
  await expect(notice).toContainText('Review them before retrying.');
});
