import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import { filesFeedback, installFilesFixture, type FilesFixture } from './files-panel-fixture.js';
import { installPaneMock, pushBytes, seedPaneSize } from './pane-stream-mock.js';

const initialPath = '/home/ubuntu/project';
type EntryKind = 'file' | 'directory';
type ListHold = { started: Promise<void>; release: () => void };
type PendingListHold = ListHold & { path: string; markStarted: () => void; wait: Promise<void> };
type LivePathLists = { requests: string[]; holdNext: (path: string) => ListHold };

// compare requested folders without an optional trailing slash
const directoryKey = (path: string): string => path.replace(/\/+$/u, '') || '/';

// build one valid deterministic entry at an immediate child path
function entry(directory: string, name: string, kind: EntryKind, size = kind === 'directory' ? 4096 : 128) {
  const hostPath = directory === '/' ? `/${name}` : `${directory}/${name}`;
  return {
    name,
    hostPath,
    kind,
    owner: { uid: 1000, label: 'ubuntu' },
    permissions: kind === 'directory' ? 'drwxr-xr-x' : '-rw-r--r--',
    mode: kind === 'directory' ? 0o40755 : 0o100644,
    modifiedAt: '2026-12-04T12:34:00.000Z',
    size,
    objectToken: `live-path-token:${hostPath}`
  };
}

// describe the requested folder itself with a stable directory capability
function directoryEntry(path: string) {
  const parent = path === '/' ? '/' : path.slice(0, path.lastIndexOf('/')) || '/';
  const name = path === '/' ? '/' : path.slice(path.lastIndexOf('/') + 1);
  return { ...entry(parent, name, 'directory'), hostPath: path, objectToken: `live-path-directory:${path}` };
}

// return the fixture children for one exact canonical folder
function entriesAt(path: string) {
  // keep the root cases small while distinguishing ordered subsequences
  if (path === '/') return [
    entry(path, 'team', 'directory'),
    entry(path, 'tmp', 'directory'),
    entry(path, 'alpha.txt', 'file', 10),
    entry(path, 'beta.log', 'file', 20),
    entry(path, 'mt-order.txt', 'file', 30),
    entry(path, 'UPPER.txt', 'file', 25)
  ];
  // expose distinct children for exact-navigation and race assertions
  if (path === '/tmp') return [
    entry(path, 'archive.bin', 'file', 40),
    entry(path, 'team-notes.md', 'file', 30),
    entry(path, 'today.txt', 'file', 20),
    entry(path, 'trace.log', 'file', 10)
  ];
  // expose another exact directory for stale-response races
  if (path === '/team') return [entry(path, 'agenda.md', 'file'), entry(path, 'members.txt', 'file')];
  // retain an ordinary starting location before root navigation
  if (path === initialPath) return [entry(path, 'project.txt', 'file')];
  // generate the maximum supported listing for virtualization coverage
  if (path === '/large') return Array.from({ length: 10_000 }, (_, index) => entry(path, `file-${String(index).padStart(5, '0')}.txt`, 'file', index + 1));
  return [];
}

// return one complete valid Files list payload
function listing(path: string) {
  return {
    path,
    ...(path === '/' ? {} : { parent: path.slice(0, path.lastIndexOf('/')) || '/' }),
    destinationDirectoryToken: `live-path-destination:${path}`,
    directoryEntry: directoryEntry(path),
    entries: entriesAt(path),
    inaccessibleEntries: 0,
    limits: { maxEntries: 10_000 }
  };
}

// override only directory listing while retaining the shared authenticated fixture
async function installLivePathLists(page: Page): Promise<LivePathLists> {
  const requests: string[] = [];
  const holds: PendingListHold[] = [];
  // queue one exact directory response for manual release
  const holdNext = (path: string): ListHold => {
    let markStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    holds.push({ path: directoryKey(path), started, release, markStarted, wait });
    return { started, release };
  };
  await page.route('**/api/worktrees/cora/files/list', async (route: Route) => {
    const body = route.request().postDataJSON() as { path?: string } | null;
    const requested = body?.path ?? initialPath;
    const path = directoryKey(requested);
    requests.push(path);
    const holdIndex = holds.findIndex(hold => hold.path === path);
    // pause only the explicitly queued request
    if (holdIndex >= 0) {
      const [hold] = holds.splice(holdIndex, 1);
      hold.markStarted();
      await hold.wait;
    }
    // make the ambiguous fuzzy prefix an ordinary missing exact directory
    if (path === '/tm') {
      await route.fulfill({ status: 404, json: { error: { code: 'not_found', message: 'Folder not found.' } } });
      return;
    }
    // model one server-canonicalized alias without changing its request record
    await route.fulfill({ json: listing(path === '/alias' || path === '/alias-b' ? '/tmp' : path) });
  });
  return { requests, holdNext };
}

// open the real Files panel with only its network boundary mocked
async function openFiles(page: Page): Promise<{ fixture: FilesFixture; lists: LivePathLists; panel: Locator }> {
  await installPaneMock(page);
  const fixture = await installFilesFixture(page);
  const lists = await installLivePathLists(page);
  await page.goto('/');
  await seedPaneSize(page, 'agent-1', 80, 24);
  await pushBytes(page, 'agent-1', 'Ready\r\n');
  const toolbar = page.getByRole('region', { name: 'Workspace toolbar' });
  // reveal Files through the phone overflow when necessary
  if (await toolbar.getByRole('button', { name: 'Files', exact: true }).count() === 0) {
    await toolbar.getByRole('button', { name: 'More options', exact: true }).click();
  }
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  const panel = page.getByRole('region', { name: 'Files' });
  await expect(panel.getByRole('grid')).toHaveAttribute('aria-busy', 'false');
  return { fixture, lists, panel };
}

const coreViewports = [
  { label: 'desktop', viewport: { width: 1_280, height: 800 }, mobile: false },
  { label: '390px phone', viewport: { width: 390, height: 844 }, mobile: true }
] as const;

// prove the path-driven core in both desktop and phone browser layouts
for (const scenario of coreViewports) {
  // isolate one responsive browser context
  test.describe(scenario.label, () => {
    test.use({ viewport: scenario.viewport, hasTouch: scenario.mobile, isMobile: scenario.mobile });

    // prove immediate root reads and local filtering
    test('navigates to root immediately and filters its listing as an ordered subsequence', async ({ page }) => {
      const { lists, panel } = await openFiles(page);
      const location = panel.getByRole('textbox', { name: 'Absolute path' });
      const grid = panel.getByRole('grid');
      const root = lists.holdNext('/');
      await location.fill('/');
      await root.started;
      await expect(location).toHaveValue('/');
      await expect(location).toBeEnabled();
      root.release();
      await expect(grid).toHaveAttribute('aria-label', 'Files in /');
      const beforeSuffix = lists.requests.length;
      await location.fill('/tm');
      await expect(panel.locator('.files-row .files-name')).toHaveText(['team', 'tmp']);
      // normalize both the typed query and the listed name
      await location.fill('/TM');
      await expect(panel.locator('.files-row .files-name')).toHaveText(['team', 'tmp']);
      await location.fill('/uprt');
      await expect(panel.locator('.files-row .files-name')).toHaveText(['UPPER.txt']);
      await location.fill('/tmp');
      await expect(panel.locator('.files-row .files-name')).toHaveText(['tmp']);
      await location.fill('/zz');
      await expect(panel.getByText('No matching files or directories', { exact: true })).toBeVisible();
      await expect(location).toBeEnabled();
      expect(lists.requests).toHaveLength(beforeSuffix);
    });
  });
}

// prove completed prefixes never fuzzy-select a directory
test('navigates only exact completed prefixes and keeps a failed draft editable', async ({ page }) => {
  const { lists, panel } = await openFiles(page);
  const location = panel.getByRole('textbox', { name: 'Absolute path' });
  await location.fill('/');
  await expect(panel.getByRole('grid')).toHaveAttribute('aria-label', 'Files in /');
  await location.fill('/tmp/');
  await expect(panel.getByRole('grid')).toHaveAttribute('aria-label', 'Files in /tmp');
  await expect(location).toHaveValue('/tmp/');
  const beforeTmpSuffix = lists.requests.length;
  await location.fill('/tmp/t');
  await expect(panel.locator('.files-row .files-name')).toHaveText(['team-notes.md', 'today.txt', 'trace.log']);
  expect(lists.requests).toHaveLength(beforeTmpSuffix);
  const selected = panel.getByRole('row').filter({ hasText: 'team-notes.md' });
  await selected.locator('[data-label="Owner"]').click();
  await expect(selected).toHaveAttribute('aria-selected', 'true');

  await location.fill('/tm/');
  await expect(filesFeedback(page, 'error')).toContainText('Folder not found.');
  await expect(location).toHaveValue('/tm/');
  await expect(location).toBeEnabled();
  await expect(panel.locator('.files-row')).toHaveCount(0);
  expect(lists.requests.at(-1)).toBe('/tm');
  expect(lists.requests).not.toContain('/team');

  // refresh retries the failed absolute draft instead of the cached directory
  const beforeRetry = lists.requests.length;
  await panel.getByRole('button', { name: 'Refresh files', exact: true }).click();
  await expect.poll(() => lists.requests.length).toBe(beforeRetry + 1);
  expect(lists.requests.at(-1)).toBe('/tm');
  await expect(panel.getByRole('grid')).toHaveAttribute('aria-busy', 'false');
  await expect(location).toHaveValue('/tm/');
  await location.fill('/tmp/');
  await expect(panel.getByRole('grid')).toHaveAttribute('aria-label', 'Files in /tmp');
  await expect(panel.getByRole('button', { name: 'archive.bin', exact: true })).toBeVisible();
  await expect(selected).toHaveAttribute('aria-selected', 'true');
});

// prove parent edits preserve active ordering
test('backspacing a completed folder returns to its parent filter without resetting sort', async ({ page }) => {
  const { lists, panel } = await openFiles(page);
  const location = panel.getByRole('textbox', { name: 'Absolute path' });
  const grid = panel.getByRole('grid');
  await location.fill('/');
  await expect(grid).toHaveAttribute('aria-label', 'Files in /');
  await panel.getByRole('button', { name: 'Sort by Name', exact: true }).click();
  await expect(panel.getByRole('columnheader', { name: 'Name' })).toHaveAttribute('aria-sort', 'descending');
  await location.fill('/tm');
  await expect(panel.locator('.files-row .files-name')).toHaveText(['tmp', 'team']);

  await location.fill('/tmp/');
  await expect(grid).toHaveAttribute('aria-label', 'Files in /tmp');
  const beforeBackspace = lists.requests.length;
  await location.press('Backspace');
  await expect(location).toHaveValue('/tmp');
  await expect(grid).toHaveAttribute('aria-label', 'Files in /');
  await expect(panel.locator('.files-row .files-name')).toHaveText(['tmp']);
  expect(lists.requests).toHaveLength(beforeBackspace + 1);
  expect(lists.requests.at(-1)).toBe('/');
  await expect(panel.getByRole('columnheader', { name: 'Name' })).toHaveAttribute('aria-sort', 'descending');
});

// prove pending reads retain later input
test('preserves a newer suffix while its directory listing is held', async ({ page }) => {
  const { lists, panel } = await openFiles(page);
  const location = panel.getByRole('textbox', { name: 'Absolute path' });
  const root = lists.holdNext('/');
  await location.fill('/');
  await root.started;
  await location.fill('/tm');
  await expect(location).toHaveValue('/tm');
  expect(lists.requests.filter(path => path === '/')).toHaveLength(1);
  root.release();
  await expect(panel.locator('.files-row .files-name')).toHaveText(['team', 'tmp']);
  await expect(location).toHaveValue('/tm');
});

// prove cached parents replace obsolete pending reads
test('reuses a committed parent immediately when a pending child draft is backspaced', async ({ page }) => {
  const { lists, panel } = await openFiles(page);
  const location = panel.getByRole('textbox', { name: 'Absolute path' });
  const grid = panel.getByRole('grid');
  await location.fill('/');
  await expect(grid).toHaveAttribute('aria-label', 'Files in /');
  const selected = panel.getByRole('row').filter({ hasText: 'tmp' });
  await selected.locator('[data-label="Owner"]').click();
  await expect(selected).toHaveAttribute('aria-selected', 'true');
  const tmp = lists.holdNext('/tmp');
  await location.fill('/tmp/');
  await tmp.started;
  const requestsBeforeBackspace = lists.requests.length;
  try {
    await location.press('Backspace');
    await expect(location).toHaveValue('/tmp');
    await expect(grid).toHaveAttribute('aria-busy', 'false');
    await expect(panel.locator('.files-row .files-name')).toHaveText(['tmp']);
    await expect(selected).toHaveAttribute('aria-selected', 'true');
    expect(lists.requests).toHaveLength(requestsBeforeBackspace);
  } finally {
    // settle the stale read even when the immediate restore fails
    tmp.release();
  }
  await expect(grid).toHaveAttribute('aria-label', 'Files in /');
  await expect(panel.locator('.files-row .files-name')).toHaveText(['tmp']);
  await expect(selected).toHaveAttribute('aria-selected', 'true');
});

// prove pending home reads expose no stale capabilities
test('hides stale current-folder capabilities during a held Place-home navigation', async ({ page }) => {
  const { lists, panel } = await openFiles(page);
  const location = panel.getByRole('textbox', { name: 'Absolute path' });
  await location.fill('/tmp/');
  await expect(panel.getByRole('grid')).toHaveAttribute('aria-label', 'Files in /tmp');
  const archive = panel.locator('.files-row').filter({ hasText: 'archive.bin' });
  await archive.click({ button: 'right' });
  await page.getByRole('menu', { name: 'Actions for archive.bin' }).getByRole('menuitem', { name: 'Copy', exact: true }).click();

  const home = lists.holdNext(initialPath);
  await panel.getByRole('button', { name: 'Go to Place home', exact: true }).click();
  await home.started;
  await expect(panel.getByRole('button', { name: 'Upload files', exact: true })).toBeDisabled();
  await panel.getByRole('button', { name: 'New', exact: true }).click();
  await expect(page.getByRole('menu', { name: 'New file or folder' }).getByRole('menuitem', { name: 'New file', exact: true })).toBeDisabled();
  await page.keyboard.press('Escape');
  await panel.locator('.files-grid').evaluate(element => element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 500 })));
  const folderMenu = page.getByRole('menu', { name: 'Current folder actions' });
  await expect(folderMenu.getByRole('menuitem', { name: 'New file', exact: true })).toBeDisabled();
  await expect(folderMenu.getByRole('menuitem', { name: 'Upload files', exact: true })).toBeDisabled();
  await expect(folderMenu.getByRole('menuitem', { name: 'Paste', exact: true })).toBeDisabled();
  await expect(folderMenu.getByRole('menuitem', { name: 'Download current folder', exact: true })).toBeDisabled();
  await expect(folderMenu.getByRole('menuitem', { name: 'Add current to favorites', exact: true })).toBeDisabled();
  home.release();
  await expect(panel.getByRole('grid')).toHaveAttribute('aria-label', `Files in ${initialPath}`);
});

// prove canonical refreshes retain live aliases
test('retains an alias draft while refreshing and later commits its canonical folder', async ({ page }) => {
  const { lists, panel } = await openFiles(page);
  const location = panel.getByRole('textbox', { name: 'Absolute path' });
  await location.fill('/alias/');
  await expect(panel.getByRole('grid')).toHaveAttribute('aria-label', 'Files in /tmp');
  await expect(location).toHaveValue('/alias/');
  const beforeSuffix = lists.requests.length;
  await location.fill('/alias/t');
  await expect(panel.locator('.files-row .files-name')).toHaveText(['team-notes.md', 'today.txt', 'trace.log']);
  expect(lists.requests).toHaveLength(beforeSuffix);
  await panel.getByRole('button', { name: 'Refresh files', exact: true }).click();
  await expect.poll(() => lists.requests.length).toBe(beforeSuffix + 1);
  expect(lists.requests.at(-1)).toBe('/tmp');
  await expect(location).toHaveValue('/alias/t');
  await expect(panel.locator('.files-row .files-name')).toHaveText(['team-notes.md', 'today.txt', 'trace.log']);

  await location.fill('/alias/');
  await location.press('Enter');
  await expect(location).toHaveValue('/tmp');
  await location.fill('/tmp/t');
  await expect(panel.locator('.files-row .files-name')).toHaveText(['team-notes.md', 'today.txt', 'trace.log']);
});

// prove operation refreshes respect newer alias identity
test('keeps a newer same-canonical alias through an operation refresh race', async ({ page }) => {
  const { lists, panel } = await openFiles(page);
  const location = panel.getByRole('textbox', { name: 'Absolute path' });
  await location.fill('/alias/');
  await expect(panel.getByRole('grid')).toHaveAttribute('aria-label', 'Files in /tmp');

  let markExecuteStarted!: () => void;
  let releaseExecute!: () => void;
  const executeStarted = new Promise<void>(resolve => { markExecuteStarted = resolve; });
  const executeWait = new Promise<void>(resolve => { releaseExecute = resolve; });
  // hold one real operation after preparation but before its automatic refresh
  await page.route('**/api/worktrees/cora/files/operations/*/execute', async route => {
    markExecuteStarted();
    await executeWait;
    await route.fallback();
  });
  const archive = panel.locator('.files-row').filter({ hasText: 'archive.bin' });
  await archive.click({ button: 'right' });
  await page.getByRole('menu', { name: 'Actions for archive.bin' }).getByRole('menuitem', { name: 'Copy', exact: true }).click();
  await panel.locator('.files-grid').evaluate(element => element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 500 })));
  await page.getByRole('menu', { name: 'Current folder actions' }).getByRole('menuitem', { name: 'Paste', exact: true }).click();
  await executeStarted;

  const firstAliasB = lists.holdNext('/alias-b');
  await location.fill('/alias-b/t');
  await firstAliasB.started;
  releaseExecute();
  // verify the refresh before releasing stale navigation
  try {
    await expect.poll(() => lists.requests.filter(path => path === '/alias-b').length).toBe(2);
    await expect(location).toHaveValue('/alias-b/t');
    await expect(panel.locator('.files-row .files-name')).toHaveText(['team-notes.md', 'today.txt', 'trace.log']);
  } finally {
    // release the older alias response even when an assertion fails
    firstAliasB.release();
  }
  await expect(location).toHaveValue('/alias-b/t');
  await expect(panel.locator('.files-row .files-name')).toHaveText(['team-notes.md', 'today.txt', 'trace.log']);
});

// keep completion and manual refresh bound to the last accepted directory
test('refreshes the committed directory without resolving a relative draft to home', async ({ page }) => {
  const { lists, panel } = await openFiles(page);
  const location = panel.getByRole('textbox', { name: 'Absolute path' });
  await location.fill('/tmp/');
  await expect(panel.getByRole('grid')).toHaveAttribute('aria-label', 'Files in /tmp');
  let markExecuteStarted!: () => void;
  let releaseExecute!: () => void;
  const executeStarted = new Promise<void>(resolve => { markExecuteStarted = resolve; });
  const executeWait = new Promise<void>(resolve => { releaseExecute = resolve; });
  // hold the mutation before its completion refresh
  await page.route('**/api/worktrees/cora/files/operations/*/execute', async route => {
    markExecuteStarted();
    await executeWait;
    await route.fallback();
  });
  const archive = panel.getByRole('row').filter({ hasText: 'archive.bin' });
  await archive.click({ button: 'right' });
  await page.getByRole('menu', { name: 'Actions for archive.bin' }).getByRole('menuitem', { name: 'Copy', exact: true }).click();
  await panel.locator('.files-grid').evaluate(element => element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 500 })));
  await page.getByRole('menu', { name: 'Current folder actions' }).getByRole('menuitem', { name: 'Paste', exact: true }).click();
  await executeStarted;
  const beforeRefresh = lists.requests.length;
  try {
    await location.fill('relative/t');
    await expect(location).toHaveValue('relative/t');
    await expect(panel.locator('.files-row')).toHaveCount(0);
    expect(lists.requests).toHaveLength(beforeRefresh);
  } finally {
    // release the operation regardless of assertions
    releaseExecute();
  }
  await expect.poll(() => lists.requests.slice(beforeRefresh)).toEqual(['/tmp']);
  await expect(location).toHaveValue('relative/t');
  await expect(panel.locator('.files-row')).toHaveCount(0);
  const refresh = panel.getByRole('button', { name: 'Refresh files', exact: true });
  await expect(refresh).toBeEnabled();
  await refresh.click();
  await expect.poll(() => lists.requests.slice(beforeRefresh)).toEqual(['/tmp', '/tmp']);
  await expect(location).toHaveValue('relative/t');
  await expect(panel.locator('.files-row')).toHaveCount(0);
  await expect(refresh).toBeEnabled();
  await location.fill('/tmp/t');
  await expect(panel.locator('.files-row .files-name')).toHaveText(['team-notes.md', 'today.txt', 'trace.log']);
});

// prove older directory responses cannot replace newer state
test('ignores an older folder response after a newer navigation and suffix', async ({ page }) => {
  const { lists, panel } = await openFiles(page);
  const location = panel.getByRole('textbox', { name: 'Absolute path' });
  await location.fill('/');
  await expect(panel.getByRole('grid')).toHaveAttribute('aria-label', 'Files in /');
  const team = lists.holdNext('/team');
  await location.fill('/team/');
  await team.started;
  await location.fill('/tmp/t');
  await expect(panel.getByRole('grid')).toHaveAttribute('aria-label', 'Files in /tmp');
  await expect(panel.locator('.files-row .files-name')).toHaveText(['team-notes.md', 'today.txt', 'trace.log']);
  team.release();
  await expect(location).toHaveValue('/tmp/t');
  await expect(panel.getByRole('grid')).toHaveAttribute('aria-label', 'Files in /tmp');
  await expect(panel.getByRole('button', { name: 'members.txt', exact: true })).toHaveCount(0);
});

// prove filtered actions target only rendered selection
test('prunes hidden selections and scopes Shift context copy to visible matches', async ({ page }) => {
  const { fixture, panel } = await openFiles(page);
  const location = panel.getByRole('textbox', { name: 'Absolute path' });
  await location.fill('/');
  await expect(panel.getByRole('grid')).toHaveAttribute('aria-label', 'Files in /');
  const alpha = panel.locator('.files-row').filter({ hasText: 'alpha.txt' });
  await alpha.locator('[data-label="Owner"]').click();
  await expect(alpha).toHaveAttribute('aria-selected', 'true');
  await location.fill('/tm');
  await expect(alpha).toHaveCount(0);
  await location.fill('/');
  await expect(panel.locator('.files-row').filter({ hasText: 'alpha.txt' })).toHaveAttribute('aria-selected', 'false');

  await location.fill('/tm');
  const team = panel.locator('.files-row').filter({ hasText: 'team' });
  const tmp = panel.locator('.files-row').filter({ hasText: 'tmp' });
  await team.locator('[data-label="Owner"]').click();
  await tmp.locator('[data-label="Owner"]').click({ modifiers: ['Shift'] });
  await expect(team).toHaveAttribute('aria-selected', 'true');
  await expect(tmp).toHaveAttribute('aria-selected', 'true');
  await team.click({ button: 'right' });
  const selectionMenu = page.getByRole('menu', { name: 'Actions for 2 selected items', exact: true });
  await selectionMenu.getByRole('menuitem', { name: 'Copy', exact: true }).click();
  await panel.locator('.files-grid').evaluate(element => element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 500 })));
  await page.getByRole('menu', { name: 'Current folder actions' }).getByRole('menuitem', { name: 'Paste', exact: true }).click();
  await expect.poll(() => fixture.records.findLast(record => record.path.endsWith('/operations/prepare'))?.body).toEqual({
    kind: 'copy',
    sourceTokens: ['live-path-token:/team', 'live-path-token:/tmp'],
    destinationDirectoryToken: 'live-path-destination:/'
  });
});

// prove narrowing resets the virtual viewport
test('resets a large virtual window when a local suffix narrows the rows', async ({ page }) => {
  await page.setViewportSize({ width: 1_280, height: 800 });
  const { lists, panel } = await openFiles(page);
  const location = panel.getByRole('textbox', { name: 'Absolute path' });
  const grid = panel.getByRole('grid');
  await location.fill('/large/');
  await expect(grid).toHaveAttribute('aria-rowcount', '10001');
  await grid.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect(panel.getByRole('button', { name: 'file-09999.txt', exact: true })).toBeInViewport();
  const beforeSuffix = lists.requests.length;
  await location.fill('/large/file-00000.txt');
  await expect(panel.locator('.files-row .files-name')).toHaveText(['file-00000.txt']);
  await expect.poll(() => grid.evaluate(element => element.scrollTop)).toBe(0);
  await expect(grid).toHaveAttribute('aria-rowcount', '2');
  expect(lists.requests).toHaveLength(beforeSuffix);
});
