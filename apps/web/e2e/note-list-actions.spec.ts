import { expect, test, type Locator, type Page } from '@playwright/test';
import { installDashboardSocket } from './dashboard-socket-fixture.js';

const noteText = 'First line of the whole note.\n\n**Keep the original Markdown.**';
const noteTitle = 'Release handoff';
const lockedTitle = 'Locked reference';

type ClipboardWindow = Window & { __noteClipboard: string[]; __denyNoteClipboard?: boolean };
type ListedNote = { id: string; title: string; text: string; locked?: boolean; allWorkspaces?: boolean; attachments?: Array<{ name: string; size: number }> };

// mount one worktree with a composer and notes in two metadata states
async function mountNotes(page: Page, { inactiveDraft, notes = [
  { id: 'note-release-001', title: noteTitle, text: noteText },
  { id: 'note-reference-002', title: lockedTitle, text: 'Read this first.', locked: true, allWorkspaces: true }
] }: { inactiveDraft?: string; notes?: ListedNote[] } = {}) {
  const worktree = { id: 'cora', projectId: 'repo', label: 'Cora', path: '/worktrees/cora', main: true, detached: false, locked: false, available: true, pinned: true, order: 0, branch: 'main', launch: { kind: 'claude' } };
  const mutations: string[] = [];
  await installDashboardSocket(page);
  // an inactive worktree restores its own retained composer instead of an agent's
  if (inactiveDraft !== undefined) {
    await page.addInitScript(value => { localStorage.setItem('remote-agent-console:prompt-draft:worktree-prompt:cora', value); }, inactiveDraft);
  }
  // record the actual clipboard payload without depending on host permissions
  await page.addInitScript(() => {
    const writes: string[] = [];
    Object.defineProperty(window, '__noteClipboard', { value: writes });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      // keep each clipboard write for assertions
      writeText: async (value: string) => {
        // reject only when the test simulates denied permission
        if ((window as ClipboardWindow).__denyNoteClipboard) throw new DOMException('Clipboard denied', 'NotAllowedError');
        writes.push(value);
      }
    } });
  });
  // serve only the API boundaries used by the mounted workspace
  await page.route('**/api/**', async route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    // authenticate the local fixture
    if (pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    // expose the worktree schedule target with or without a launched agent
    if (pathname === '/api/dashboard') return route.fulfill({ json: {
      generation: 1,
      agents: inactiveDraft === undefined ? [{ id: 'agent-1', sessionId: 'socket:$1', home: worktree.path, worktreeId: worktree.id, worktreeLabel: worktree.label, projectId: worktree.projectId, kind: 'claude', title: 'Ready' }] : [],
      projects: [{ id: 'repo', label: 'Repo', mode: 'repository', available: true, worktrees: [worktree] }]
    } });
    // keep fixture socket authorization local
    if (pathname === '/api/dashboard/ticket' || pathname === '/api/panes/ticket') return route.fulfill({ json: { ticket: 'fixture-ticket' } });
    // start with an empty prompt history
    if (/^\/api\/agents\/agent-1\/(?:saved-prompts|queued-prompts|prompt-history)$/u.test(pathname)) return route.fulfill({ json: { prompts: [] } });
    // expose both stored notes
    if (pathname === '/api/worktrees/cora/notes' && request.method() === 'GET') return route.fulfill({ json: { notes } });
    // capture mutations that must not occur from opening or copying menu actions
    if (request.method() !== 'GET' && (pathname.startsWith('/api/worktrees/cora/notes') || pathname === '/api/agents/agent-1/prompt' || pathname === '/api/worktrees/cora/launch')) mutations.push(pathname);
    // acknowledge only an unlock of the selected reference note
    if (pathname === '/api/worktrees/cora/notes/note-reference-002/lock' && request.method() === 'PUT') {
      const note = notes.find(candidate => candidate.id === 'note-reference-002')!;
      note.locked = (request.postDataJSON() as { locked: boolean }).locked;
      return route.fulfill({ json: note });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto('/');
  const toggle = page.getByRole('button', { name: /^Notes \(\d+(?:; \d+ unsaved)?\)$/u });
  const list = page.getByLabel('Worktree notes');
  const menu = page.getByRole('menu', { name: 'Note actions', exact: true });
  return { toggle, list, menu, mutations };
}

// find a named action regardless of whether it exposes a checked state
function noteAction(menu: Locator, name: string) {
  return menu.getByRole('menuitem', { name, exact: true }).or(menu.getByRole('menuitemcheckbox', { name, exact: true }));
}

// expose pane and row actions without opening, sending or changing the stored note
test('right click shows note actions, copies the full note, and appends it to the draft', async ({ page }) => {
  const { toggle, list, menu, mutations } = await mountNotes(page);
  const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true });
  const pane = page.getByRole('dialog', { name: 'Note', exact: true });
  await prompt.fill('Keep this draft');
  await toggle.click();
  const row = list.getByRole('button', { name: noteTitle, exact: true });
  await row.click({ button: 'right' });

  // the row menu exposes both quick actions and actions available in the pane
  for (const name of ['Open note', 'Run note', 'Rename note', 'Lock note', 'Show in all workspaces', 'Attach files', 'Schedule note', 'Delete note']) {
    await expect(noteAction(menu, name)).toBeEnabled();
  }
  await noteAction(menu, 'Copy').click();
  await expect.poll(() => page.evaluate(() => (window as ClipboardWindow).__noteClipboard)).toEqual([noteText]);
  await expect(pane).toHaveCount(0);
  await expect(prompt).toHaveValue('Keep this draft');

  // reopen the list only if the context action dismissed its flyout
  if (!await list.isVisible()) await toggle.click();
  await row.click({ button: 'right' });
  await noteAction(menu, 'Add to prompt').click();
  await expect(prompt).toHaveValue(`Keep this draft\n\n${noteText}`);
  await expect(pane).toHaveCount(0);
  expect(mutations).toEqual([]);
});

// check the same append limit against both draft owners
for (const owner of ['live agent', 'inactive worktree']) {
  // count the separator and keep files and text unchanged on overflow
  test(`Add to prompt enforces the exact limit for the ${owner} draft`, async ({ page }) => {
    const fitting = 'x'.repeat(32_000 - 2 - noteText.length);
    const { toggle, list, menu, mutations } = await mountNotes(page, owner === 'inactive worktree' ? { inactiveDraft: fitting } : {});
    const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true });
    const attachment = page.getByRole('button', { name: 'Remove retained.txt', exact: true });
    await prompt.fill(fitting);
    await page.locator('.prompt input[type="file"]').setInputFiles({ name: 'retained.txt', mimeType: 'text/plain', buffer: Buffer.from('kept with the draft') });
    await toggle.click();
    const row = list.getByRole('button', { name: noteTitle, exact: true });
    await row.click({ button: 'right' });
    await noteAction(menu, 'Add to prompt').click();
    await expect(prompt).toHaveValue(`${fitting}\n\n${noteText}`);
    await expect(attachment).toBeVisible();

    const tooLong = `${fitting}y`;
    await prompt.fill(tooLong);
    await toggle.click();
    await row.click({ button: 'right' });
    await noteAction(menu, 'Add to prompt').click();
    await expect(list.getByRole('alert')).toContainText('32,000-character prompt limit');
    await expect(prompt).toHaveValue(tooLong);
    await expect(attachment).toBeVisible();
    expect(mutations).toEqual([]);
  });
}

// keep sharing state and deletion protection visible on a locked row
test('right click shows unlock and shared status while protecting a locked note from deletion', async ({ page }) => {
  const { toggle, list, menu, mutations } = await mountNotes(page);
  const pane = page.getByRole('dialog', { name: 'Note', exact: true });
  await toggle.click();
  await list.getByRole('button', { name: noteTitle, exact: true }).click();
  await expect(pane).toContainText('First line of the whole note.');
  await toggle.click();
  const row = list.getByRole('button', { name: lockedTitle, exact: true });
  await row.click({ button: 'right' });
  await expect(noteAction(menu, 'Unlock note')).toBeEnabled();
  await expect(noteAction(menu, 'Show in all workspaces')).toHaveAttribute('aria-checked', 'true');
  await expect(noteAction(menu, 'Delete note')).toBeDisabled();
  await noteAction(menu, 'Unlock note').click();
  await expect.poll(() => mutations).toEqual(['/api/worktrees/cora/notes/note-reference-002/lock']);
  await expect(pane).toContainText('First line of the whole note.');
  // the action targets the selected row while preserving the other open note
  if (!await list.isVisible()) await toggle.click();
  await expect(list.getByRole('button', { name: `Delete note: ${lockedTitle}`, exact: true })).toBeEnabled();
  await row.click({ button: 'right' });
  await expect(noteAction(menu, 'Delete note')).toBeEnabled();
  await noteAction(menu, 'Open note').click();
  await expect(pane).toContainText('Read this first.');
});

// scope changes affect the selected row and never replace the open draft
test('reorders the selected note only after its visibility change is confirmed', async ({ page }) => {
  const activeDraft = 'Keep this unsaved release draft';
  const reference = { id: 'note-reference-002', title: 'Shared reference', text: 'Stored reference', allWorkspaces: true };
  const release = { id: 'note-release-001', title: noteTitle, text: noteText };
  const { toggle, list, menu } = await mountNotes(page, { notes: [reference, release] });
  const pane = page.getByRole('dialog', { name: 'Note', exact: true });
  const preview = pane.getByRole('document', { name: 'Note preview' });
  const writes: Array<{ path: string; method: string; body: unknown }> = [];
  // retain the open note's unsaved changes through both visibility attempts
  await page.route('**/api/worktrees/cora/notes/note-release-001', route => route.fulfill({ status: 503 }));
  await page.route(/\/api\/worktrees\/cora\/notes\/[^/]+\/visibility$/u, async route => {
    const request = route.request();
    writes.push({ path: new URL(request.url()).pathname, method: request.method(), body: request.postDataJSON() });
    // fail the first change without committing anything
    if (writes.length === 1) return route.fulfill({ status: 503 });
    reference.allWorkspaces = false;
    return route.fulfill({ json: { ...reference, visibleHere: true } });
  });
  await toggle.click();
  await list.getByRole('button', { name: noteTitle, exact: true }).click();
  await preview.click();
  await pane.getByRole('textbox', { name: 'Note content' }).fill(activeDraft);
  await toggle.click();
  const rows = list.locator('.note-menu-name');
  const row = list.getByRole('button', { name: reference.title, exact: true });
  await expect(rows).toHaveText([release.title, reference.title]);
  await row.click({ button: 'right' });
  const changeVisibility = noteAction(menu, 'Show in all workspaces');
  await changeVisibility.click();
  await expect(list.getByRole('alert')).toContainText('Unable to change note visibility');
  await expect(rows).toHaveText([release.title, reference.title]);

  await row.click({ button: 'right' });
  await expect(changeVisibility).toHaveAttribute('aria-checked', 'true');
  await changeVisibility.click();
  await expect(rows).toHaveText([reference.title, release.title]);
  await expect(preview).toContainText(activeDraft);
  await expect(toggle).toHaveAccessibleName('Notes (2; 1 unsaved)');
  const expected = { path: '/api/worktrees/cora/notes/note-reference-002/visibility', method: 'PUT', body: { allWorkspaces: false } };
  expect(writes).toEqual([expected, expected]);
});

// inactive dirty note text wins over its stored copy without replacing another open note
test('copies and appends the unsaved text of an inactive note', async ({ page }) => {
  const savedReference = 'Stored reference';
  const unsavedReference = 'New text that could not be saved';
  const activeDraft = 'Keep this separate release draft';
  const { toggle, list, menu, mutations } = await mountNotes(page, { notes: [
    { id: 'note-release-001', title: noteTitle, text: noteText, attachments: [{ name: 'kept.txt', size: 16 }] },
    { id: 'note-reference-002', title: lockedTitle, text: savedReference, locked: true }
  ] });
  const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true });
  const pane = page.getByRole('dialog', { name: 'Note', exact: true });
  const preview = pane.getByRole('document', { name: 'Note preview' });
  const editor = pane.getByRole('textbox', { name: 'Note content' });
  // prevent either edit from changing the fixture's stored snapshot
  await page.route(/\/api\/worktrees\/cora\/notes\/note-(?:release-001|reference-002)$/u, route => route.fulfill({ status: 503 }));
  await prompt.fill('Prompt draft');
  await toggle.click();
  const row = list.getByRole('button', { name: lockedTitle, exact: true });
  await row.click();
  await expect(preview).toHaveText(savedReference);
  await preview.click();
  await editor.fill(unsavedReference);
  await expect(pane.getByRole('alert')).toHaveText('Unable to save');

  await toggle.click();
  await list.getByRole('button', { name: noteTitle, exact: true }).click();
  await preview.click();
  await editor.fill(activeDraft);
  await toggle.click();
  await row.click({ button: 'right' });
  await noteAction(menu, 'Copy').click();
  await expect.poll(() => page.evaluate(() => (window as ClipboardWindow).__noteClipboard)).toEqual([unsavedReference]);
  await row.click({ button: 'right' });
  await noteAction(menu, 'Add to prompt').click();
  await expect(prompt).toHaveValue(`Prompt draft\n\n${unsavedReference}`);
  await expect(preview).toHaveText(activeDraft);
  await expect(pane.getByRole('button', { name: 'Remove note attachment: kept.txt' })).toBeVisible();
  await expect(toggle).toHaveAccessibleName('Notes (2; 2 unsaved)');
  expect(mutations).toEqual([]);
});

// use the picker without changing the open note or composer draft
test('copies from the picker and reports clipboard denial in place', async ({ page }) => {
  const { toggle, list, menu, mutations } = await mountNotes(page);
  const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true });
  const pane = page.getByRole('dialog', { name: 'Note', exact: true });
  await prompt.fill('Retained draft');
  await toggle.click();
  await list.getByRole('button', { name: lockedTitle, exact: true }).click();
  await pane.getByRole('button', { name: /^Switch note/u }).click();
  const picker = page.getByRole('group', { name: 'Notes here' });
  const choice = picker.getByRole('button', { name: noteTitle, exact: true });
  await choice.click({ button: 'right' });
  await noteAction(menu, 'Copy').click();
  await expect.poll(() => page.evaluate(() => (window as ClipboardWindow).__noteClipboard)).toEqual([noteText]);

  // simulate a denied clipboard permission on the visible picker
  await page.evaluate(() => { (window as ClipboardWindow).__denyNoteClipboard = true; });
  await choice.click({ button: 'right' });
  await noteAction(menu, 'Copy').click();
  await expect(picker.getByRole('alert')).toContainText('Unable to copy note');
  await expect(pane).toContainText('Read this first.');
  await expect(prompt).toHaveValue('Retained draft');

  // a successful retry clears the error at the same surface
  await page.evaluate(() => { (window as ClipboardWindow).__denyNoteClipboard = false; });
  await choice.click({ button: 'right' });
  await noteAction(menu, 'Copy').click();
  await expect.poll(() => page.evaluate(() => (window as ClipboardWindow).__noteClipboard)).toEqual([noteText, noteText]);
  await expect(picker.getByRole('alert')).toHaveCount(0);

  // the contextual attachment action opens the selected note's actual file input
  await choice.click({ button: 'right' });
  const fileChooser = page.waitForEvent('filechooser');
  await noteAction(menu, 'Attach files').click();
  await (await fileChooser).setFiles([]);
  await expect(pane).toContainText('First line of the whole note.');
  expect(mutations).toEqual([]);
});

// do not switch notes or allow contextual writes during a pane dispatch
test('keeps context menu mutations disabled while a note is sending', async ({ page }) => {
  const { toggle, list, menu, mutations } = await mountNotes(page);
  const pane = page.getByRole('dialog', { name: 'Note', exact: true });
  let releaseSend!: () => void;
  const sending = new Promise<void>(resolve => { releaseSend = resolve; });
  // hold dispatch at the prompt boundary until the menu states have been checked
  await page.route('**/api/agents/agent-1/prompt', async route => {
    await sending;
    return route.fulfill({ status: 204 });
  });
  await toggle.click();
  await list.getByRole('button', { name: noteTitle, exact: true }).click();
  const dispatch = page.waitForRequest('**/api/agents/agent-1/prompt');
  await pane.getByRole('button', { name: 'Send note as prompt' }).click();
  try {
    await dispatch;
    await toggle.click();
    await list.locator('.note-row').filter({ hasText: lockedTitle }).click({ button: 'right' });
    // a hold or right click still offers nonmutating copy during dispatch
    await expect(noteAction(menu, 'Copy')).toBeEnabled();
    for (const name of ['Open note', 'Run note', 'Rename note', 'Unlock note', 'Show in all workspaces', 'Attach files', 'Schedule note', 'Delete note']) {
      await expect(noteAction(menu, name)).toBeDisabled();
    }
    await expect(pane).toContainText('First line of the whole note.');
    expect(mutations).toEqual([]);
  } finally {
    releaseSend();
  }
  await expect(pane.getByRole('button', { name: 'Note queued', exact: true })).toBeVisible();
});

// a pen release must not fall through to the viewport-clamped portal
test('pen hold leaves the clamped action under the release point untouched', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { toggle, list, menu, mutations } = await mountNotes(page);
  const pane = page.getByRole('dialog', { name: 'Note', exact: true });
  await toggle.click();
  const row = list.getByRole('button', { name: noteTitle, exact: true });
  const bounds = (await row.boundingBox())!;
  const point = { x: bounds.x + bounds.width - 2, y: bounds.y + bounds.height - 2 };
  const pen = await page.context().newCDPSession(page);
  await page.clock.install();
  await pen.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1, pointerType: 'pen' });
  await page.clock.runFor(1_000);
  await expect(menu).toBeVisible();
  // verify actual hit-testing beneath the held point before release
  expect(await menu.evaluate((element, { x, y }) => {
    const button = document.elementFromPoint(x, y)?.closest('button');
    return button instanceof HTMLButtonElement && element.contains(button) && !button.disabled;
  }, point)).toBe(true);
  await pen.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1, pointerType: 'pen' });
  await expect(menu).toBeVisible();
  await expect(pane).toHaveCount(0);
  expect(mutations).toEqual([]);
  await noteAction(menu, 'Copy').click();
  await expect.poll(() => page.evaluate(() => (window as ClipboardWindow).__noteClipboard)).toEqual([noteText]);
  await pen.detach();
});

// use browser-delivered touch input rather than a simulated contextmenu event
test.describe('note list touch', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  // a slow drag must not open actions, and releasing a successful hold must not open the note
  test('long press opens actions without stealing drag or ordinary tap', async ({ page }) => {
    const { toggle, list, menu } = await mountNotes(page);
    const pane = page.getByRole('dialog', { name: 'Note', exact: true });
    await toggle.tap();
    const row = list.getByRole('button', { name: noteTitle, exact: true });
    await expect(row).toBeVisible();

    const bounds = (await row.boundingBox())!;
    const point = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
    const touch = await page.context().newCDPSession(page);
    await page.clock.install();

    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...point, y: point.y + 35 }] });
    await page.clock.runFor(1_000);
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(menu).toHaveCount(0);
    await expect(pane).toHaveCount(0);

    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    await page.clock.runFor(1_000);
    await expect(noteAction(menu, 'Copy')).toBeVisible();
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(menu).toBeVisible();
    await expect(pane).toHaveCount(0);
    await noteAction(menu, 'Copy').tap();
    await expect.poll(() => page.evaluate(() => (window as ClipboardWindow).__noteClipboard)).toEqual([noteText]);

    // a fresh tap must still select the note after the long press guard clears
    if (!await list.isVisible()) await toggle.tap();
    await row.tap();
    await expect(pane).toBeVisible();
    await touch.detach();
  });

  // touch movement in the document can invalidate a hold without moving its contact
  test('scrolling and a second contact outside the row cancel a pending hold', async ({ page }) => {
    const notes = Array.from({ length: 14 }, (_, index) => {
      // provide enough rows for the flyout to overflow
      return { id: `scroll-note-${index}`, title: `Scroll note ${index}`, text: 'Stored note' };
    });
    const { toggle, list, menu } = await mountNotes(page, { notes });
    const pane = page.getByRole('dialog', { name: 'Note', exact: true });
    await toggle.tap();
    const row = list.getByRole('button', { name: 'Scroll note 0', exact: true });
    await expect(row).toBeVisible();
    const bounds = (await row.boundingBox())!;
    const first = { id: 1, x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
    const touch = await page.context().newCDPSession(page);
    await page.clock.install();

    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [first] });
    // acknowledge native scrolling before advancing the pending hold timer
    await list.evaluate(element => new Promise<void>(resolve => {
      // document capture cancels the hold before this target acknowledgement
      element.addEventListener('scroll', () => resolve(), { once: true });
      element.scrollBy(0, 72);
    }));
    expect(await list.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    await page.clock.runFor(1_000);
    await expect(menu).toHaveCount(0);
    await touch.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
    // finish resetting the list before testing a second contact
    await list.evaluate(element => new Promise<void>(resolve => {
      // avoid a delayed reset scroll canceling the next independent hold
      element.addEventListener('scroll', () => resolve(), { once: true });
      element.scrollTo(0, 0);
    }));

    const second = { id: 2, x: 4, y: 4 };
    expect(await row.evaluate((element, { x, y }) => !element.contains(document.elementFromPoint(x, y)), second)).toBe(true);
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [first] });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [first, second] });
    await page.clock.runFor(1_000);
    await expect(menu).toHaveCount(0);
    await touch.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
    await expect(pane).toHaveCount(0);

    await row.tap();
    await expect(pane).toContainText('Stored note');
    await touch.detach();
  });
});
