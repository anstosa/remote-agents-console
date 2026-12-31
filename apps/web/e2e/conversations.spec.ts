import { expect, test, type Locator, type Page } from '@playwright/test';

const currentId = 'aaaaaaaa-2222-4333-8444-555555555555';
const now = Date.now();
type ConversationRow = {
  kind: 'claude' | 'codex';
  id: string;
  name: string;
  automatic?: boolean;
  lastActiveAt: number;
  directory: string;
  worktreeId?: string;
  consoleNamed: boolean;
  reviewRun: boolean;
  current: boolean;
};

// keep ordinary history in the active cwd while automatic rows exercise expansion
const baseRows: ConversationRow[] = Array.from({ length: 7 }, (_, index) => ({
  kind: 'claude',
  id: index === 0 ? currentId : `${index}bbbbbbb-2222-4333-8444-555555555555`,
  name: index === 0 ? 'Diagnose the shell' : `Historical conversation ${index}`,
  automatic: index >= 2,
  lastActiveAt: now - (index + 1) * 3_600_000,
  directory: '/worktrees/cora',
  worktreeId: 'cora',
  consoleNamed: index < 2,
  reviewRun: false,
  current: index === 0,
}));
const reviewRow: ConversationRow = {
  kind: 'claude',
  id: '99999999-2222-4333-8444-555555555555',
  name: 'Tour repository layout',
  automatic: false,
  lastActiveAt: now - 30_000,
  directory: '/worktrees/cora',
  worktreeId: 'cora',
  consoleNamed: true,
  reviewRun: true,
  current: false,
};

type ConversationMockOptions = {
  rows?: ConversationRow[];
  readGate?: Promise<void>;
  readFailures?: number;
  renameError?: string | (() => string | undefined);
  onName?: (body: unknown) => void;
  switchGate?: Promise<void>;
  switchError?: string;
  onSwitch?: (worktreeId: string, body: unknown) => void;
  onRead?: (url: URL) => void;
  onRemove?: (path: string) => void;
  extraAgents?: Array<{ id: string; sessionId: string; home: string; worktreeId: string; worktreeLabel: string; worktreeOrder: number; title: string }>;
};

// mock the live-agent bootstrap and conversation resource
async function mockConsole(page: Page, options: ConversationMockOptions = {}) {
  let rows = options.rows ?? [...baseRows, reviewRow];
  let reads = 0;
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    // submit the current conversation rename
    if (url.pathname === '/api/agents/agent-1/conversations/name' && request.method() === 'POST') {
      const body = request.postDataJSON() as { name: string };
      options.onName?.(body);
      const renameError = typeof options.renameError === 'function' ? options.renameError() : options.renameError;
      // reject only the attempts selected by this scenario
      if (renameError !== undefined) return route.fulfill({ status: 409, json: { error: renameError } });
      rows = rows.some(row => row.current)
        ? rows.map(row => row.current ? { ...row, name: body.name, consoleNamed: true } : row)
        : [{ ...baseRows[0]!, name: body.name, consoleNamed: true }];
      return route.fulfill({ status: 201, json: { conversation: rows.find(row => row.current) } });
    }
    // expose accidental historical resume requests
    const switchMatch = url.pathname.match(/^\/api\/worktrees\/([^/]+)\/conversations\/switch$/u);
    if (switchMatch !== null && request.method() === 'POST') {
      options.onSwitch?.(switchMatch[1]!, request.postDataJSON());
      await options.switchGate;
      if (options.switchError !== undefined) return route.fulfill({ status: 409, json: { error: options.switchError } });
      return route.fulfill({ status: 201, json: { agentId: `resumed-${switchMatch[1]}` } });
    }
    // forget one console record; the row stays listed, no longer console-named
    const removeMatch = url.pathname.match(/^\/api\/worktrees\/cora\/conversations\/([^/]+)\/([^/]+)$/u);
    if (removeMatch !== null && request.method() === 'DELETE') {
      options.onRemove?.(url.pathname);
      rows = rows.map(row => row.kind === removeMatch[1] && row.id === removeMatch[2] ? { ...row, consoleNamed: false } : row);
      return route.fulfill({ status: 204 });
    }
    // restore one controlling browser
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    // expose one current conversation
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, adapters: { claude: { launchable: true }, codex: { launchable: false } }, agents: [{ id: 'agent-1', sessionId: 'socket:$1', home: '/worktrees/cora', worktreeId: 'cora', worktreeLabel: 'Cora', worktreeOrder: 0, title: 'Ready' }, ...(options.extraAgents ?? [])], projects: [] } });
    // provide agent bootstrap data
    if (url.pathname === '/api/panes/ticket') return route.fulfill({ json: { ticket: 'log-ticket' } });
    if (url.pathname === '/api/agents/agent-1/saved-prompts') return route.fulfill({ json: { prompts: [] } });
    if (url.pathname === '/api/agents/agent-1/prompt-history') return route.fulfill({ json: { prompts: [] } });
    if (url.pathname === '/api/worktrees/cora/notes' && request.method() === 'GET') return route.fulfill({ json: { notes: [] } });
    // hold the initial list when a loading assertion needs it
    if (url.pathname === '/api/worktrees/cora/conversations' && request.method() === 'GET') {
      options.onRead?.(url);
      // require one global catalog read with the current-agent context
      if (url.searchParams.get('scope') !== 'all' || url.searchParams.get('agentId') !== 'agent-1') return route.fulfill({ status: 400, json: { error: 'invalid conversation scope' } });
      reads += 1;
      await options.readGate;
      if (reads <= (options.readFailures ?? 0)) return route.fulfill({ status: 503, json: { error: 'conversation list unavailable' } });
      return route.fulfill({ json: { conversations: rows, canResume: true } });
    }
    if (url.pathname === '/api/push/public-key') return route.fulfill({ json: {} });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
}

// require one rendered element box
function requireBounds(bounds: { x: number; y: number; width: number; height: number } | null, label: string): asserts bounds is { x: number; y: number; width: number; height: number } {
  expect(bounds, `${label} bounds`).not.toBeNull();
  if (bounds === null) throw new Error(`${label} bounds unavailable`);
}

// measure one rendered conversation list without assuming fixed css pixels
async function conversationListGeometry(list: Locator) {
  return await list.evaluate(element => {
    const row = element.querySelector<HTMLElement>('.conversation-row');
    const grid = element.querySelector<HTMLElement>('.conversation-rows');
    // require one rendered row grid
    if (row === null || grid === null) throw new Error('conversation rows missing');
    return {
      rowCount: grid.children.length,
      rowHeight: row.getBoundingClientRect().height,
      rowGap: Number.parseFloat(window.getComputedStyle(grid).rowGap),
      listHeight: element.getBoundingClientRect().height,
      scrolls: element.scrollHeight > element.clientHeight,
    };
  });
}

// require one valid current-row title group with an adjacent compact edit action
async function expectCurrentTitleEdit(row: Locator, title: string) {
  const presentation = row.locator(':scope > .conversation-choice');
  await expect(presentation).toHaveJSProperty('tagName', 'DIV');
  const titleGroup = presentation.locator('.conversation-title');
  const strong = titleGroup.locator(':scope > strong');
  const edit = titleGroup.locator(':scope > strong + .conversation-edit');
  await expect(strong).toHaveText(title);
  await expect(edit).toBeVisible();
  await expect(edit).toHaveCSS('background-image', 'none');
  await expect(edit).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(edit).toHaveCSS('box-shadow', 'none');
  await expect(presentation.locator('button button')).toHaveCount(0);
  const titleBounds = await strong.boundingBox();
  const editBounds = await edit.boundingBox();
  requireBounds(titleBounds, 'conversation title');
  requireBounds(editBounds, 'conversation edit');
  const gap = editBounds.x - titleBounds.x - titleBounds.width;
  expect(gap).toBeGreaterThanOrEqual(0);
  expect(gap).toBeLessThanOrEqual(8);
  expect(Math.abs(editBounds.y + editBounds.height / 2 - titleBounds.y - titleBounds.height / 2)).toBeLessThan(2);
  expect(editBounds.width).toBeLessThanOrEqual(24);
}

// preserve the opposing-bubble glyph in both toolbar layouts
for (const viewport of [{ width: 900, height: 780 }, { width: 390, height: 844 }]) {
  test(`shows the opposing conversation bubbles at ${viewport.width}px`, async ({ page }) => {
    await mockConsole(page);
    await page.setViewportSize(viewport);
    await page.goto('/');
    const control = page.getByRole('button', { name: /^Conversations/u });
    const icon = control.locator('svg');
    await expect(icon).toBeVisible();
    await expect(icon).toHaveCSS('fill', 'none');
    await expect(icon.locator('path')).toHaveCount(2);
    const controlBounds = await control.boundingBox();
    const iconBounds = await icon.boundingBox();
    requireBounds(controlBounds, 'conversations control');
    requireBounds(iconBounds, 'conversations icon');
    expect(Math.abs(iconBounds.x + iconBounds.width / 2 - controlBounds.x - controlBounds.width / 2)).toBeLessThan(0.5);
    expect(Math.abs(iconBounds.y + iconBounds.height / 2 - controlBounds.y - controlBounds.height / 2)).toBeLessThan(0.5);
  });
}

// keep the edit glyph attached to the current title at desktop and phone widths
for (const viewport of [{ label: 'desktop', width: 900, height: 780 }, { label: 'phone', width: 390, height: 780 }]) {
  test(`places current Edit immediately after the title on ${viewport.label}`, async ({ page }) => {
    await mockConsole(page);
    await page.setViewportSize(viewport);
    await page.goto('/');
    await page.getByRole('button', { name: /^Conversations/u }).click();
    await expectCurrentTitleEdit(page.locator('.conversations-menu .conversation-row.current'), 'Diagnose the shell');
  });
}

// truncate a long current title without displacing its edit action
test('keeps Edit visible beside a truncated current title', async ({ page }) => {
  const title = 'A very long generated conversation title that must truncate before the edit glyph on a narrow phone';
  await mockConsole(page, { rows: [{ ...baseRows[0]!, name: title }, baseRows[1]!] });
  await page.setViewportSize({ width: 390, height: 780 });
  await page.goto('/');
  await page.getByRole('button', { name: /^Conversations/u }).click();
  const current = page.locator('.conversations-menu .conversation-row.current');
  await expectCurrentTitleEdit(current, title);
  const renderedTitle = current.locator('.conversation-title > strong');
  await expect(renderedTitle).toHaveCSS('text-overflow', 'ellipsis');
  expect(await renderedTitle.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
});

// the current presentation never invokes the historical resume action
test('does not resume when the current conversation presentation is clicked', async ({ page }) => {
  const switches: Array<{ worktreeId: string; body: unknown }> = [];
  await mockConsole(page, { onSwitch: (worktreeId, body) => switches.push({ worktreeId, body }) });
  await page.goto('/');
  await page.getByRole('button', { name: /^Conversations/u }).click();
  const flyout = page.locator('.conversations-menu');
  await flyout.locator('.conversation-row.current > .conversation-choice').click({ position: { x: 8, y: 8 } });
  await page.waitForTimeout(50);
  expect(switches).toEqual([]);
  await expect(flyout).toBeVisible();
});

// load the authorized global catalog once before applying either client-side scope
test('loads the global catalog once and switches scopes in memory', async ({ page }) => {
  const reads: string[] = [];
  await mockConsole(page, { onRead: url => reads.push(url.search) });
  await page.goto('/');
  await page.getByRole('button', { name: /^Conversations/u }).click();
  const flyout = page.locator('.conversations-menu');
  await expect(flyout.locator('.conversation-row')).toHaveCount(2);
  await expect.poll(() => reads).toHaveLength(1);
  const query = new URLSearchParams(reads[0]!);
  expect(query.get('scope')).toBe('all');
  expect(query.get('agentId')).toBe('agent-1');
  await flyout.getByRole('button', { name: 'all', exact: true }).click();
  await flyout.getByRole('button', { name: 'cwd', exact: true }).click();
  expect(reads).toHaveLength(1);
});

// lock the flyout-first loading contract and collapsed footer
test('opens immediately with console-named rows and expands into the 4.5-row list', async ({ page }) => {
  let releaseConversations!: () => void;
  const conversationsReleased = new Promise<void>(resolve => {
    releaseConversations = resolve;
  });
  await mockConsole(page, { readGate: conversationsReleased });
  await page.setViewportSize({ width: 900, height: 780 });
  await page.goto('/');
  const control = page.getByRole('button', { name: /^Conversations/u });
  await control.click();
  const flyout = page.locator('.conversations-menu');
  try {
    await expect(flyout).toBeVisible();
    await expect(control).toHaveAttribute('aria-expanded', 'true');
    await expect(flyout.getByRole('searchbox', { name: 'Search conversations' })).toBeFocused();
    const scope = flyout.getByRole('group', { name: 'Conversation scope' });
    await expect(scope.getByRole('button', { name: 'cwd', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(scope.getByRole('button', { name: 'all', exact: true })).toHaveAttribute('aria-pressed', 'false');
    await expect(flyout.locator('.conversation-row-skeleton')).toHaveCount(5);
    await expect(flyout.getByRole('button', { name: 'Show all conversations' })).toHaveCount(0);
    await expect(page.locator('.conversations-dialog')).toHaveCount(0);
    const loadingGeometry = await conversationListGeometry(flyout.locator('.conversations-list'));
    const visibleLoadingRows = (loadingGeometry.listHeight - loadingGeometry.rowGap * 4) / loadingGeometry.rowHeight;
    expect(visibleLoadingRows).toBeGreaterThan(4.35);
    expect(visibleLoadingRows).toBeLessThan(4.75);
    // capture the held desktop loading state on demand
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/conversations-desktop.png` });
  } finally {
    // release the held read during failed assertions too
    releaseConversations();
  }

  const list = flyout.locator('.conversations-list');
  const rows = list.locator('.conversation-row');
  await expect(rows).toHaveCount(2);
  await expect(rows.locator('.conversation-cwd')).toHaveCount(0);
  await expect(rows.first()).toContainText(/\d+\s+h ago/u);
  await expect(rows.first().getByRole('button', { name: /Edit/u })).toBeEnabled();
  await expect(rows.nth(1).getByRole('button', { name: /Edit/u })).toHaveCount(0);
  const collapsedGeometry = await conversationListGeometry(list);
  expect(collapsedGeometry.listHeight).toBeCloseTo(collapsedGeometry.rowHeight * 2 + collapsedGeometry.rowGap, 0);
  expect(collapsedGeometry.scrolls).toBe(false);
  // capture the settled cwd list on demand
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/conversations-cwd.png` });
  const expand = flyout.getByRole('button', { name: 'Show all conversations' });
  await expect(expand).toHaveCSS('background-image', 'none');
  const listBounds = await list.boundingBox();
  const expandBounds = await expand.boundingBox();
  requireBounds(listBounds, 'conversation list');
  requireBounds(expandBounds, 'conversation expansion');
  expect(expandBounds.y).toBeGreaterThanOrEqual(listBounds.y + listBounds.height);
  await expand.click();
  await expect(rows).toHaveCount(8);
  await expect(rows.filter({ hasText: 'Tour repository layout' })).toHaveCount(1);
  await expect(flyout.getByRole('button', { name: 'Show fewer conversations' })).toBeVisible();
  const geometry = await conversationListGeometry(list);
  const visibleRows = (geometry.listHeight - geometry.rowGap * 4) / geometry.rowHeight;
  expect(visibleRows).toBeGreaterThan(4.35);
  expect(visibleRows).toBeLessThan(4.75);
  expect(geometry.scrolls).toBe(true);
  await flyout.getByRole('button', { name: 'Show fewer conversations' }).click();
  await expect(rows).toHaveCount(2);
});

// search every scoped row while keeping non-recorded and review rows collapsed by default
test('searches automatic and review rows beyond the console-named default list', async ({ page }) => {
  await mockConsole(page);
  await page.goto('/');
  await page.getByRole('button', { name: /^Conversations/u }).click();
  const flyout = page.locator('.conversations-menu');
  const search = flyout.getByRole('searchbox', { name: 'Search conversations' });
  const rows = flyout.locator('.conversation-row');
  await expect(rows).toHaveCount(2);
  await expect(flyout).not.toContainText('Tour repository layout');
  await search.fill('Historical conversation 3');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('Historical conversation 3');
  await search.fill('claude');
  await expect(rows).toHaveCount(8);
  await expect(rows.filter({ hasText: 'Tour repository layout' })).toHaveCount(1);
  await search.fill('tour');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('Tour repository layout');
  await search.fill('');
  await expect(rows).toHaveCount(2);
  await expect(flyout).not.toContainText('Tour repository layout');
});

// filtering a confirmed current row must not turn it into an unnamed conversation
test('does not offer current naming when a confirmed current row is filtered by search', async ({ page }) => {
  await mockConsole(page);
  await page.goto('/');
  await page.getByRole('button', { name: /^Conversations/u }).click();
  const flyout = page.locator('.conversations-menu');
  await flyout.getByRole('searchbox', { name: 'Search conversations' }).fill('Historical conversation 1');
  await expect(flyout.locator('.conversation-row strong')).toHaveText(['Historical conversation 1']);
  await expect(flyout.getByRole('button', { name: 'Name current conversation' })).toHaveCount(0);
});

// keep an existing current conversation's edit action attached to its own row
test('does not offer fallback naming when an unrecorded current row is filtered by search', async ({ page }) => {
  const current = { ...baseRows[0]!, automatic: true, consoleNamed: false };
  await mockConsole(page, { rows: [current, baseRows[1]!] });
  await page.goto('/');
  await page.getByRole('button', { name: /^Conversations/u }).click();
  const flyout = page.locator('.conversations-menu');
  await flyout.getByRole('searchbox', { name: 'Search conversations' }).fill('Historical conversation 1');
  await expect(flyout.locator('.conversation-row strong')).toHaveText(['Historical conversation 1']);
  await expect(flyout.getByRole('button', { name: 'Name current conversation' })).toHaveCount(0);
});

// reset to cwd on each open and expose directory metadata only in all scope
test('switches between cwd and all scopes while showing paths only in all', async ({ page }) => {
  const sibling = { ...baseRows[2]!, name: 'Owen investigation', automatic: false, consoleNamed: true, directory: '/worktrees/owen', worktreeId: 'owen' };
  await mockConsole(page, { rows: [baseRows[0]!, baseRows[1]!, sibling] });
  await page.goto('/');
  const control = page.getByRole('button', { name: /^Conversations/u });
  await control.click();
  const flyout = page.locator('.conversations-menu');
  const scope = flyout.getByRole('group', { name: 'Conversation scope' });
  const cwd = scope.getByRole('button', { name: 'cwd', exact: true });
  const all = scope.getByRole('button', { name: 'all', exact: true });
  const rows = flyout.locator('.conversation-row');
  await expect(cwd).toHaveAttribute('aria-pressed', 'true');
  await expect(all).toHaveAttribute('aria-pressed', 'false');
  await expect(rows).toHaveCount(2);
  await expect(flyout).not.toContainText('Owen investigation');
  await expect(rows.locator('.conversation-cwd')).toHaveCount(0);
  const cwdGeometry = await conversationListGeometry(flyout.locator('.conversations-list'));

  await all.click();
  await expect(all).toHaveAttribute('aria-pressed', 'true');
  await expect(cwd).toHaveAttribute('aria-pressed', 'false');
  await expect(rows).toHaveCount(3);
  await expect(rows.locator('.conversation-cwd')).toHaveCount(3);
  await expect(flyout).toContainText('/worktrees/cora');
  await expect(flyout).toContainText('/worktrees/owen');
  const allGeometry = await conversationListGeometry(flyout.locator('.conversations-list'));
  expect(allGeometry.rowHeight).toBeGreaterThan(cwdGeometry.rowHeight);
  // capture the path-bearing all scope on demand
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/conversations-all.png` });

  await page.keyboard.press('Escape');
  await expect(flyout).toHaveCount(0);
  await control.click();
  const reopened = page.locator('.conversations-menu');
  await expect(reopened.getByRole('button', { name: 'cwd', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(reopened.locator('.conversation-row')).toHaveCount(2);
  await expect(reopened.locator('.conversation-cwd')).toHaveCount(0);
});

// model one worktree across browser-visible and host-visible path namespaces
const bridgedCurrent = { ...baseRows[0]!, directory: '/host/cora' };
const bridgedHistorical = { ...baseRows[1]!, directory: '/host/cora' };
const bridgedForeign = { ...baseRows[2]!, name: 'Wrong worktree conversation', automatic: false, consoleNamed: true, directory: '/host/cora', worktreeId: 'owen' };
const bridgedPathCases = [
  { label: 'with a current row', rows: [bridgedCurrent, bridgedHistorical, bridgedForeign], expectedNames: ['Diagnose the shell', 'Historical conversation 1'], namingCount: 0 },
  { label: 'without a current row', rows: [bridgedHistorical, bridgedForeign], expectedNames: ['Historical conversation 1'], namingCount: 1 },
];

// exercise configured cwd identity across host path namespaces
for (const scenario of bridgedPathCases) {
  test(`keeps bridged cwd conversations ${scenario.label}`, async ({ page }) => {
    await mockConsole(page, { rows: scenario.rows });
    await page.goto('/');
    await page.getByRole('button', { name: /^Conversations/u }).click();
    const flyout = page.locator('.conversations-menu');
    const rows = flyout.locator('.conversation-row');
    const names = rows.locator('strong');
    await expect(flyout.getByRole('button', { name: 'cwd', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(names).toHaveText(scenario.expectedNames);
    await expect(rows.locator('.conversation-cwd')).toHaveCount(0);
    await expect(flyout).not.toContainText('Wrong worktree conversation');
    await flyout.getByRole('searchbox', { name: 'Search conversations' }).fill('/host/cora');
    await expect(names).toHaveText(scenario.expectedNames);
    await expect(rows.locator('.conversation-cwd')).toHaveCount(0);
    await expect(flyout.getByRole('button', { name: 'Name current conversation' })).toHaveCount(scenario.namingCount);
  });
}

// trust only the console record as rename provenance across every provider
test('shows only console-named conversations first and expands provider-only names', async ({ page }) => {
  const currentAutomatic = { ...baseRows[0]!, automatic: true, consoleNamed: false, lastActiveAt: now - 5 * 60_000 };
  const providerCustom = { ...baseRows[1]!, name: 'Provider custom title', automatic: false, consoleNamed: false, lastActiveAt: now - 20 * 60_000 };
  const olderNamed = { ...baseRows[2]!, name: 'Older console name', automatic: true, consoleNamed: true, lastActiveAt: now - 4 * 3_600_000 };
  const automatic = { ...baseRows[3]!, name: 'Automatic recent chat', automatic: true, consoleNamed: false, lastActiveAt: now - 10 * 60_000 };
  const codexUnknown: ConversationRow = { kind: 'codex', id: '0198c555-5555-7555-8555-555555555555', name: 'Codex generated title', lastActiveAt: now - 30 * 60_000, directory: '/worktrees/cora', worktreeId: 'cora', consoleNamed: false, reviewRun: false, current: false };
  const review = { ...reviewRow, name: 'Recent review run', lastActiveAt: now - 60_000 };
  await mockConsole(page, { rows: [olderNamed, automatic, currentAutomatic, review, providerCustom, codexUnknown] });
  await page.goto('/');
  await page.getByRole('button', { name: /^Conversations/u }).click();
  const flyout = page.locator('.conversations-menu');
  const names = flyout.locator('.conversation-row strong');
  await expect(names).toHaveText(['Older console name', 'Diagnose the shell']);
  const current = flyout.locator('.conversation-row.current');
  await expect(current.getByRole('button', { name: 'Edit Diagnose the shell' })).toBeEnabled();
  await expect(flyout.getByRole('button', { name: 'Name current conversation' })).toHaveCount(0);
  await flyout.getByRole('button', { name: 'Show all conversations' }).click();
  await expect(names).toHaveText(['Older console name', 'Recent review run', 'Diagnose the shell', 'Automatic recent chat', 'Provider custom title', 'Codex generated title']);
  await expect(current.getByRole('button', { name: 'Edit Diagnose the shell' })).toBeEnabled();
  await expect(flyout.getByRole('button', { name: 'Name current conversation' })).toHaveCount(0);
});

const currentStarterCases: Array<{ label: string; row: ConversationRow }> = [
  { label: 'automatic', row: { ...baseRows[0]!, name: 'Automatic current', automatic: true, consoleNamed: false } },
  { label: 'provenance-unknown Codex', row: { kind: 'codex', id: currentId, name: 'Codex current title', lastActiveAt: now - 5 * 60_000, directory: '/worktrees/cora', worktreeId: 'cora', consoleNamed: false, reviewRun: false, current: true } },
  { label: 'review', row: { ...reviewRow, name: 'Current review run', current: true } },
  { label: 'unmapped', row: { ...baseRows[0]!, name: 'Unmapped current', directory: '/gone/away', worktreeId: undefined, consoleNamed: false } },
];

// include the current row regardless of title provenance while retaining current-only editing
for (const scenario of currentStarterCases) {
  test(`keeps the ${scenario.label} current conversation in the starter list`, async ({ page }) => {
    await mockConsole(page, { rows: [scenario.row, baseRows[1]!] });
    await page.goto('/');
    await page.getByRole('button', { name: /^Conversations/u }).click();
    const flyout = page.locator('.conversations-menu');
    const rows = flyout.locator('.conversation-row');
    await expect(rows.locator('strong')).toHaveText(['Historical conversation 1', scenario.row.name]);
    await expect(rows.filter({ hasText: scenario.row.name }).getByRole('button', { name: `Edit ${scenario.row.name}` })).toBeEnabled();
    await expect(rows.filter({ hasText: 'Historical conversation 1' }).locator('.conversation-edit')).toHaveCount(0);
    await expect(flyout.getByRole('button', { name: 'Name current conversation' })).toHaveCount(0);
  });
}

// build confirmed history without changing current-row provenance
const confirmedHistory = (count: number): ConversationRow[] => Array.from({ length: count }, (_, index) => ({
  ...baseRows[index + 1]!,
  name: `Confirmed conversation ${index + 1}`,
  consoleNamed: true,
  current: false,
}));

// retain the empty and full short-list capacity boundaries
for (const confirmed of [0, 4]) {
  test(`fits ${confirmed} confirmed conversations plus the current row without scrolling`, async ({ page }) => {
    const current = { ...baseRows[0]!, automatic: true, consoleNamed: false };
    await mockConsole(page, { rows: [current, ...confirmedHistory(confirmed)] });
    await page.setViewportSize({ width: 1000, height: 900 });
    await page.goto('/');
    await page.getByRole('button', { name: /^Conversations/u }).click();
    const flyout = page.locator('.conversations-menu');
    const list = flyout.locator('.conversations-list');
    await expect(list.locator('.conversation-row')).toHaveCount(confirmed + 1);
    const geometry = await conversationListGeometry(list);
    const naturalHeight = geometry.rowHeight * geometry.rowCount + geometry.rowGap * Math.max(0, geometry.rowCount - 1);
    expect(Math.abs(geometry.listHeight - naturalHeight)).toBeLessThan(1);
    expect(geometry.scrolls).toBe(false);
    await expect(flyout.locator('.conversation-edit')).toHaveCount(1);
    await expect(flyout.getByRole('button', { name: 'Show all conversations' })).toHaveCount(0);
  });
}

// a confirmed current row occupies one renamed slot rather than adding a duplicate
test('counts a console-named current row once in starter capacity', async ({ page }) => {
  await mockConsole(page, { rows: [{ ...baseRows[0]!, consoleNamed: true }, ...confirmedHistory(3)] });
  await page.setViewportSize({ width: 1000, height: 900 });
  await page.goto('/');
  await page.getByRole('button', { name: /^Conversations/u }).click();
  const list = page.locator('.conversations-menu .conversations-list');
  await expect(list.locator('.conversation-row')).toHaveCount(4);
  await expect(list.locator('.conversation-row.current')).toHaveCount(1);
  const geometry = await conversationListGeometry(list);
  const naturalHeight = geometry.rowHeight * 4 + geometry.rowGap * 3;
  expect(Math.abs(geometry.listHeight - naturalHeight)).toBeLessThan(1);
  expect(geometry.scrolls).toBe(false);
});

// all mode retains five complete rows while directory metadata increases row height
test('fits four confirmed conversations plus the current row in all mode', async ({ page }) => {
  const current = { ...baseRows[0]!, automatic: true, consoleNamed: false };
  await mockConsole(page, { rows: [current, ...confirmedHistory(4)] });
  await page.setViewportSize({ width: 1000, height: 900 });
  await page.goto('/');
  await page.getByRole('button', { name: /^Conversations/u }).click();
  const flyout = page.locator('.conversations-menu');
  const list = flyout.locator('.conversations-list');
  const cwdGeometry = await conversationListGeometry(list);
  await flyout.getByRole('button', { name: 'all', exact: true }).click();
  await expect(list.locator('.conversation-row')).toHaveCount(5);
  const allGeometry = await conversationListGeometry(list);
  const naturalHeight = allGeometry.rowHeight * 5 + allGeometry.rowGap * 4;
  expect(allGeometry.rowHeight).toBeGreaterThan(cwdGeometry.rowHeight);
  expect(Math.abs(allGeometry.listHeight - naturalHeight)).toBeLessThan(1);
  expect(allGeometry.scrolls).toBe(false);
});

// five confirmed history rows retain the clipped scroll invitation
test('caps five confirmed conversations plus the current row at four and a half rows', async ({ page }) => {
  const current = { ...baseRows[0]!, automatic: true, consoleNamed: false };
  await mockConsole(page, { rows: [current, ...confirmedHistory(5)] });
  await page.setViewportSize({ width: 1000, height: 900 });
  await page.goto('/');
  await page.getByRole('button', { name: /^Conversations/u }).click();
  const list = page.locator('.conversations-menu .conversations-list');
  await expect(list.locator('.conversation-row')).toHaveCount(6);
  const geometry = await conversationListGeometry(list);
  const visibleRows = (geometry.listHeight - geometry.rowGap * 4) / geometry.rowHeight;
  expect(visibleRows).toBeGreaterThan(4.35);
  expect(visibleRows).toBeLessThan(4.75);
  expect(geometry.scrolls).toBe(true);
});

// keep a failed list distinct from a confirmed empty list and make it retryable
test('shows only an actionable error after a failed conversation read and retries in place', async ({ page }) => {
  await mockConsole(page, { readFailures: 1 });
  await page.goto('/');
  await page.getByRole('button', { name: /^Conversations/u }).click();
  const flyout = page.locator('.conversations-menu');
  await expect(flyout.getByRole('alert')).toContainText('Unable to load conversations');
  await expect(flyout).not.toContainText('No named conversations in this folder yet.');
  await expect(flyout.locator('.conversation-row-skeleton')).toHaveCount(0);
  await expect(flyout.getByRole('button', { name: 'Name current conversation' })).toHaveCount(0);
  await expect(flyout.locator('.conversation-edit')).toHaveCount(0);
  await flyout.getByRole('button', { name: 'Retry' }).click();
  await expect(flyout.getByRole('alert')).toHaveCount(0);
  await expect(flyout.locator('.conversation-row')).toHaveCount(2);
  await expect(flyout.locator('.conversation-row.current .conversation-edit')).toBeEnabled();
  await expect(flyout.locator('.conversation-row:not(.current) .conversation-edit')).toHaveCount(0);
});

// preserve naming after a successful list confirms no current row
test('offers current conversation naming after a valid empty list', async ({ page }) => {
  await mockConsole(page, { rows: [] });
  await page.goto('/');
  await page.getByRole('button', { name: /^Conversations/u }).click();
  const flyout = page.locator('.conversations-menu');
  await expect(flyout.getByRole('alert')).toHaveCount(0);
  await expect(flyout).toContainText('No named conversations in this folder yet.');
  await expect(flyout.getByRole('button', { name: 'Name current conversation' })).toBeEnabled();
  const emptyGeometry = await flyout.locator('.conversations-list').evaluate(element => {
    const probe = document.createElement('div');
    probe.style.height = 'var(--conversation-row-height)';
    element.append(probe);
    const rowHeight = probe.getBoundingClientRect().height;
    probe.remove();
    return { listHeight: element.getBoundingClientRect().height, rowHeight };
  });
  expect(Math.abs(emptyGeometry.listHeight - emptyGeometry.rowHeight)).toBeLessThan(1);
  await flyout.getByRole('button', { name: 'all', exact: true }).click();
  await expect(flyout).toContainText('No named conversations in configured folders yet.');
});

// edit a provider-titled current row in place and promote its confirmed rename
test('keeps an unrecorded current conversation visible and promotes its confirmed rename', async ({ page }) => {
  const names: unknown[] = [];
  const currentRow = { ...baseRows[0]!, name: 'Generated current title', automatic: true, consoleNamed: false };
  await mockConsole(page, { rows: [currentRow, baseRows[1]!], onName: body => names.push(body) });
  await page.goto('/');
  await page.getByRole('button', { name: /^Conversations/u }).click();
  const flyout = page.locator('.conversations-menu');
  await expect(flyout.locator('.conversation-row strong')).toHaveText(['Historical conversation 1', 'Generated current title']);
  const current = flyout.locator('.conversation-row.current');
  await current.getByRole('button', { name: 'Edit Generated current title' }).click();
  const input = current.getByRole('textbox', { name: 'Name this conversation' });
  await expect(input).toHaveValue('Generated current title');
  await input.fill('Confirmed current name');
  await input.press('Enter');
  await expect.poll(() => names).toEqual([{ name: 'Confirmed current name' }]);
  await expect(flyout.locator('.conversation-row strong')).toHaveText(['Confirmed current name', 'Historical conversation 1']);
  await expect(flyout.getByRole('button', { name: 'Name current conversation' })).toHaveCount(0);
});

// retain an unnamed current draft after a rename mutation fails
test('keeps valid-empty naming editable after a failed rename and allows retry', async ({ page }) => {
  const names: unknown[] = [];
  let attempts = 0;
  await mockConsole(page, {
    rows: [],
    onName: body => names.push(body),
    // fail only the first rename mutation
    renameError: () => attempts++ === 0 ? 'The agent did not confirm the name.' : undefined
  });
  await page.goto('/');
  await page.getByRole('button', { name: /^Conversations/u }).click();
  const flyout = page.locator('.conversations-menu');
  await flyout.getByRole('button', { name: 'Name current conversation' }).click();
  const input = flyout.getByRole('textbox', { name: 'Name this conversation' });
  await input.fill('Recovered conversation');
  await input.press('Enter');
  await expect(flyout.getByRole('alert')).toContainText('did not confirm');
  await expect(input).toBeVisible();
  await expect(input).toHaveValue('Recovered conversation');
  await input.press('Enter');
  await expect.poll(() => names).toEqual([{ name: 'Recovered conversation' }, { name: 'Recovered conversation' }]);
  await expect(flyout.locator('.conversation-row.current')).toContainText('Recovered conversation');
  await expect(input).toHaveCount(0);
});

// rename only the current conversation in place
test('edits the current conversation inline with Escape and Enter semantics', async ({ page }) => {
  const names: unknown[] = [];
  await mockConsole(page, { onName: body => names.push(body) });
  await page.goto('/');
  await page.getByRole('button', { name: /^Conversations/u }).click();
  const flyout = page.locator('.conversations-menu');
  const current = flyout.locator('.conversation-row.current');
  await current.getByRole('button', { name: /Edit/u }).click();
  const input = current.getByRole('textbox', { name: 'Name this conversation' });
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('Diagnose the shell');
  await input.fill('Discarded rename');
  await input.press('Escape');
  await expect(input).toHaveCount(0);
  expect(names).toEqual([]);

  await current.getByRole('button', { name: /Edit/u }).click();
  await current.getByRole('textbox', { name: 'Name this conversation' }).fill('Shell diagnosis');
  await current.getByRole('textbox', { name: 'Name this conversation' }).press('Enter');
  await expect.poll(() => names).toEqual([{ name: 'Shell diagnosis' }]);
  await expect(current).toContainText('Shell diagnosis');
});

// keep rename actions icon-only while preserving stable accessible labels
test('uses check and x icons for inline rename actions', async ({ page }) => {
  const names: unknown[] = [];
  await mockConsole(page, { onName: body => names.push(body) });
  await page.goto('/');
  await page.getByRole('button', { name: /^Conversations/u }).click();
  const current = page.locator('.conversations-menu .conversation-row.current');
  await current.getByRole('button', { name: /Edit/u }).click();
  const submit = current.getByRole('button', { name: 'Name conversation' });
  const cancel = current.getByRole('button', { name: 'Cancel conversation rename' });
  await expect(submit).toHaveText('');
  await expect(cancel).toHaveText('');
  await expect(submit).toHaveCSS('background-image', 'none');
  await expect(cancel).toHaveCSS('background-image', 'none');
  await expect(submit.locator('svg')).toHaveCount(1);
  await expect(cancel.locator('svg')).toHaveCount(1);
  // capture the icon-only edit controls on demand
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/conversations-edit.png` });
  await cancel.click();
  await expect(current.getByRole('textbox', { name: 'Name this conversation' })).toHaveCount(0);

  await current.getByRole('button', { name: /Edit/u }).click();
  await current.getByRole('textbox', { name: 'Name this conversation' }).fill('Checked rename');
  await current.getByRole('button', { name: 'Name conversation' }).click();
  await expect.poll(() => names).toEqual([{ name: 'Checked rename' }]);
  await expect(current).toContainText('Checked rename');
});

// keep a rejected rename editable and explain the failure inline
test('keeps inline rename open when the agent rejects the name', async ({ page }) => {
  await mockConsole(page, { renameError: 'The agent did not confirm the name.' });
  await page.goto('/');
  await page.getByRole('button', { name: /^Conversations/u }).click();
  const flyout = page.locator('.conversations-menu');
  const current = flyout.locator('.conversation-row.current');
  await current.getByRole('button', { name: /Edit/u }).click();
  const input = current.getByRole('textbox', { name: 'Name this conversation' });
  await input.fill('Unconfirmed name');
  await input.press('Enter');
  await expect(flyout.getByRole('alert')).toContainText('did not confirm');
  await expect(input).toBeVisible();
});

// retain resume guards while presenting the current row without a resume button
test('keeps orphaned and unlaunchable history disabled while current is noninteractive', async ({ page }) => {
  const rows: ConversationRow[] = [
    baseRows[0]!,
    baseRows[1]!,
    { ...baseRows[2]!, worktreeId: undefined, directory: '/gone/away', name: 'Orphaned conversation' },
    { ...baseRows[3]!, kind: 'codex', name: 'Unlaunchable Codex conversation' },
  ];
  await mockConsole(page, { rows });
  await page.goto('/');
  await page.getByRole('button', { name: /^Conversations/u }).click();
  const flyout = page.locator('.conversations-menu');
  await flyout.getByRole('button', { name: 'all', exact: true }).click();
  await flyout.getByRole('button', { name: 'Show all conversations' }).click();
  await expectCurrentTitleEdit(flyout.locator('.conversation-row.current'), 'Diagnose the shell');
  await expect(flyout.locator('.conversation-row', { hasText: 'Historical conversation 1' }).locator('.conversation-choice')).toBeEnabled();
  await expect(flyout.locator('.conversation-row', { hasText: 'Orphaned conversation' }).locator('.conversation-choice')).toBeDisabled();
  await expect(flyout.locator('.conversation-row', { hasText: 'Unlaunchable Codex conversation' }).locator('.conversation-choice')).toBeDisabled();
  await expect(flyout.locator('.conversation-row:not(.current) .conversation-edit')).toHaveCount(0);
});

// resume one launchable historical row without opening a second surface
test('resumes a same-worktree conversation from the flyout and closes it on success', async ({ page }) => {
  const switches: Array<{ worktreeId: string; body: unknown }> = [];
  await mockConsole(page, { onSwitch: (worktreeId, body) => switches.push({ worktreeId, body }) });
  await page.goto('/');
  await page.getByRole('button', { name: /^Conversations/u }).click();
  const flyout = page.locator('.conversations-menu');
  await flyout.locator('.conversation-row', { hasText: 'Historical conversation 1' }).locator('.conversation-choice').click();
  await expect.poll(() => switches).toEqual([{ worktreeId: 'cora', body: { kind: 'claude', id: baseRows[1]!.id } }]);
  await expect(flyout).toHaveCount(0);
});

// keep native switch input reserved until a live selection is proved or recovery settles
for (const scenario of ['live', 'exited', 'missing', 'superseded', 'cross-worktree', 'superseded during attachment encoding', 'first queue entry after timeout', 'repeat Resume after queueing in recovery', 'briefly superseded during attachment encoding', 'outage during attachment encoding'] as const) {
  test(`keeps native switch ownership through ${scenario} publication`, async ({ page }) => {
    await mockConsole(page);
    await page.clock.install();
    const crossWorktree = scenario === 'cross-worktree';
    const delayedEncoding = scenario.includes('during attachment encoding');
    const outageDuringEncoding = scenario === 'outage during attachment encoding';
    const returnsDuringEncoding = outageDuringEncoding || scenario === 'briefly superseded during attachment encoding';
    const repeatResume = scenario === 'repeat Resume after queueing in recovery';
    const queueAfterTimeout = scenario === 'first queue entry after timeout' || repeatResume;
    const target = crossWorktree ? 'owen' : 'cora';
    const label = crossWorktree ? 'Owen' : 'Cora';
    const selectedAgentId = crossWorktree ? 'agent-2' : 'agent-1';
    let switches = 0;
    let staleDashboardReads = 0;
    let published = false;
    let recovered = false;
    let supersededWhileEncoding = false;
    const prompts: unknown[] = [];
    const draft = 'keep this prepared input with its selected conversation';
    const prompt = 'retain this queued follow-up';
    const attachment = { name: 'switch-kept.txt', mimeType: 'text/plain', buffer: Buffer.from('retained attachment') };
    const expectedPrompt = { prompt, attachments: [{ name: attachment.name, data: attachment.buffer.toString('base64') }] };
    // stop the real encoder after it starts reading the queued attachment
    if (delayedEncoding) await page.addInitScript(name => {
      const read = FileReader.prototype.readAsDataURL;
      FileReader.prototype.readAsDataURL = function (file) {
        // hold only the first read of the test attachment
        if (file instanceof File && file.name === name && document.documentElement.dataset.switchFileRead === undefined) {
          document.documentElement.dataset.switchFileRead = 'held';
          this.addEventListener('loadend', () => { document.documentElement.dataset.switchFileRead = 'finished'; }, { once: true });
          document.addEventListener('release-switch-attachment', () => read.call(this, file), { once: true });
          return;
        }
        read.call(this, file);
      };
    }, attachment.name);
    // the destination has no agent yet, so its input belongs to the worktree
    if (crossWorktree) await page.addInitScript(value => localStorage.setItem('remote-agent-console:prompt-draft:worktree-prompt:owen', value), draft);
    const capability = { launchable: true, program: '/bin/claude', stateSource: 'reported', turnCapture: true, conversations: true, naming: true, inlineQuestions: true, commands: false, sandbox: false };
    await page.route('**/api/agents/*/transcript*', route => route.fulfill({ json: { items: [], earlier: 0, status: { extension: [] } } }));
    await page.route('**/api/worktrees/cora/conversations?*', route => route.fulfill({ json: { conversations: baseRows.map(row => row.current ? row : { ...row, worktreeId: target }), canResume: true } }));
    await page.route('**/api/agents/*/prompt', async route => {
      prompts.push(route.request().postDataJSON());
      return route.fulfill({ status: 204 });
    });
    await page.route('**/api/dashboard', async route => {
      const conversationId = published && (!supersededWhileEncoding || outageDuringEncoding) && (!(scenario === 'superseded' || queueAfterTimeout) || recovered) ? baseRows[1]!.id : currentId;
      const selected = { id: selectedAgentId, kind: 'claude', transport: 'structured', panel: 'transcript', home: `/worktrees/${target}`, placeId: target, worktreeId: target, worktreeLabel: label, worktreeOrder: crossWorktree ? 1 : 0, title: 'Ready', attention: 'finished', conversationId, structured: { lifecycle: published && scenario === 'exited' && !recovered ? 'exited' : 'live', revision: published ? 2 : 1 }, queuedPromptCount: 0 };
      const source = { ...selected, id: 'agent-1', home: '/worktrees/cora', placeId: 'cora', worktreeId: 'cora', worktreeLabel: 'Cora', worktreeOrder: 0, conversationId: currentId };
      const agents = scenario === 'missing' && published ? [] : crossWorktree ? [source, ...(switches > 0 ? [selected] : [])] : [selected];
      // keep the conversation unchanged when only discovery is lost
      const tmuxOutage = supersededWhileEncoding && outageDuringEncoding ? { unavailableSockets: 1, since: '2026-11-18T17:00:00Z' } : undefined;
      // track any stale read that might pause the first entry before the second resume
      if (repeatResume && switches === 1) staleDashboardReads += 1;
      return route.fulfill({ json: { generation: recovered ? 5 : supersededWhileEncoding ? 4 : published ? 3 : switches > 0 ? 2 : 1, tmuxOutage, adapters: { claude: { ...capability, transport: 'structured', transports: { structured: capability } } }, agents, projects: [{ id: 'proj', label: 'Proj', available: true, worktrees: [{ id: target, label, path: `/worktrees/${target}`, available: true, pinned: true, order: 1 }] }] } });
    });
    await page.route(`**/api/worktrees/${target}/conversations/switch`, async route => {
      switches += 1;
      // publish the desired live selection only for the second receipt
      if (repeatResume && switches === 2) recovered = true;
      return route.fulfill({ status: 201, json: { agentId: selectedAgentId } });
    });
    await page.goto('/');
    await page.getByRole('button', { name: /^Conversations/u }).click();
    // cross-worktree history belongs to the all-workspaces view
    if (crossWorktree) await page.locator('.conversations-menu').getByRole('button', { name: 'all', exact: true }).click();
    const staleDashboard = page.waitForResponse(response => switches > 0 && new URL(response.url()).pathname === '/api/dashboard');
    await page.locator('.conversations-menu .conversation-row', { hasText: 'Historical conversation 1' }).locator('.conversation-choice').click();
    await (await staleDashboard).finished();
    // let the stale response commit before checking that ownership remains reserved
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.getByRole('tab', { name: `${label} — Restarting` })).toBeVisible();
    // keep the draft's durable worktree owner until the exact native selection is confirmed
    if (crossWorktree) {
      await expect(page.getByRole('region', { name: 'Workspace toolbar' }).getByRole('button', { name: 'Launch agent', exact: true })).toBeDisabled();
      expect(await page.evaluate(() => ({ worktree: localStorage.getItem('remote-agent-console:prompt-draft:worktree-prompt:owen'), agent: localStorage.getItem('remote-agent-console:prompt-draft:agent-2') }))).toEqual({ worktree: draft, agent: null });
    } else await expect(page.getByRole('button', { name: 'Agent power options' })).toBeDisabled();
    // submit held input before failure so recovery must preserve text and attachment bytes
    if (!crossWorktree) {
      const composer = page.getByRole('region', { name: 'Prompt composer' });
      await composer.locator('input[type=file]').setInputFiles(attachment);
      await composer.getByRole('textbox', { name: 'Prompt', exact: true }).fill(prompt);
      // retain only a draft and selected bytes until the timeout case creates its first queue entry
      if (!queueAfterTimeout) await composer.getByRole('button', { name: 'Queue', exact: true }).click();
      // leave a separate editable draft while the automatic batch settles
      if (scenario === 'live') await composer.getByRole('textbox', { name: 'Prompt', exact: true }).fill(draft);
    }
    published = true;
    const nextDashboard = page.waitForResponse(response => new URL(response.url()).pathname === '/api/dashboard');
    await page.clock.fastForward(5_100);
    await (await nextDashboard).finished();
    // only a live admitted matching selection completes the transfer
    if (scenario === 'live' || crossWorktree || delayedEncoding) {
      await expect(page.getByRole('tab', { name: `${label} — Prompt done` })).toBeVisible();
      // an automatic submission can still hold the mutation lock while reading files
      if (!delayedEncoding) await expect(page.getByRole('button', { name: 'Agent power options' })).toBeEnabled();
      // text transfers without submitting it on the user's behalf
      if (crossWorktree) await expect(page.getByRole('textbox', { name: 'Prompt', exact: true })).toHaveValue(draft);
      // an unchanged confirmed selection accepts the queue and restores its live composer
      if (scenario === 'live') {
        await expect.poll(() => prompts).toEqual([expectedPrompt]);
        const livePrompt = page.getByRole('textbox', { name: 'Prompt', exact: true });
        await expect(livePrompt).toHaveAttribute('data-prompt-id', selectedAgentId);
        await expect(livePrompt).toHaveValue(draft);
        return;
      }
      // publish an updated selection while the exact same agent's queue is encoding
      if (delayedEncoding) {
        await expect(page.locator('html')).toHaveAttribute('data-switch-file-read', 'held');
        supersededWhileEncoding = true;
        const superseding = page.waitForResponse('**/api/dashboard');
        await page.clock.fastForward(5_100);
        await (await superseding).finished();
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        // restore discovery before encoding ends so only the recorded pause can prevent delivery
        if (returnsDuringEncoding) {
          supersededWhileEncoding = false;
          recovered = true;
          const restored = page.waitForResponse('**/api/dashboard');
          await page.clock.fastForward(5_100);
          await (await restored).finished();
          await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
          await expect(page.locator('html')).toHaveAttribute('data-switch-file-read', 'held');
        }
        await page.evaluate(() => document.dispatchEvent(new Event('release-switch-attachment')));
        await expect(page.locator('html')).toHaveAttribute('data-switch-file-read', 'finished');
        const settled = page.waitForResponse('**/api/dashboard');
        await page.clock.fastForward(5_100);
        await (await settled).finished();
        expect(prompts).toEqual([]);
        await expect(page.locator('.toast-region').getByRole('alert').filter({ hasText: 'Unable to deliver queued prompts.' })).toHaveCount(0);

        await page.getByRole('button', { name: 'Queued prompts (1)' }).click();
        const retained = page.getByLabel('Queued prompts', { exact: true });
        await expect(retained).toContainText(prompt);
        await expect(retained).toContainText(attachment.name);
        const retry = retained.getByRole('button', { name: 'Retry queued prompts' });
        // persistent supersession also disables Retry until the intended selection returns
        if (!returnsDuringEncoding) {
          await expect(retry).toBeDisabled();
          supersededWhileEncoding = false;
          recovered = true;
          const returned = page.waitForResponse('**/api/dashboard');
          await page.clock.fastForward(5_100);
          await (await returned).finished();
        }
        await retry.click();
        await expect.poll(() => prompts).toEqual([expectedPrompt]);
        return;
      }
    } else {
      await expect(page.getByRole('tab', { name: `${label} — Restarting` })).toBeVisible();
      await page.clock.fastForward(31_000);
      await expect(page.getByRole('alert').filter({ hasText: 'Conversation switch could not be confirmed' })).toBeVisible();
      await expect(page.getByRole('tab', { name: `${label} — Restarting` })).toHaveCount(0);
      // let the timeout refresh settle before freezing polling around Queue and Resume
      if (repeatResume) {
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        await page.clock.pauseAt(await page.evaluate(() => Date.now() + 100));
      }
      const readsBeforeQueue = staleDashboardReads;
      // the paused recovery may receive its first submitted item only after the timeout
      if (queueAfterTimeout) {
        const composer = page.getByRole('region', { name: 'Prompt composer' });
        await expect(composer.getByRole('textbox', { name: 'Prompt', exact: true })).toHaveValue(prompt);
        await expect(composer.getByLabel('Selected attachments')).toContainText(attachment.name);
        await composer.getByRole('button', { name: 'Queue', exact: true }).click();
      }
      // confirm the second receipt before a stale dashboard can pause the entry
      if (repeatResume) {
        await page.getByRole('button', { name: /^Conversations/u }).click();
        const confirmed = page.waitForResponse(response => recovered && new URL(response.url()).pathname === '/api/dashboard');
        await page.locator('.conversations-menu .conversation-row', { hasText: 'Historical conversation 1' }).locator('.conversation-choice').click();
        await (await confirmed).finished();
        expect(staleDashboardReads).toBe(readsBeforeQueue);
        await expect(page.getByRole('tab', { name: `${label} — Prompt done` })).toBeVisible();
        const settled = page.waitForResponse('**/api/dashboard');
        await page.clock.fastForward(5_100);
        await (await settled).finished();
        expect(prompts).toEqual([]);

        await page.getByRole('button', { name: 'Queued prompts (1)' }).click();
        const retained = page.getByLabel('Queued prompts', { exact: true });
        await expect(retained.getByRole('status')).toContainText('Delivery paused');
        await expect(retained).toContainText(prompt);
        await expect(retained).toContainText(attachment.name);
        await retained.getByRole('button', { name: 'Retry queued prompts' }).click();
        await expect.poll(() => prompts).toEqual([expectedPrompt]);
        return;
      }
      // a later recovery must keep the preserved queue paused for an explicit retry
      if (scenario === 'exited') {
        recovered = true;
        const resumedDashboard = page.waitForResponse(response => new URL(response.url()).pathname === '/api/dashboard');
        await page.clock.fastForward(5_100);
        await (await resumedDashboard).finished();
      }
      await page.getByRole('button', { name: 'Queued prompts (1)' }).click();
      const retained = page.getByLabel('Queued prompts', { exact: true });
      // the late first entry must stay queued until its guarded retry is possible
      if (!queueAfterTimeout) await expect(retained.getByRole('status')).toContainText('Delivery paused');
      await expect(retained).toContainText(prompt);
      await expect(retained).toContainText(attachment.name);
      // reject a retry until this agent shows the requested conversation
      if (scenario === 'superseded' || queueAfterTimeout) {
        const retry = retained.getByRole('button', { name: 'Retry queued prompts' });
        await expect(retry).toBeDisabled();
        const refresh = page.waitForResponse('**/api/dashboard');
        await page.clock.fastForward(5_100);
        await (await refresh).finished();
        expect(prompts).toEqual([]);
        await expect(retained).toContainText(prompt);

        recovered = true;
        const selected = page.waitForResponse('**/api/dashboard');
        await page.clock.fastForward(5_100);
        await (await selected).finished();
        await expect(retry).toBeEnabled();
        expect(prompts).toEqual([]);
        await retry.click();
        await expect.poll(() => prompts).toEqual([expectedPrompt]);
        return;
      }
    }
    expect(prompts).toEqual([]);
  });
}

// a refusal belongs to the switch queue even after its destination disappears
test('shows a conversation switch queue refusal beside the surviving sibling and retries in order', async ({ page }) => {
  await mockConsole(page);
  await page.clock.install();
  const selection = baseRows[1]!;
  const capability = { launchable: true, program: '/bin/claude', stateSource: 'reported', turnCapture: true, conversations: true, naming: true, inlineQuestions: true, commands: false, sandbox: false };
  const worktree = { id: 'cora', label: 'Cora', path: '/worktrees/cora', available: true, pinned: true, order: 0 };
  const source = { id: 'agent-1', kind: 'claude', transport: 'structured', panel: 'transcript', home: worktree.path, placeId: worktree.id, worktreeId: worktree.id, worktreeLabel: worktree.label, worktreeOrder: 0, title: 'Ready', attention: 'finished', conversationId: currentId, structured: { lifecycle: 'live', revision: 1 }, queuedPromptCount: 0 };
  const destination = { ...source, conversationId: selection.id, structured: { ...source.structured, revision: 2 } };
  const sibling = { ...source, id: 'agent-sibling' };
  let discovered = source;
  let generation = 1;
  const refusal = Promise.withResolvers<void>();
  const posts: Array<{ path: string; body: unknown }> = [];
  const head = 'First queued follow-up';
  const tail = 'Second queued follow-up';
  const file = { name: 'switch-head.txt', mimeType: 'text/plain', buffer: Buffer.from('retained switch bytes') };
  const headPost = { path: '/api/agents/agent-1/prompt', body: { prompt: head, attachments: [{ name: file.name, data: file.buffer.toString('base64') }] } };
  const tailPost = { path: headPost.path, body: { prompt: tail, attachments: [] } };
  // provide the current discovery snapshot for the same worktree
  await page.route('**/api/dashboard', route => route.fulfill({ json: {
    generation,
    adapters: { claude: { ...capability, transport: 'structured', transports: { structured: capability } } },
    agents: [discovered], projects: [{ id: 'proj', label: 'Proj', available: true, worktrees: [worktree] }]
  } }));
  // leave the old conversation visible until discovery proves the switch
  await page.route('**/api/worktrees/cora/conversations/switch', route => route.fulfill({ status: 201, json: { agentId: destination.id } }));
  // mark the rendered transcript after the workspace switches to the surviving agent
  await page.route('**/api/agents/*/transcript*', route => route.fulfill({ json: { earlier: 0, status: { extension: [] }, items: route.request().url().includes(`/${sibling.id}/`) ? [{ id: 'sibling-message', kind: 'message', role: 'assistant', text: 'Sibling remains live.' }] : [] } }));
  // hold the first real delivery until the destination is gone, then accept retries
  await page.route('**/api/agents/*/prompt', async route => {
    const request = route.request();
    posts.push({ path: new URL(request.url()).pathname, body: request.postDataJSON() });
    // refuse only the initial head delivery
    if (posts.length === 1) {
      await refusal.promise;
      return route.fulfill({ status: 409 });
    }
    return route.fulfill({ status: 204 });
  });
  // advance the normal dashboard polling interval after changing discovery
  const publish = async (agent: typeof source) => {
    discovered = agent;
    generation += 1;
    const refresh = page.waitForResponse('**/api/dashboard');
    await page.clock.fastForward(5_100);
    await (await refresh).finished();
  };

  try {
    await page.goto('/');
    await page.getByRole('button', { name: /^Conversations/u }).click();
    await page.locator('.conversations-menu .conversation-row', { hasText: selection.name }).locator('.conversation-choice').click();
    await expect(page.getByRole('tab', { name: 'Cora — Restarting' })).toBeVisible();
    const composer = page.getByRole('region', { name: 'Prompt composer' });
    const input = composer.getByRole('textbox', { name: 'Prompt', exact: true });
    await composer.locator('input[type=file]').setInputFiles(file);
    await input.fill(head);
    await composer.getByRole('button', { name: 'Queue', exact: true }).click();
    await input.fill(tail);
    await composer.getByRole('button', { name: 'Queue', exact: true }).click();

    await publish(destination);
    await expect.poll(() => posts).toEqual([headPost]);
    await publish(sibling);
    await expect(page.getByRole('log', { name: 'Transcript' })).toContainText('Sibling remains live.');
    refusal.resolve();
    const toast = page.locator('.toast-region').getByRole('alert').filter({ hasText: 'Unable to deliver queued prompts.' });
    await expect(toast).toHaveCount(1);
    await expect(toast).toBeVisible();
    await expect(composer.getByRole('alert')).toHaveCount(0);
    await composer.getByRole('button', { name: 'Queued prompts (2)' }).click();
    const queue = page.getByLabel('Queued prompts', { exact: true });
    const rows = queue.locator('.queued-prompt-copy');
    await expect(rows).toHaveCount(2);
    await expect(rows).toContainText([head, tail]);
    await expect(rows.first()).toContainText(file.name);
    await expect(queue.getByRole('button', { name: 'Retry queued prompts' })).toBeDisabled();
    expect(posts).toEqual([headPost]);
    await page.keyboard.press('Escape');

    await publish(destination);
    await composer.getByRole('button', { name: 'Queued prompts (2)' }).click();
    const retry = queue.getByRole('button', { name: 'Retry queued prompts' });
    await expect(retry).toBeEnabled();
    await retry.click();
    await expect.poll(() => posts).toEqual([headPost, headPost, tailPost]);
    await expect(input).toHaveAttribute('data-prompt-id', destination.id);
    await expect(toast).toHaveCount(0);
  } finally {
    refusal.resolve();
  }
});

// keep delivery and switch receipts independent while the native agent id is reused
async function mockRetainedSwitchBatch(page: Page, starting = false) {
  const first = baseRows[1]!;
  const second = { ...baseRows[2]!, automatic: false, consoleNamed: true };
  await mockConsole(page, { rows: [baseRows[0]!, first, second] });
  await page.clock.install();
  const capability = { launchable: true, program: '/bin/claude', stateSource: 'reported', turnCapture: true, conversations: true, naming: true, inlineQuestions: true, commands: false, sandbox: false };
  const worktree = { id: 'cora', label: 'Cora', path: '/worktrees/cora', available: true, pinned: true, order: 0 };
  const agent = { id: 'agent-1', kind: 'claude', transport: 'structured', panel: 'transcript', home: worktree.path, placeId: worktree.id, worktreeId: worktree.id, worktreeLabel: worktree.label, worktreeOrder: 0, title: 'Ready', attention: 'finished', queuedPromptCount: 0 };
  let generation = 1;
  let live = !starting;
  let conversationId = currentId;
  const posts: unknown[] = [];
  const refuseSecond = Promise.withResolvers<void>();
  const head = 'First follow-up';
  const tail = 'Second follow-up';
  const file = { name: 'retained.txt', mimeType: 'text/plain', buffer: Buffer.from('retained switch batch') };
  const headPost = { prompt: head, attachments: [{ name: file.name, data: file.buffer.toString('base64') }] };
  const tailPost = { prompt: tail, attachments: [] };
  // move between conversations without replacing the agent identity
  await page.route('**/api/dashboard', route => route.fulfill({ json: {
    generation,
    adapters: { claude: { ...capability, transport: 'structured', transports: { structured: capability } } },
    agents: [{ ...agent, conversationId, structured: { lifecycle: live ? 'live' : 'starting', revision: generation } }],
    projects: [{ id: 'proj', label: 'Proj', available: true, worktrees: [worktree] }]
  } }));
  // keep the transcript stream independent of the delivery queue
  await page.route('**/api/agents/agent-1/transcript*', route => route.fulfill({ json: { items: [], earlier: 0, status: { extension: [] } } }));
  // refuse the first delivery and accept the later retry
  await page.route('**/api/agents/agent-1/prompt', route => {
    posts.push(route.request().postDataJSON());
    return route.fulfill({ status: posts.length === 1 ? 409 : 204 });
  });
  // pause the second switch before its failure so the new composer can render
  await page.route('**/api/worktrees/cora/conversations/switch', async route => {
    const { id } = route.request().postDataJSON() as { id: string };
    // return the same native agent for the first destination
    if (id === first.id) return route.fulfill({ status: 201, json: { agentId: agent.id } });
    expect(id).toBe(second.id);
    await refuseSecond.promise;
    return route.fulfill({ status: 409, json: { error: 'Second switch refused.' } });
  });
  await page.goto('/');
  const composer = page.getByRole('region', { name: 'Prompt composer' });
  const input = composer.getByRole('textbox', { name: 'Prompt', exact: true });
  const region = page.locator('.toast-region');
  const deliveryError = region.getByRole('alert').filter({ hasText: 'Unable to deliver queued prompts.' });
  // stage the attachment on the head so both order and bytes can be checked
  const enqueue = async () => {
    await composer.locator('input[type=file]').setInputFiles(file);
    await input.fill(head);
    await composer.getByRole('button', { name: 'Queue', exact: true }).click();
    await input.fill(tail);
    await composer.getByRole('button', { name: 'Queue', exact: true }).click();
    await expect(composer.getByRole('button', { name: 'Queued prompts (2)' })).toBeVisible();
  };
  // use the normal polling path to present the confirmed native conversation
  const publish = async (id: string) => {
    live = true;
    conversationId = id;
    generation += 1;
    const dashboard = page.waitForResponse('**/api/dashboard');
    await page.clock.fastForward(5_100);
    await (await dashboard).finished();
  };
  // choose a conversation through the same worktree's picker
  const resume = async (row: ConversationRow) => {
    await page.getByRole('button', { name: /^Conversations/u }).click();
    await page.locator('.conversations-menu .conversation-row', { hasText: row.name }).locator('.conversation-choice').click();
    await expect(page.getByRole('tab', { name: 'Cora — Restarting' })).toBeVisible();
  };
  // check retained order and confirm one accepted retry for each row
  const retry = async () => {
    await composer.getByRole('button', { name: 'Queued prompts (2)' }).click();
    const queue = page.getByLabel('Queued prompts', { exact: true });
    const rows = queue.locator('.queued-prompt-copy');
    await expect(rows).toHaveCount(2);
    await expect(rows).toContainText([head, tail]);
    await expect(rows.first()).toContainText(file.name);
    await queue.getByRole('button', { name: 'Retry queued prompts' }).click();
    await expect.poll(() => posts).toEqual([headPost, headPost, tailPost]);
    await expect(input).toHaveAttribute('data-prompt-id', agent.id);
  };
  return { first, second, refuseSecond, enqueue, publish, resume, retry, region, deliveryError, input, posts, headPost };
}

// retire the ordinary delivery warning when its paused queue transfers to a switch
test('does not revive a source delivery error after retrying a switch with the same native agent id', async ({ page }) => {
  const fixture = await mockRetainedSwitchBatch(page, true);
  await fixture.enqueue();
  await fixture.publish(currentId);
  await expect(fixture.deliveryError).toBeVisible();
  expect(fixture.posts).toEqual([fixture.headPost]);

  await fixture.resume(fixture.first);
  await fixture.publish(fixture.first.id);
  expect(fixture.posts).toEqual([fixture.headPost]);
  await fixture.retry();
  // expire the resume notice before checking that the original refusal is gone
  await page.clock.fastForward(5_100);
  await expect(fixture.region.getByRole('status').filter({ hasText: `${fixture.first.name} resumed` })).toHaveCount(0);
  await expect(fixture.deliveryError).toHaveCount(0);
});

// leave a hidden recovery receipt intact when a second switch fails with no input
test('restores the earlier retained queue refusal after an empty second switch fails', async ({ page }) => {
  const fixture = await mockRetainedSwitchBatch(page);
  try {
    await fixture.resume(fixture.first);
    await fixture.enqueue();
    await fixture.publish(fixture.first.id);
    await expect(fixture.deliveryError).toBeVisible();
    expect(fixture.posts).toEqual([fixture.headPost]);

    await fixture.resume(fixture.second);
    await expect(fixture.input).toHaveAttribute('data-prompt-id', `switch-prompt:${JSON.stringify(['cora', fixture.second.id])}`);
    await expect(fixture.deliveryError).toHaveCount(0);
    fixture.refuseSecond.resolve();
    const failedSwitch = fixture.region.getByRole('alert').filter({ hasText: 'Conversation could not be resumed' });
    await expect(failedSwitch).toContainText('Second switch refused.');
    await page.keyboard.press('Escape');
    await failedSwitch.getByRole('button', { name: 'Dismiss operation status' }).click();
    await expect(fixture.deliveryError).toBeVisible();
    expect(fixture.posts).toEqual([fixture.headPost]);
    await fixture.retry();
    await expect(fixture.deliveryError).toHaveCount(0);
  } finally {
    fixture.refuseSecond.resolve();
  }
});

// use a second request in the same document to expose stale continuation callbacks
for (const oldStatus of [201, 409]) {
  test(`ignores a late switch response (${oldStatus}) after control returns`, async ({ page }) => {
    const first = baseRows[1]!;
    const second = { ...baseRows[2]!, automatic: false, consoleNamed: true };
    await mockConsole(page, { rows: [baseRows[0]!, first, second] });
    await page.clock.install();
    let active = true;
    let requests = 0;
    let selected: string | undefined;
    const old = Promise.withResolvers<void>();
    const current = Promise.withResolvers<void>();
    const session = () => ({ csrfToken: 'csrf-token', active, deviceName: 'Test device' });
    await page.route('**/api/auth/session', route => route.fulfill({ json: session() }));
    // return control without navigating or destroying the document's pending requests
    await page.route('**/api/auth/take-control', route => {
      active = true;
      return route.fulfill({ json: session() });
    });
    await page.route('**/api/dashboard', route => {
      // transition through the normal dashboard loss-of-control handling
      if (!active) return route.fulfill({ status: 423, json: { error: 'Control lost' } });
      return route.fulfill({ json: {
        generation: selected === undefined ? 1 : 2,
        adapters: { claude: { launchable: true } },
        agents: [{ id: selected ?? 'agent-1', sessionId: 'socket:$1', home: '/worktrees/cora', worktreeId: 'cora', worktreeLabel: 'Cora', worktreeOrder: 0, title: 'Ready' }],
        projects: []
      } });
    });
    await page.route('**/api/worktrees/cora/conversations/switch', async route => {
      requests += 1;
      const { id } = route.request().postDataJSON() as { id: string };
      // independently hold both server acknowledgments
      if (id === first.id) {
        await old.promise;
        return route.fulfill({ status: oldStatus, json: oldStatus === 201 ? { agentId: 'old-receipt' } : { error: 'Old switch refused' } });
      }
      expect(id).toBe(second.id);
      await current.promise;
      selected = 'new-receipt';
      return route.fulfill({ status: 201, json: { agentId: selected } });
    });
    // select each history entry through the real picker
    const choose = async (name: string) => {
      await page.getByRole('button', { name: /^Conversations/u }).click();
      await page.locator('.conversations-menu .conversation-row', { hasText: name }).locator('.conversation-choice').click();
    };
    try {
      await page.goto('/');
      await choose(first.name);
      await expect.poll(() => requests).toBe(1);
      active = false;
      await page.clock.fastForward(5_100);
      await page.getByRole('button', { name: 'Take control', exact: true }).click();
      await choose(second.name);
      await expect.poll(() => requests).toBe(2);

      const response = page.waitForResponse('**/api/worktrees/cora/conversations/switch');
      old.resolve();
      await (await response).finished();
      // an old success must not install a timer that expires the current request
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await page.clock.fastForward(31_000);
      await expect(page.getByRole('tab', { name: 'Cora — Restarting' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Agent power options' })).toBeDisabled();
      await expect(page.getByText('Old switch refused', { exact: true })).toHaveCount(0);

      current.resolve();
      await expect(page.getByRole('tab', { name: 'Cora — Prompt done' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Agent power options' })).toBeEnabled();
    } finally {
      old.resolve();
      current.resolve();
    }
  });
}

// preserve input accepted while the destination still shows its prior native process
test('keeps cross-worktree draft and file through replacement of an existing agent', async ({ page }) => {
  await mockConsole(page, { rows: [baseRows[0]!, { ...baseRows[1]!, worktreeId: 'owen', directory: '/worktrees/owen' }] });
  await page.clock.install();
  const selection = baseRows[1]!.id;
  const capability = { launchable: true, program: '/bin/claude', stateSource: 'reported', turnCapture: true, conversations: true, naming: true, inlineQuestions: true, commands: false, sandbox: false };
  const owen = { id: 'owen', label: 'Owen', path: '/worktrees/owen', available: true, pinned: true, order: 1 };
  // retain separate source, prior destination and replacement identities
  const agent = (id: string, place: string, conversationId: string) => ({ id, kind: 'claude', transport: 'structured', panel: 'transcript', home: `/worktrees/${place}`, placeId: place, worktreeId: place, worktreeLabel: place === 'owen' ? 'Owen' : 'Cora', worktreeOrder: place === 'owen' ? 1 : 0, title: 'Ready', attention: 'finished', conversationId, structured: { lifecycle: 'live', revision: 1 }, queuedPromptCount: 0 });
  let phase: 'prior' | 'empty' | 'replacement' = 'prior';
  const requested = Promise.withResolvers<void>();
  const receipt = Promise.withResolvers<void>();
  const promptPosts: Array<{ path: string; body: unknown }> = [];
  await page.route('**/api/agents/*/transcript*', route => route.fulfill({ json: { items: [], earlier: 0, status: { extension: [] } } }));
  await page.route('**/api/agents/*/prompt', route => {
    promptPosts.push({ path: new URL(route.request().url()).pathname, body: route.request().postDataJSON() });
    return route.fulfill({ status: 204 });
  });
  await page.route('**/api/dashboard', route => route.fulfill({ json: {
    generation: phase === 'prior' ? 1 : phase === 'empty' ? 2 : 3,
    adapters: { claude: { ...capability, transport: 'structured', transports: { structured: capability } } },
    agents: [agent('agent-1', 'cora', currentId), ...(phase === 'prior' ? [agent('owen-old', 'owen', currentId)] : phase === 'replacement' ? [agent('owen-new', 'owen', selection)] : [])],
    projects: [{ id: 'proj', label: 'Proj', available: true, worktrees: [owen] }]
  } }));
  await page.route('**/api/worktrees/owen/conversations/switch', async route => {
    requested.resolve();
    await receipt.promise;
    return route.fulfill({ status: 201, json: { agentId: 'owen-new' } });
  });
  const composer = page.getByRole('region', { name: 'Prompt composer' });
  const draft = composer.getByRole('textbox', { name: 'Prompt', exact: true });
  const draftText = 'Keep this draft for the intended selection';
  const file = { name: 'kept-draft.txt', mimeType: 'text/plain', buffer: Buffer.from('draft attachment bytes') };
  try {
    await page.goto('/');
    await page.getByRole('button', { name: /^Conversations/u }).click();
    const flyout = page.locator('.conversations-menu');
    await flyout.getByRole('button', { name: 'all', exact: true }).click();
    await flyout.locator('.conversation-row', { hasText: baseRows[1]!.name }).locator('.conversation-choice').click();
    await requested.promise;
    await expect(page.getByRole('tab', { name: 'Owen — Restarting' })).toHaveAttribute('aria-selected', 'true');
    await draft.fill(draftText);
    await composer.locator('input[type=file]').setInputFiles(file);
    await expect(composer.getByLabel('Selected attachments')).toContainText(file.name);

    phase = 'empty';
    const disappearance = page.waitForResponse('**/api/dashboard');
    receipt.resolve();
    await (await disappearance).finished();
    await expect(page.getByRole('tab', { name: 'Owen — Restarting' })).toBeVisible();
    expect(promptPosts).toEqual([]);

    phase = 'replacement';
    const confirmed = page.waitForResponse('**/api/dashboard');
    await page.clock.fastForward(5_100);
    await (await confirmed).finished();
    await expect(page.getByRole('tab', { name: 'Owen — Prompt done' })).toBeVisible();
    await expect(draft).toHaveValue(draftText);
    await expect(composer.getByLabel('Selected attachments')).toContainText(file.name);
    await draft.press('Enter');
    await expect.poll(() => promptPosts).toEqual([{
      path: '/api/agents/owen-new/prompt',
      body: { prompt: draftText, attachments: [{ name: file.name, data: file.buffer.toString('base64') }] }
    }]);
  } finally {
    receipt.resolve();
  }
});

// keep the title and metadata stationary while replacing only the agent glyph
for (const { width, scope } of [{ width: 900, scope: 'cwd' }, { width: 390, scope: 'all' }] as const) {
  // hold the switch response long enough to inspect the pending presentation
  test(`replaces the conversation icon without shifting layout at ${width}px in ${scope}`, async ({ page }) => {
    let releaseSwitch!: () => void;
    // control completion without relying on network timing
    const switchGate = new Promise<void>(resolve => { releaseSwitch = resolve; });
    await mockConsole(page, { switchGate, switchError: 'Switch rejected for test' });
    await page.setViewportSize({ width, height: 780 });
    await page.goto('/');
    await page.getByRole('button', { name: /^Conversations/u }).click();
    const flyout = page.locator('.conversations-menu');
    await flyout.getByRole('button', { name: scope, exact: true }).click();
    const row = flyout.locator('.conversation-row', { hasText: 'Historical conversation 1' });
    const choice = row.locator('.conversation-choice');
    const mark = choice.locator('.conversation-mark');
    const copy = choice.locator('.conversation-copy');
    await expect(mark).not.toBeEmpty();
    const glyphSize = await mark.evaluate(element => Number.parseFloat(getComputedStyle(element).fontSize));
    const glyph = await mark.textContent();
    const before = await copy.boundingBox();
    const iconBefore = await mark.boundingBox();
    const rowBefore = await row.boundingBox();
    try {
      await choice.click();
      await expect(choice).toHaveAttribute('aria-busy', 'true');
      const spinner = mark.locator('.update-progress-ring');
      await expect(spinner).toBeVisible();
      expect(glyphSize).toBeGreaterThan(await spinner.evaluate(element => element.getBoundingClientRect().width));
      await expect(mark).toHaveText('');
      await expect(choice.locator(':scope > .update-progress-ring')).toHaveCount(0);
      expect(await copy.boundingBox()).toEqual(before);
      expect(await mark.boundingBox()).toEqual(iconBefore);
      expect(await row.boundingBox()).toEqual(rowBefore);
      // the shared animation clock must still drive the nested spinner
      await expect.poll(() => spinner.evaluate(element => element.style.getPropertyValue('--progress-phase'))).not.toBe('');
    } finally {
      releaseSwitch();
    }
    await expect(mark.locator('.update-progress-ring')).toHaveCount(0);
    await expect(mark).toHaveText(glyph!);
  });
}

// retain the list and explain a rejected same-worktree resume
test('keeps the flyout open when a same-worktree resume fails', async ({ page }) => {
  await mockConsole(page, { switchError: 'Close duplicate worktree agents before switching chats.' });
  await page.goto('/');
  await page.getByRole('button', { name: /^Conversations/u }).click();
  const flyout = page.locator('.conversations-menu');
  await flyout.locator('.conversation-row', { hasText: 'Historical conversation 1' }).locator('.conversation-choice').click();
  await expect(flyout).toBeVisible();
  await expect(flyout.getByRole('alert')).toContainText('Close duplicate worktree agents');
});

// navigate before resuming a conversation owned by a sibling worktree
test('resumes a sibling-worktree conversation through its home worktree', async ({ page }) => {
  const sibling = { ...baseRows[1]!, name: 'Owen investigation', directory: '/worktrees/owen', worktreeId: 'owen' };
  const switches: Array<{ worktreeId: string; body: unknown }> = [];
  await mockConsole(page, {
    rows: [baseRows[0]!, sibling],
    extraAgents: [{ id: 'agent-2', sessionId: 'socket:$2', home: '/worktrees/owen', worktreeId: 'owen', worktreeLabel: 'Owen', worktreeOrder: 1, title: 'Ready' }],
    onSwitch: (worktreeId, body) => switches.push({ worktreeId, body }),
  });
  await page.goto('/');
  await page.getByRole('button', { name: /^Conversations/u }).click();
  const flyout = page.locator('.conversations-menu');
  await flyout.getByRole('button', { name: 'all', exact: true }).click();
  await flyout.locator('.conversation-row', { hasText: 'Owen investigation' }).locator('.conversation-choice').click();
  await expect(page.getByRole('tab', { name: /Owen/u })).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => switches).toEqual([{ worktreeId: 'owen', body: { kind: 'claude', id: sibling.id } }]);
});

// forget a console record from its trailing control; the row moves behind Show all
test('removes a console-named conversation from the starter list', async ({ page }) => {
  const removals: string[] = [];
  await mockConsole(page, { onRemove: path => removals.push(path) });
  await page.goto('/');
  const toggle = page.getByRole('button', { name: /^Conversations/u });
  await toggle.click();
  const flyout = page.locator('.conversations-menu');
  const rows = flyout.locator('.conversation-row');
  await expect(rows).toHaveCount(2);
  await expect(toggle).toHaveAccessibleName('Conversations (2)');
  await expect(flyout.locator('.conversation-remove')).toHaveCount(2);
  await expect(flyout.locator('button button')).toHaveCount(0);
  await flyout.getByRole('button', { name: 'Remove Historical conversation 1 from this list' }).click();
  await expect.poll(() => removals).toEqual([`/api/worktrees/cora/conversations/claude/${baseRows[1]!.id}`]);
  await expect(rows).toHaveCount(1);
  await expect(toggle).toHaveAccessibleName('Conversations (1)');
  await flyout.getByRole('button', { name: 'Show all conversations' }).click();
  const historical = rows.filter({ hasText: 'Historical conversation 1' });
  await expect(historical).toHaveCount(1);
  await expect(historical.locator('.conversation-remove')).toHaveCount(0);
});

// ignore a late list after the flyout closes
test('does not reopen after a dismissed conversation request settles', async ({ page }) => {
  let releaseConversations!: () => void;
  const conversationsReleased = new Promise<void>(resolve => {
    releaseConversations = resolve;
  });
  await mockConsole(page, { readGate: conversationsReleased });
  await page.goto('/');
  const control = page.getByRole('button', { name: /^Conversations/u });
  await control.click();
  await expect(page.locator('.conversations-menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.conversations-menu')).toHaveCount(0);
  releaseConversations();
  await page.waitForTimeout(50);
  await expect(page.locator('.conversations-menu')).toHaveCount(0);
  await expect(control).toBeFocused();
});

// keep search, scope, list, and footer inside the phone flyout
test('keeps the conversation controls and footer aligned in a phone viewport', async ({ page }) => {
  await mockConsole(page);
  await page.setViewportSize({ width: 390, height: 780 });
  await page.goto('/');
  await page.getByRole('button', { name: /^Conversations/u }).click();
  const flyout = page.locator('.conversations-menu');
  await expect(flyout).toBeVisible();
  const bounds = await flyout.boundingBox();
  requireBounds(bounds, 'conversation flyout');
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
  expect(bounds.y).toBeGreaterThanOrEqual(0);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(780);
  const searchBounds = await flyout.getByRole('searchbox', { name: 'Search conversations' }).boundingBox();
  const scopeBounds = await flyout.getByRole('group', { name: 'Conversation scope' }).boundingBox();
  requireBounds(searchBounds, 'conversation search');
  requireBounds(scopeBounds, 'conversation scope');
  expect(scopeBounds.x).toBeGreaterThanOrEqual(searchBounds.x + searchBounds.width);
  expect(Math.abs(scopeBounds.y + scopeBounds.height / 2 - searchBounds.y - searchBounds.height / 2)).toBeLessThan(2);
  const list = flyout.locator('.conversations-list');
  await expect(list).toHaveCSS('overflow-y', 'auto');
  const listBounds = await list.boundingBox();
  const footerBounds = await flyout.getByRole('button', { name: 'Show all conversations' }).boundingBox();
  requireBounds(listBounds, 'phone conversation list');
  requireBounds(footerBounds, 'phone conversation footer');
  expect(footerBounds.y).toBeGreaterThanOrEqual(listBounds.y + listBounds.height);
  expect(footerBounds.x + footerBounds.width).toBeLessThanOrEqual(bounds.x + bounds.width);
  // capture the phone flyout on demand
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/conversations-phone.png` });
});

// keep expanded history bounded and scrollable in a short phone viewport
test('keeps expanded conversations inside a short phone viewport', async ({ page }) => {
  await mockConsole(page);
  await page.setViewportSize({ width: 390, height: 360 });
  await page.goto('/');
  await page.getByRole('button', { name: /^Conversations/u }).click();
  const flyout = page.locator('.conversations-menu');
  await flyout.getByRole('button', { name: 'Show all conversations' }).click();
  await expect(flyout.locator('.conversation-row')).toHaveCount(8);
  const bounds = await flyout.boundingBox();
  requireBounds(bounds, 'short conversation flyout');
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
  expect(bounds.y).toBeGreaterThanOrEqual(0);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(360);
  const list = flyout.locator('.conversations-list');
  await expect(list).toHaveCSS('overflow-y', 'auto');
  expect((await conversationListGeometry(list)).scrolls).toBe(true);
  const footerBounds = await flyout.getByRole('button', { name: 'Show fewer conversations' }).boundingBox();
  requireBounds(footerBounds, 'short conversation footer');
  expect(footerBounds.y + footerBounds.height).toBeLessThanOrEqual(bounds.y + bounds.height);
});
