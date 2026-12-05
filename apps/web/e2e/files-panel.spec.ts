import { expect, test, type Locator, type Page } from '@playwright/test';
import { installPaneMock, pushBytes, seedPaneSize } from './pane-stream-mock.js';
import { filesFeedback, installFilesFixture } from './files-panel-fixture.js';

// open one authenticated worktree files fixture
async function openFiles(page: Page, entryCount?: number) {
  await installPaneMock(page);
  const fixture = await installFilesFixture(page, { entryCount });
  await page.goto('/');
  await seedPaneSize(page, 'agent-1', 80, 24);
  await pushBytes(page, 'agent-1', 'Ready\r\n');
  const toolbar = page.getByRole('region', { name: 'Workspace toolbar' });
  // reveal the folded Files action on phones
  if (await toolbar.getByRole('button', { name: 'Files', exact: true }).count() === 0) {
    await toolbar.getByRole('button', { name: 'More options', exact: true }).click();
  }
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  const panel = page.getByRole('region', { name: 'Files' });
  await expect(panel.getByRole('grid')).toBeVisible();
  return { fixture, panel };
}

// bound mounted rows while retaining every logical entry on desktop and phone
for (const width of [1_600, 390]) {
  // exercise the server's maximum listing through real scrolling
  test(`virtualizes a 10000-entry Files table at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const { panel } = await openFiles(page, 10_000);
    const grid = panel.getByRole('grid');
    const rows = grid.locator('.files-row');
    await expect(grid).toHaveAttribute('aria-busy', 'false');
    expect(await rows.count()).toBeLessThan(100);
    await expect(grid).toHaveAttribute('aria-rowcount', '10001');
    await expect(panel.getByRole('button', { name: 'file-00000.txt', exact: true })).toBeVisible();
    await grid.evaluate(element => { element.scrollTop = element.scrollHeight / 2; });
    await expect(panel.getByRole('button', { name: 'file-05000.txt', exact: true })).toBeVisible();
    expect(await rows.count()).toBeLessThan(100);
    await grid.evaluate(element => { element.scrollTop = element.scrollHeight; });
    const last = rows.filter({ hasText: 'file-09999.txt' });
    await expect(last).toBeInViewport();
    await expect(last).toHaveAttribute('aria-rowindex', '10001');
    await expect(last).toHaveCSS('border-bottom-width', '0px');
    expect(await rows.count()).toBeLessThan(100);
    // keep the header sticky and the page free of horizontal overflow
    const geometry = await grid.evaluate(element => ({ gridTop: element.getBoundingClientRect().top, headerTop: element.querySelector('.files-grid-head')!.getBoundingClientRect().top }));
    expect(Math.abs(geometry.headerTop - geometry.gridTop)).toBeLessThanOrEqual(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    const previousHeight = await grid.evaluate(element => element.clientHeight);
    await page.setViewportSize({ width, height: 550 });
    await expect.poll(() => grid.evaluate(element => element.clientHeight)).toBeLessThan(previousHeight);
    // a resize preserves the top offset, so revisit the new end of the scrollbar
    await grid.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await expect(last).toBeInViewport();
    expect(await rows.count()).toBeLessThan(100);
  });
}

// retain complete-list ranges and reset the viewport when its ordering or folder changes
test('keeps offscreen Files selections through scrolling and sorting', async ({ page }) => {
  await page.setViewportSize({ width: 1_600, height: 900 });
  const { panel } = await openFiles(page, 10_000);
  const grid = panel.getByRole('grid');
  const rows = grid.locator('.files-row');
  await rows.filter({ hasText: 'file-00000.txt' }).locator('[data-label="Owner"]').click();
  await grid.evaluate(element => { element.scrollTop = element.scrollHeight; });
  const last = rows.filter({ hasText: 'file-09999.txt' });
  await expect(last).toBeInViewport();
  await last.locator('[data-label="Owner"]').click({ modifiers: ['Shift'] });
  await last.click({ button: 'right' });
  await expect(page.getByRole('menu', { name: 'Actions for 10000 selected items', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await panel.getByRole('button', { name: 'Sort by Name', exact: true }).click();
  await expect(rows.first()).toContainText('file-09999.txt');
  await expect(rows.first()).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => grid.evaluate(element => element.scrollTop)).toBe(0);
  // a smaller destination cannot inherit a far-away virtual window
  const location = panel.getByRole('textbox', { name: 'Absolute path' });
  await location.fill('/home/ubuntu/project/sub');
  await location.press('Enter');
  await expect(panel.getByText('This folder is empty.', { exact: true })).toBeVisible();
  await expect(rows).toHaveCount(0);
});

// delayed scroll events from revealing the actions column must not close a new menu
test('keeps Files actions open after their trigger scrolls into view', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { panel } = await openFiles(page);
  const grid = panel.getByRole('grid');
  await panel.getByRole('button', { name: 'Actions for alpha.txt', exact: true }).click();
  await expect.poll(() => grid.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
  const menu = page.getByRole('menu', { name: 'Actions for alpha.txt', exact: true });
  await expect(menu).toBeVisible();
  await menu.getByRole('menuitem', { name: 'Copy', exact: true }).click();
  await expect(menu).toHaveCount(0);
});

// preserve keyboard continuity and avoid orphaned row-menu anchors
test('keeps Files keyboard focus across virtual windows and dismisses scrolled menus', async ({ page }) => {
  await page.setViewportSize({ width: 1_600, height: 900 });
  const { panel } = await openFiles(page, 10_000);
  const grid = panel.getByRole('grid');
  const rows = grid.locator('.files-row');
  const first = rows.filter({ hasText: 'file-00000.txt' });
  await first.getByRole('button', { name: 'Actions for file-00000.txt', exact: true }).focus();
  await grid.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect(rows.filter({ hasText: 'file-09999.txt' })).toBeInViewport();
  await expect(first.getByRole('button', { name: 'Actions for file-00000.txt', exact: true })).toBeFocused();
  expect(await rows.count()).toBeLessThan(100);
  await page.keyboard.press('Tab');
  const second = rows.filter({ hasText: 'file-00001.txt' });
  await expect(second).toBeFocused();
  await second.press('Shift+Tab');
  await expect(first.getByRole('button', { name: 'Actions for file-00000.txt', exact: true })).toBeFocused();
  await first.getByRole('button', { name: 'Actions for file-00000.txt', exact: true }).click();
  await expect(page.getByRole('menu', { name: 'Actions for file-00000.txt', exact: true })).toBeVisible();
  await grid.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect(page.getByRole('menu', { name: 'Actions for file-00000.txt', exact: true })).toHaveCount(0);
  await expect(rows.filter({ hasText: 'file-09999.txt' })).toBeInViewport();
});

// resize must dismiss orphaned row menus but retain still-mounted anchors
for (const [height, externalFocus] of [[850, false], [550, false], [550, true]] as const) {
  // open near the viewport edge before changing only its height
  test(`keeps Files row-menu lifecycle stable after resizing to ${height}px${externalFocus ? ' with external focus' : ''}`, async ({ page }) => {
    await page.setViewportSize({ width: 1_600, height: 900 });
    const { panel } = await openFiles(page, 10_000);
    const grid = panel.getByRole('grid');
    const trigger = panel.getByRole('button', { name: 'Actions for file-00019.txt', exact: true });
    await expect(trigger).toBeInViewport();
    await trigger.click();
    const menu = page.getByRole('menu', { name: 'Actions for file-00019.txt', exact: true });
    await expect(menu).toBeVisible();
    const previousHeight = await grid.evaluate(element => element.clientHeight);
    const scrollTop = await grid.evaluate(element => element.scrollTop);
    const location = panel.getByRole('textbox', { name: 'Absolute path' });
    // keyboard focus may already have left the portal without dismissing it
    if (externalFocus) { await location.focus(); await expect(menu).toBeVisible(); }
    await page.setViewportSize({ width: 1_600, height });
    await expect.poll(() => grid.evaluate(element => element.clientHeight)).toBeLessThan(previousHeight);
    // a large shrink evicts the trigger from the overscanned row window
    if (height === 550) {
      await expect(trigger).toHaveCount(0);
      await expect(menu).toHaveCount(0);
      await expect(externalFocus ? location : grid).toBeFocused();
    } else {
      await expect(trigger).toHaveCount(1);
      await expect(menu).toBeVisible();
    }
    expect(await grid.evaluate(element => element.scrollTop)).toBe(scrollTop);
    expect(await grid.locator('.files-row').count()).toBeLessThan(100);
  });
}

// preserve flush table geometry at desktop and phone widths
for (const width of [1_600, 768, 390, 320]) {
  // check the visible header and selection without tinted row surfaces
  test(`keeps the Files table flush and rows transparent at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const { panel } = await openFiles(page);
    const grid = panel.getByRole('grid');
    const rows = grid.locator('.files-row:not(.files-row-skeleton)');
    // preserve the same spacing when the split fills the workspace
    for (const expanded of [false, true]) {
      // expand only after checking the ordinary split
      if (expanded) {
        await panel.getByRole('button', { name: 'Expand files', exact: true }).click();
        await expect(panel.getByRole('button', { name: 'Restore files', exact: true })).toBeVisible();
      }
      // wait for the listing after an expanded panel remounts
      await expect(rows).toHaveCount(4);
      await expect(grid.getByRole('columnheader')).toHaveCount(6);
      // measure the same table header at every viewport width
      const geometry = await panel.evaluate(element => {
        const bounds = element.getBoundingClientRect();
        const gridBounds = element.querySelector('.files-grid')!.getBoundingClientRect();
        const header = element.querySelector('.panel-header')!.getBoundingClientRect();
        const contentHeader = element.querySelector('.files-grid-head')!;
        return {
          left: gridBounds.left - bounds.left,
          right: bounds.right - gridBounds.right,
          bottom: bounds.bottom - gridBounds.bottom,
          headerGap: contentHeader.getBoundingClientRect().top - header.bottom,
          rootFont: Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
        };
      });
      expect(Math.abs(geometry.left)).toBeLessThanOrEqual(1);
      expect(Math.abs(geometry.right)).toBeLessThanOrEqual(1);
      expect(Math.abs(geometry.bottom)).toBeLessThanOrEqual(1);
      expect(geometry.headerGap).toBeGreaterThanOrEqual(geometry.rootFont * .4 - 1);
      // keep square corners and horizontal table borders only
      await expect(grid).toHaveCSS('border-radius', '0px');
      await expect(grid).toHaveCSS('border-left-width', '0px');
      await expect(grid).toHaveCSS('border-right-width', '0px');
      await expect(grid).toHaveCSS('border-top-width', '1px');
      await expect(grid).toHaveCSS('border-bottom-width', '1px');
      await expect(grid).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(grid).toHaveCSS('background-image', 'none');
      await expect(rows.first()).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      const alpha = rows.filter({ hasText: 'alpha.txt' });
      await alpha.hover();
      await expect(alpha).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await alpha.locator('[data-label="Owner"]').click();
      await expect(alpha).toHaveAttribute('aria-selected', 'true');
      await expect(alpha).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(alpha).toHaveCSS('background-image', 'none');
      // keep the selected edge marker visible
      expect(await alpha.evaluate(element => getComputedStyle(element).boxShadow)).toContain('inset');
      // clear selection consistently before checking another split mode
      await alpha.locator('[data-label="Owner"]').click({ modifiers: ['Control'] });
      await expect(alpha).toHaveAttribute('aria-selected', 'false');
    }
  });
}

test('shows table skeletons for initial and refresh reads without exposing cached rows', async ({ page }) => {
  await page.setViewportSize({ width: 1_600, height: 900 });
  await installPaneMock(page);
  await installFilesFixture(page);
  let activeHold: { started: () => void; wait: Promise<void> } | undefined;
  // prepare one controlled listing response
  const holdNextList = () => {
    let started!: () => void;
    let release!: () => void;
    const began = new Promise<void>(resolve => { started = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    activeHold = { started, wait };
    return { began, release };
  };
  // pause only the explicitly armed list request
  await page.route('**/api/worktrees/cora/files/list', async route => {
    const hold = activeHold;
    activeHold = undefined;
    // preserve every unarmed fixture response
    if (hold !== undefined) { hold.started(); await hold.wait; }
    await route.fallback();
  });
  const initial = holdNextList();
  await page.goto('/');
  await seedPaneSize(page, 'agent-1', 80, 24);
  await pushBytes(page, 'agent-1', 'Ready\r\n');
  await page.getByRole('region', { name: 'Workspace toolbar' }).getByRole('button', { name: 'Files' }).click();
  await initial.began;
  const panel = page.getByRole('region', { name: 'Files' });
  const grid = panel.getByRole('grid');
  const loadingStatus = panel.getByRole('status', { includeHidden: true }).filter({ hasText: 'Loading files…' });
  await expect(loadingStatus).toHaveCount(1);
  await expect(grid).toHaveAttribute('aria-busy', 'true');
  expect(await loadingStatus.evaluate(element => element.closest('[role="grid"]') === null)).toBe(true);
  const directGridRoles = await grid.locator(':scope > *').evaluateAll(elements => elements.map(element => element.getAttribute('role')));
  expect(directGridRoles.every(role => role === 'row' || role === 'rowgroup')).toBe(true);
  await expect(grid.getByRole('columnheader', { name: 'Name' })).toBeVisible();
  await expect(grid.locator('.files-row-skeleton')).toHaveCount(4);
  expect(await grid.locator('.files-row-skeleton').evaluateAll(rows => rows.every(row => row.getAttribute('aria-hidden') === 'true'))).toBe(true);
  await expect(grid.locator('.files-row-skeleton').first().getByRole('gridcell', { includeHidden: true })).toHaveCount(6);
  await expect(grid.locator('.files-row-skeleton').first().locator('.skeleton')).toHaveCount(6);
  const skeletonCellCounts = await grid.locator('.files-row-skeleton').evaluateAll(rows => rows.map(row => row.querySelectorAll('[role="gridcell"] .skeleton').length));
  expect(skeletonCellCounts).toEqual([6, 6, 6, 6]);
  await expect(grid.locator('.files-row:not(.files-row-skeleton)')).toHaveCount(0);
  await expect(grid.locator('.progress-border')).toHaveCount(0);
  // capture the held table loading state on demand
  if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/files-desktop.png` });
  initial.release();
  await expect(grid.locator('.files-row:not(.files-row-skeleton)')).toHaveCount(4);

  const alpha = grid.locator('.files-row').filter({ hasText: 'alpha.txt' });
  await alpha.locator('[data-label="Owner"]').click();
  await grid.getByRole('button', { name: 'Sort by Size' }).click();
  await alpha.getByRole('button', { name: 'Actions for alpha.txt' }).click();
  await page.getByRole('menu', { name: 'Actions for alpha.txt' }).getByRole('menuitem', { name: 'Add to favorites' }).click();
  await expect(alpha.getByLabel('Favorite: available')).toBeVisible();

  const refresh = holdNextList();
  await panel.getByRole('button', { name: 'Refresh files' }).click();
  await refresh.began;
  await expect(loadingStatus).toHaveCount(1);
  await expect(grid).toHaveAttribute('aria-busy', 'true');
  expect(await loadingStatus.evaluate(element => element.closest('[role="grid"]') === null)).toBe(true);
  await expect(grid.locator('.files-row-skeleton')).toHaveCount(4);
  await expect(grid.locator('.files-row:not(.files-row-skeleton)')).toHaveCount(0);
  await expect(grid).not.toContainText('alpha.txt');
  await expect(grid.getByRole('columnheader', { name: 'Size' })).toHaveAttribute('aria-sort', 'ascending');
  await expect(panel.getByRole('button', { name: 'Refresh files' })).not.toHaveClass(/progress-/u);
  refresh.release();
  const refreshedAlpha = grid.locator('.files-row').filter({ hasText: 'alpha.txt' });
  await expect(refreshedAlpha).toHaveAttribute('aria-selected', 'true');
  await expect(refreshedAlpha.getByLabel('Favorite: available')).toBeVisible();
  await expect(grid.locator('.files-row-skeleton')).toHaveCount(0);
});

test('browses host paths, exposes metadata, selects rows and opens only file names', async ({ page }) => {
  const { fixture, panel } = await openFiles(page);
  const rows = panel.locator('.files-row');
  await expect(rows).toHaveCount(4);
  // directories sort above hidden and ordinary files
  await expect(rows.nth(0).getByRole('button', { name: 'sub', exact: true })).toBeVisible();
  await expect(rows.nth(1).getByRole('button', { name: '.hidden', exact: true })).toBeVisible();
  await expect(rows.filter({ hasText: 'alpha.txt' })).toContainText('ubuntu');
  await expect(rows.filter({ hasText: 'alpha.txt' })).toContainText('-rw-r--r--');
  await expect(rows.filter({ hasText: 'alpha.txt' })).toContainText('1.5 KB');

  // row bodies select without previewing
  const hidden = rows.filter({ hasText: '.hidden' });
  await hidden.locator('[role="gridcell"][data-label="Owner"]').click();
  await expect(hidden).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('region', { name: 'File preview' })).toHaveCount(0);
  const alpha = rows.filter({ hasText: 'alpha.txt' });
  await alpha.locator('[role="gridcell"][data-label="Owner"]').click({ modifiers: ['Control'] });
  await expect(alpha).toHaveAttribute('aria-selected', 'true');

  // an unmodified file-name click sends only its object token to the separate host preview route
  await alpha.getByRole('button', { name: 'alpha.txt', exact: true }).click();
  const preview = page.getByRole('region', { name: 'File preview' });
  await expect(preview.getByRole('button', { name: '‹ Files' })).toBeVisible();
  await expect(preview.getByText('outside root preview')).toBeVisible();
  expect(fixture.records.find(record => record.path.endsWith('/files/preview'))?.body).toEqual({ objectToken: 'object-token:alpha.txt:00000000' });
  await preview.getByRole('button', { name: '‹ Files' }).click();
  await expect(panel).toBeVisible();

  // one header path control replaces the title, breadcrumb and duplicate form
  const path = panel.getByRole('textbox', { name: 'Absolute path' });
  await expect(path).toHaveCount(1);
  await expect(path).toHaveValue('/home/ubuntu/project');
  await expect(panel.getByRole('button', { name: 'Go', exact: true })).toHaveCount(0);
  await expect(panel.locator('.files-breadcrumbs, .files-location, .files-toolbar, .files-favorites')).toHaveCount(0);
  const headerActions = panel.getByRole('toolbar', { name: 'Files actions' }).getByRole('button');
  await expect(headerActions.first()).toHaveAccessibleName('Go to parent folder');

  // folder-name activation and the leading parent action preserve place identity
  await panel.getByRole('button', { name: 'sub', exact: true }).click();
  await expect(panel.getByRole('grid', { name: 'Files in /home/ubuntu/project/sub' })).toBeVisible();
  expect(fixture.currentPath()).toBe('/home/ubuntu/project/sub');
  await expect(path).toHaveValue('/home/ubuntu/project/sub');
  await panel.getByRole('button', { name: 'Go to parent folder' }).click();
  await expect(rows).toHaveCount(4);

  // Enter navigates the editable header path outside the worktree
  await path.fill('/etc');
  await path.press('Enter');
  await expect(panel.getByRole('grid', { name: 'Files in /etc' })).toBeVisible();
  await expect(path).toHaveValue('/etc');
  expect(fixture.records.findLast(record => record.path.endsWith('/files/list'))?.body).toEqual({ path: '/etc' });
});

test('creates from the New flyout with destination tokens and explicit collision choices', async ({ page }) => {
  const { fixture, panel } = await openFiles(page);
  await panel.getByRole('button', { name: 'New', exact: true }).click();
  await page.getByRole('menu', { name: 'New file or folder' }).getByRole('menuitem', { name: 'New file', exact: true }).click();
  const create = page.getByRole('dialog', { name: 'Create file' });
  await create.getByRole('textbox', { name: 'Name' }).fill('existing.txt');
  await create.getByRole('button', { name: 'Create', exact: true }).click();
  const collision = page.getByRole('dialog', { name: 'Resolve name conflicts' });
  await expect(collision.getByRole('button', { name: 'Continue' })).toBeDisabled();
  await collision.getByLabel('Keep both').check();
  await collision.getByRole('button', { name: 'Continue' }).click();
  await expect(collision).toHaveCount(0);
  const prepared = fixture.records.find(record => record.path.endsWith('/operations/prepare') && (record.body as { kind?: string }).kind === 'create-file');
  expect(prepared?.body).toEqual({ kind: 'create-file', name: 'existing.txt', destinationDirectoryToken: 'directory:/home/ubuntu/project' });
  const execute = fixture.records.find(record => record.path.endsWith('/execute'));
  expect(execute?.body).toEqual({ decisions: { 'collision-record-0001': 'keep-both' } });
});

test('keeps a failed create preparation retryable while reporting it through the Files toast', async ({ page }) => {
  const { fixture, panel } = await openFiles(page);
  let attempts = 0;
  // fail only the first server preparation so the retained draft can retry
  await page.route('**/api/worktrees/cora/files/operations/prepare', async route => {
    attempts += 1;
    // preserve the fixture response for the explicit retry
    if (attempts > 1) { await route.fallback(); return; }
    await route.fulfill({ status: 409, json: { error: { code: 'stale_destination', message: 'The destination changed. Try again.' } } });
  });
  await panel.getByRole('button', { name: 'New', exact: true }).click();
  await page.getByRole('menu', { name: 'New file or folder' }).getByRole('menuitem', { name: 'New file', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Create file' });
  const name = dialog.getByRole('textbox', { name: 'Name' });

  // keep purely local filename validation beside its field
  await name.fill('../invalid');
  await expect(dialog.getByRole('alert')).toContainText('Use a single filename without control characters or slashes.');
  await expect(filesFeedback(page, 'error')).toHaveCount(0);
  await name.fill('retry.txt');
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();

  const failure = filesFeedback(page, 'error');
  await expect(failure).toContainText('Files');
  await expect(failure).toContainText('The destination changed. Try again.');
  await expect(dialog).toBeVisible();
  await expect(name).toHaveValue('retry.txt');
  await expect(dialog.locator('.files-dialog-error')).toHaveCount(0);

  // require the global error toast to remain clickable above the retained modal
  await failure.getByRole('button', { name: 'Dismiss operation status' }).click();
  await expect(failure).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(name).toHaveValue('retry.txt');
  // return pointer dismissal focus to the retained modal boundary
  expect(await dialog.evaluate(element => element.contains(document.activeElement))).toBe(true);
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const completed = filesFeedback(page, 'success');
  await expect(completed).toContainText('Files');
  await expect(completed).toContainText('1 of 1 items completed.');
  expect(attempts).toBe(2);
  expect(fixture.records.findLast(record => record.path.endsWith('/operations/prepare'))?.body).toEqual({ kind: 'create-file', name: 'retry.txt', destinationDirectoryToken: 'directory:/home/ubuntu/project' });
});

// reach one target through the modal's bounded keyboard cycle
async function tabToModalControl(page: Page, target: Locator): Promise<void> {
  // cycle no farther than the dialog's small control set
  for (let press = 0; press < 8; press += 1) {
    await page.keyboard.press('Tab');
    // stop when the requested modal control owns focus
    if (await target.evaluate(element => element === document.activeElement)) return;
  }
}

// cover the same modal-local keyboard dismissal on desktop and phone
for (const width of [1_280, 390]) {
  test(`dismisses a retryable Files error from inside its modal by keyboard at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const { panel } = await openFiles(page);
    let attempts = 0;
    // fail only the first explicit create preparation
    await page.route('**/api/worktrees/cora/files/operations/prepare', async route => {
      attempts += 1;
      // preserve the fixture response for the deliberate keyboard retry
      if (attempts > 1) { await route.fallback(); return; }
      await route.fulfill({ status: 409, json: { error: { code: 'stale_destination', message: 'The destination changed. Try again.' } } });
    });
    await panel.getByRole('button', { name: 'New', exact: true }).click();
    await page.getByRole('menu', { name: 'New file or folder' }).getByRole('menuitem', { name: 'New file', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Create file' });
    const name = dialog.getByRole('textbox', { name: 'Name' });
    await name.fill('retry.txt');
    await name.press('Enter');
    const rootToast = page.locator('body > .toast-region .operation-feedback.error');
    await expect(rootToast).toContainText('The destination changed. Try again.');
    const localDismiss = dialog.getByRole('button', { name: 'Dismiss operation status' });
    await expect(localDismiss).toBeVisible();
    await name.focus();
    await tabToModalControl(page, localDismiss);
    await expect(localDismiss).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(rootToast).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await expect(name).toHaveValue('retry.txt');
    await name.focus();
    await name.press('Enter');
    await expect(dialog).toHaveCount(0);
    await expect(filesFeedback(page, 'success')).toContainText('1 of 1 items completed.');
    expect(attempts).toBe(2);
  });
}

// retain pending operation feedback until one held poll reaches terminal state
test('replaces held operation pending feedback with terminal success', async ({ page }) => {
  const { panel } = await openFiles(page);
  let releasePoll!: () => void;
  let markPollStarted!: () => void;
  const pollGate = new Promise<void>(resolve => { releasePoll = resolve; });
  const pollStarted = new Promise<void>(resolve => { markPollStarted = resolve; });
  // start one operation in a nonterminal state
  await page.route(/\/api\/worktrees\/cora\/files\/operations\/operation-\d{16}\/execute$/u, async route => {
    const operationId = new URL(route.request().url()).pathname.split('/').at(-2)!;
    await route.fulfill({ status: 202, json: { operationId, kind: 'rename', state: 'running', phase: 'execute', completedItems: 0, totalItems: 1, bytesCompleted: 0, bytesTotal: 0, results: [] } });
  });
  // hold its first poll until pending feedback is observed
  await page.route(/\/api\/worktrees\/cora\/files\/operations\/operation-\d{16}$/u, async route => {
    markPollStarted();
    await pollGate;
    const operationId = new URL(route.request().url()).pathname.split('/').at(-1)!;
    await route.fulfill({ json: { operationId, kind: 'rename', state: 'completed', phase: 'complete', completedItems: 1, totalItems: 1, bytesCompleted: 0, bytesTotal: 0, results: [] } });
  });
  const alpha = panel.locator('.files-row').filter({ hasText: 'alpha.txt' });
  await alpha.getByRole('button', { name: 'Actions for alpha.txt' }).click();
  await page.getByRole('menu', { name: 'Actions for alpha.txt' }).getByRole('menuitem', { name: 'Rename', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Rename alpha.txt' });
  await dialog.getByRole('textbox', { name: 'Name' }).fill('held.txt');
  await dialog.getByRole('button', { name: 'Rename', exact: true }).click();
  await pollStarted;
  const pending = filesFeedback(page, 'pending');
  await expect(pending).toHaveRole('status');
  await expect(pending).toHaveAttribute('aria-busy', 'true');
  await expect(pending).toContainText('Working on 1 item…');
  await expect(panel.locator('.files-progress')).toHaveCount(0);
  await expect.poll(() => page.locator('body > .toast-region').evaluate(element => getComputedStyle(element).zIndex)).toBe('298');
  releasePoll();
  await expect(filesFeedback(page, 'success')).toContainText('1 of 1 items completed.');
  await expect(pending).toHaveCount(0);
});

// retain raw payload coverage while holding upload and download completion
test('replaces held upload and download pending feedback while retaining their payloads', async ({ page }) => {
  const { fixture, panel } = await openFiles(page);
  let releaseUpload!: () => void;
  let markUploadStarted!: () => void;
  const uploadGate = new Promise<void>(resolve => { releaseUpload = resolve; });
  const uploadStarted = new Promise<void>(resolve => { markUploadStarted = resolve; });
  let releaseDownload!: () => void;
  let markDownloadStarted!: () => void;
  const downloadGate = new Promise<void>(resolve => { releaseDownload = resolve; });
  const downloadStarted = new Promise<void>(resolve => { markDownloadStarted = resolve; });
  // hold raw upload completion behind its pending state
  await page.route('**/api/worktrees/cora/files/uploads/upload-record-0001/file-0', async route => {
    markUploadStarted();
    await uploadGate;
    await route.fallback();
  });
  // hold download completion behind its pending state
  await page.route('**/api/worktrees/cora/files/downloads/download-record-0001/status', async route => {
    markDownloadStarted();
    await downloadGate;
    await route.fallback();
  });
  const favoriteReadsBeforeUpload = fixture.records.filter(record => record.path.endsWith('/file-favorites') && record.method === 'GET').length;
  await expect(panel.getByRole('button', { name: 'Upload files' })).toBeVisible();
  const chooserPromise = page.waitForEvent('filechooser');
  await panel.getByRole('button', { name: 'Upload files' }).click();
  const chooser = await chooserPromise;
  await chooser.setFiles({ name: 'raw.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([0, 255, 1, 2]) });
  await uploadStarted;
  const uploadPending = filesFeedback(page, 'pending');
  await expect(uploadPending).toHaveRole('status');
  await expect(uploadPending).toHaveAttribute('aria-busy', 'true');
  await expect(uploadPending).toContainText(/raw\.bin: uploading|Uploading 1 file/u);
  await expect(panel.locator('.files-upload-status')).toHaveCount(0);
  releaseUpload();
  const uploadComplete = filesFeedback(page, 'success');
  await expect(uploadComplete).toContainText('Files');
  await expect(uploadComplete).toContainText('Uploaded 1 file.');
  await expect(uploadPending).toHaveCount(0);
  const uploadPrepare = fixture.records.find(record => record.path.endsWith('/uploads/prepare'));
  expect(uploadPrepare?.body).toEqual({ destinationDirectoryToken: 'directory:/home/ubuntu/project', files: [{ clientId: 'file-0', name: 'raw.bin', size: 4 }] });
  const raw = fixture.records.find(record => record.path.endsWith('/uploads/upload-record-0001/file-0'));
  expect(raw?.headers['x-files-upload-token']).toBe('upload-token');
  expect([...raw!.bytes!]).toEqual([0, 255, 1, 2]);
  expect(fixture.records.filter(record => record.path.endsWith('/file-favorites') && record.method === 'GET').length).toBeGreaterThan(favoriteReadsBeforeUpload);

  const alpha = panel.locator('.files-row').filter({ hasText: 'alpha.txt' });
  await alpha.getByRole('button', { name: 'Actions for alpha.txt' }).click();
  await page.getByRole('menu', { name: 'Actions for alpha.txt' }).getByRole('menuitem', { name: 'Add to favorites' }).click();
  const favoritePut = fixture.records.find(record => record.path === '/api/worktrees/cora/file-favorites' && record.method === 'PUT');
  expect(favoritePut?.body).toEqual({ objectToken: 'object-token:alpha.txt:00000000' });

  const downloadPromise = page.waitForEvent('download');
  await alpha.getByRole('button', { name: 'Actions for alpha.txt' }).click();
  await page.getByRole('menu', { name: 'Actions for alpha.txt' }).getByRole('menuitem', { name: 'Download', exact: true }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe('alpha.txt');
  await downloadStarted;
  const downloadPending = filesFeedback(page, 'pending');
  await expect(downloadPending).toHaveRole('status');
  await expect(downloadPending).toHaveAttribute('aria-busy', 'true');
  await expect(downloadPending).toContainText('Downloading alpha.txt…');
  releaseDownload();
  const downloadComplete = filesFeedback(page, 'success');
  await expect(downloadComplete).toContainText('Files');
  await expect(downloadComplete).toContainText('Downloaded alpha.txt.');
  await expect(downloadPending).toHaveCount(0);
  expect(fixture.records.find(record => record.path.endsWith('/files/downloads') && record.method === 'POST')?.body).toEqual({ objectTokens: ['object-token:alpha.txt:00000000'] });
});

test('keeps a newer favorite mutation when the initial read finishes late', async ({ page }) => {
  await installPaneMock(page);
  const fixture = await installFilesFixture(page);
  const delayed = fixture.holdNextFavoriteRead();
  await page.goto('/');
  await seedPaneSize(page, 'agent-1', 80, 24);
  await pushBytes(page, 'agent-1', 'Ready\r\n');
  await page.getByRole('region', { name: 'Workspace toolbar' }).getByRole('button', { name: 'Files' }).click();
  await delayed.started;
  const panel = page.getByRole('region', { name: 'Files' });
  const alpha = panel.locator('.files-row').filter({ hasText: 'alpha.txt' });
  await alpha.getByRole('button', { name: 'Actions for alpha.txt' }).click();
  await page.getByRole('menu', { name: 'Actions for alpha.txt' }).getByRole('menuitem', { name: 'Add to favorites' }).click();
  await expect(alpha.getByLabel('Favorite: available')).toBeVisible();
  delayed.release();
  await delayed.finished;
  await panel.getByRole('button', { name: 'Favorites' }).click();
  await expect(page.getByRole('menu', { name: 'Favorites' }).getByRole('menuitem', { name: /alpha\.txt/u })).toBeVisible();
});

// keep newer refresh failures ahead of their operation's terminal result
test('keeps a held refresh error ahead of terminal operation success', async ({ page }) => {
  const { fixture, panel } = await openFiles(page);
  let releaseListing!: () => void;
  let markListingStarted!: () => void;
  const listingGate = new Promise<void>(resolve => { releaseListing = resolve; });
  const listingStarted = new Promise<void>(resolve => { markListingStarted = resolve; });
  // hold only the post-operation listing after initial Files setup
  await page.route('**/api/worktrees/cora/files/list', async route => {
    markListingStarted();
    await listingGate;
    await route.fallback();
  });
  fixture.queueFavoriteRead({ json: { favorites: [null] } });
  const alpha = panel.locator('.files-row').filter({ hasText: 'alpha.txt' });
  await alpha.getByRole('button', { name: 'Actions for alpha.txt' }).click();
  await page.getByRole('menu', { name: 'Actions for alpha.txt' }).getByRole('menuitem', { name: 'Rename', exact: true }).click();
  const rename = page.getByRole('dialog', { name: 'Rename alpha.txt' });
  await rename.getByRole('textbox', { name: 'Name' }).fill('renamed-alpha.txt');
  await rename.getByRole('button', { name: 'Rename', exact: true }).click();
  await listingStarted;
  const refreshFailure = filesFeedback(page, 'error');
  await expect(refreshFailure).toContainText('The favorites response was invalid.');
  await expect(panel.getByRole('grid')).toHaveAttribute('aria-busy', 'true');
  releaseListing();
  await expect(panel.getByRole('grid')).toHaveAttribute('aria-busy', 'false');
  await expect(refreshFailure).toContainText('The favorites response was invalid.');
  await expect(filesFeedback(page, 'success')).toHaveCount(0);
});

// preserve refresh-error priority across a Files panel lifecycle
test('keeps a held refresh error through a Files remount', async ({ page }) => {
  const { fixture, panel } = await openFiles(page);
  const delayedFavorites = fixture.holdNextFavoriteRead();
  let releaseListing!: () => void;
  let markListingStarted!: () => void;
  const listingGate = new Promise<void>(resolve => { releaseListing = resolve; });
  const listingStarted = new Promise<void>(resolve => { markListingStarted = resolve; });
  // hold only the post-operation listing after initial Files setup
  await page.route('**/api/worktrees/cora/files/list', async route => {
    markListingStarted();
    await listingGate;
    await route.fallback();
  });
  fixture.queueFavoriteRead({ json: { favorites: [null] } });
  const alpha = panel.locator('.files-row').filter({ hasText: 'alpha.txt' });
  await alpha.getByRole('button', { name: 'Actions for alpha.txt' }).click();
  await page.getByRole('menu', { name: 'Actions for alpha.txt' }).getByRole('menuitem', { name: 'Rename', exact: true }).click();
  const rename = page.getByRole('dialog', { name: 'Rename alpha.txt' });
  await rename.getByRole('textbox', { name: 'Name' }).fill('remounted-alpha.txt');
  await rename.getByRole('button', { name: 'Rename', exact: true }).click();
  await Promise.all([listingStarted, delayedFavorites.started]);
  await expect(panel.getByRole('grid')).toHaveAttribute('aria-busy', 'true');
  await panel.getByRole('button', { name: 'Close files' }).click();
  await expect(panel).toHaveCount(0);
  await page.getByRole('region', { name: 'Workspace toolbar' }).getByRole('button', { name: 'Files', exact: true }).click();
  const reopened = page.getByRole('region', { name: 'Files' });
  await expect(reopened).toBeVisible();
  delayedFavorites.release();
  await delayedFavorites.finished;
  const refreshFailure = filesFeedback(page, 'error');
  await expect(refreshFailure).toContainText('The favorites response was invalid.');
  releaseListing();
  await expect(reopened.getByRole('grid')).toHaveAttribute('aria-busy', 'false');
  await expect(refreshFailure).toContainText('The favorites response was invalid.');
  await expect(filesFeedback(page, 'success')).toHaveCount(0);
});

// retain both terminal operation failure and newer refresh failure detail
test('combines a partial operation result with its held refresh error', async ({ page }) => {
  const { fixture, panel } = await openFiles(page);
  let releaseListing!: () => void;
  let markListingStarted!: () => void;
  const listingGate = new Promise<void>(resolve => { releaseListing = resolve; });
  const listingStarted = new Promise<void>(resolve => { markListingStarted = resolve; });
  // return one truthful partial terminal result
  await page.route(/\/api\/worktrees\/cora\/files\/operations\/operation-\d{16}\/execute$/u, async route => {
    const operationId = new URL(route.request().url()).pathname.split('/').at(-2)!;
    await route.fulfill({ status: 202, json: { operationId, kind: 'rename', state: 'partial', phase: 'complete', completedItems: 0, totalItems: 1, bytesCompleted: 0, bytesTotal: 0, results: [{ outcome: 'failed', sourcePath: '/home/ubuntu/project/alpha.txt', destinationPath: '/home/ubuntu/project/partial-alpha.txt', code: 'stale_object', message: 'The source changed.' }] } });
  });
  // hold the companion listing while favorites fail first
  await page.route('**/api/worktrees/cora/files/list', async route => {
    markListingStarted();
    await listingGate;
    await route.fallback();
  });
  fixture.queueFavoriteRead({ json: { favorites: [null] } });
  const alpha = panel.locator('.files-row').filter({ hasText: 'alpha.txt' });
  await alpha.getByRole('button', { name: 'Actions for alpha.txt' }).click();
  await page.getByRole('menu', { name: 'Actions for alpha.txt' }).getByRole('menuitem', { name: 'Rename', exact: true }).click();
  const rename = page.getByRole('dialog', { name: 'Rename alpha.txt' });
  await rename.getByRole('textbox', { name: 'Name' }).fill('partial-alpha.txt');
  await rename.getByRole('button', { name: 'Rename', exact: true }).click();
  await listingStarted;
  const refreshFailure = filesFeedback(page, 'error');
  await expect(refreshFailure).toContainText('The favorites response was invalid.');
  releaseListing();
  const combinedFailure = filesFeedback(page, 'error');
  await expect(combinedFailure).toContainText('0 of 1 items completed. 1 failed.');
  await expect(combinedFailure).toContainText('The favorites response was invalid.');
  await expect(filesFeedback(page, 'success')).toHaveCount(0);
});

// acknowledge one controller error for the persistent workspace lifetime
test('does not replay a dismissed Files error after remount without a new failure', async ({ page }) => {
  const { fixture, panel } = await openFiles(page);
  fixture.queueFavoriteRead({ json: { favorites: [null] } });
  await panel.getByRole('button', { name: 'Refresh files' }).click();
  const failure = filesFeedback(page, 'error');
  await expect(failure).toContainText('The favorites response was invalid.');
  const favoriteReadsAfterFailure = fixture.records.filter(record => record.path.endsWith('/file-favorites') && record.method === 'GET').length;
  await failure.getByRole('button', { name: 'Dismiss operation status' }).click();
  await expect(failure).toHaveCount(0);
  await panel.getByRole('button', { name: 'Close files' }).click();
  await expect(panel).toHaveCount(0);
  await page.getByRole('region', { name: 'Workspace toolbar' }).getByRole('button', { name: 'Files', exact: true }).click();
  const reopened = page.getByRole('region', { name: 'Files' });
  await expect(reopened).toBeVisible();
  await expect(page.locator('body > .toast-region .operation-feedback')).toHaveCount(0);
  expect(fixture.records.filter(record => record.path.endsWith('/file-favorites') && record.method === 'GET')).toHaveLength(favoriteReadsAfterFailure);

  // publish only a genuinely new failure after remount
  fixture.queueFavoriteRead({ json: { favorites: [null] } });
  await reopened.getByRole('button', { name: 'Refresh files' }).click();
  await expect(filesFeedback(page, 'error')).toContainText('The favorites response was invalid.');
  expect(fixture.records.filter(record => record.path.endsWith('/file-favorites') && record.method === 'GET')).toHaveLength(favoriteReadsAfterFailure + 1);
});

test('refreshes rewritten favorites after rename and prioritizes a later refresh failure', async ({ page }) => {
  const { fixture, panel } = await openFiles(page);
  const alpha = panel.locator('.files-row').filter({ hasText: 'alpha.txt' });
  await alpha.getByRole('button', { name: 'Actions for alpha.txt' }).click();
  await page.getByRole('menu', { name: 'Actions for alpha.txt' }).getByRole('menuitem', { name: 'Add to favorites' }).click();
  await expect(alpha.getByLabel('Favorite: available')).toBeVisible();

  // rename one favorite and require its server-rewritten menu entry
  await alpha.getByRole('button', { name: 'Actions for alpha.txt' }).click();
  await page.getByRole('menu', { name: 'Actions for alpha.txt' }).getByRole('menuitem', { name: 'Rename' }).click();
  const renameAlpha = page.getByRole('dialog', { name: 'Rename alpha.txt' });
  await renameAlpha.getByRole('textbox', { name: 'Name' }).fill('renamed.txt');
  await renameAlpha.getByRole('button', { name: 'Rename', exact: true }).click();
  const completed = filesFeedback(page, 'success');
  await expect(completed).toContainText('Files');
  await expect(completed).toContainText('1 of 1 items completed.');
  await panel.getByRole('button', { name: 'Favorites' }).click();
  await expect(page.getByRole('menu', { name: 'Favorites' }).getByRole('menuitem', { name: /renamed\.txt/u })).toBeVisible();
  await page.keyboard.press('Escape');

  // replace the operation completion with the higher-priority invalid refresh
  fixture.queueFavoriteRead({ json: { favorites: [null] } });
  const zeta = panel.locator('.files-row').filter({ hasText: 'zeta.bin' });
  await zeta.getByRole('button', { name: 'Actions for zeta.bin' }).click();
  await page.getByRole('menu', { name: 'Actions for zeta.bin' }).getByRole('menuitem', { name: 'Rename' }).click();
  const renameZeta = page.getByRole('dialog', { name: 'Rename zeta.bin' });
  await renameZeta.getByRole('textbox', { name: 'Name' }).fill('renamed-zeta.bin');
  await renameZeta.getByRole('button', { name: 'Rename', exact: true }).click();
  const refreshFailure = filesFeedback(page, 'error');
  await expect(refreshFailure).toContainText('Files');
  await expect(refreshFailure).toContainText('The favorites response was invalid.');
  await expect(filesFeedback(page, 'success')).toHaveCount(0);
  const renamePrepares = fixture.records.filter(record => record.path.endsWith('/operations/prepare') && (record.body as { kind?: string }).kind === 'rename');
  expect(renamePrepares.at(-1)?.body).toEqual({ kind: 'rename', sourceToken: 'object-token:zeta.bin:00000000', newName: 'renamed-zeta.bin', destinationDirectoryToken: 'directory:/home/ubuntu/project' });
  expect(fixture.records.filter(record => record.path.endsWith('/execute'))).toHaveLength(2);

  // dismiss once and do not recreate the same error for unrelated panel rerenders
  await refreshFailure.getByRole('button', { name: 'Dismiss operation status' }).click();
  await expect(page.locator('body > .toast-region .operation-feedback')).toHaveCount(0);
  await zeta.locator('[data-label="Owner"]').click();
  await zeta.getByRole('button', { name: 'Actions for zeta.bin' }).click();
  await expect(page.locator('body > .toast-region .operation-feedback')).toHaveCount(0);
  await page.keyboard.press('Escape');

  // a fresh failed retry creates a new error event
  fixture.queueFavoriteRead({ json: { favorites: [null] } });
  await page.setViewportSize({ width: 900, height: 720 });
  const actions = panel.getByRole('toolbar', { name: 'Files actions' });
  await actions.getByRole('button', { name: 'More files actions' }).click();
  await page.getByRole('group', { name: 'More files actions' }).getByRole('button', { name: 'Refresh files' }).click();
  const retriedFailure = filesFeedback(page, 'error');
  await expect(retriedFailure).toContainText('The favorites response was invalid.');

  // a later successful retry does not erase the historical persistent error
  const favoriteReadsBeforeRecovery = fixture.records.filter(record => record.path.endsWith('/file-favorites') && record.method === 'GET').length;
  await actions.getByRole('button', { name: 'More files actions' }).click();
  await page.getByRole('group', { name: 'More files actions' }).getByRole('button', { name: 'Refresh files' }).click();
  await expect.poll(() => fixture.records.filter(record => record.path.endsWith('/file-favorites') && record.method === 'GET').length).toBeGreaterThan(favoriteReadsBeforeRecovery);
  await expect(panel.getByRole('grid')).toHaveAttribute('aria-busy', 'false');
  await expect(retriedFailure).toContainText('The favorites response was invalid.');
  await retriedFailure.getByRole('button', { name: 'Dismiss operation status' }).click();
  await panel.getByRole('button', { name: 'Favorites' }).click();
  await page.getByRole('menu', { name: 'Favorites' }).getByRole('menuitem', { name: /renamed\.txt/u }).click();
  await expect(page.getByRole('region', { name: 'File preview' }).getByText('outside root preview')).toBeVisible();
  expect(fixture.records.findLast(record => record.path.endsWith('/files/preview'))?.body).toEqual({ objectToken: 'object-token:renamed.txt:00000000' });
});
