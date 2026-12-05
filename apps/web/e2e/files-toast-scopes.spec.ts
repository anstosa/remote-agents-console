import { expect, test, type Page } from '@playwright/test';
import { filesFeedback } from './files-panel-fixture.js';
import { installPaneMock } from './pane-stream-mock.js';

// describe one deterministic file entry for both workspaces
const fileEntry = (place: string) => ({
  name: 'alpha.txt',
  hostPath: `/worktrees/${place}/alpha.txt`,
  kind: 'file',
  owner: { uid: 1000, label: 'ubuntu' },
  permissions: '-rw-r--r--',
  mode: 0o100644,
  modifiedAt: '2026-10-06T12:34:00.000Z',
  size: 1536,
  objectToken: `object-token:${place}:alpha:00000000`,
});

// open Files for the currently selected workspace
async function openFiles(page: Page) {
  await page.getByRole('region', { name: 'Workspace toolbar' }).getByRole('button', { name: 'Files', exact: true }).click();
  const panel = page.getByRole('region', { name: 'Files' });
  await expect(panel.getByRole('grid')).toBeVisible();
  return panel;
}

// keep each workspace's latest Files feedback independent
test('retains active Files feedback while another workspace operation finishes', async ({ page }) => {
  await installPaneMock(page);
  let releaseCora!: () => void;
  let markCoraStarted!: () => void;
  let markCoraFinished!: () => void;
  let markCoraRefreshed!: () => void;
  const coraGate = new Promise<void>(resolve => { releaseCora = resolve; });
  const coraStarted = new Promise<void>(resolve => { markCoraStarted = resolve; });
  const coraFinished = new Promise<void>(resolve => { markCoraFinished = resolve; });
  const coraRefreshed = new Promise<void>(resolve => { markCoraRefreshed = resolve; });
  let coraLists = 0;
  let coraFavorites = 0;
  // resolve after both post-operation refresh reads finish
  const completeCoraRefresh = () => {
    // ignore the initial Files reads
    if (coraLists > 1 && coraFavorites > 1) markCoraRefreshed();
  };
  // provide two isolated agent workspaces and one held Cora operation
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const placeMatch = /^\/api\/worktrees\/(cora|owen)(?:\/|$)/u.exec(url.pathname);
    const place = placeMatch?.[1];
    // serve the authenticated two-workspace console
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Files scope test' } });
    // expose both retained workspace scopes
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, agents: [
      { id: 'agent-cora', sessionId: 'socket:$1', home: '/worktrees/cora', placeId: 'cora', worktreeId: 'cora', worktreeLabel: 'Cora', worktreeOrder: 0, title: 'Ready', branch: 'main', queuedPromptCount: 0 },
      { id: 'agent-owen', sessionId: 'socket:$2', home: '/worktrees/owen', placeId: 'owen', worktreeId: 'owen', worktreeLabel: 'Owen', worktreeOrder: 1, title: 'Ready', branch: 'main', queuedPromptCount: 0 },
    ], projects: [] } });
    // disable push enrollment
    if (url.pathname === '/api/push/public-key') return route.fulfill({ json: {} });
    // authorize the shared pane socket
    if (url.pathname === '/api/panes/ticket') return route.fulfill({ json: { ticket: 'pane-ticket' } });
    // provide empty prompt collections
    if (/^\/api\/agents\/agent-(?:cora|owen)\/(?:saved-prompts|prompt-history|queued-prompts)$/u.test(url.pathname)) return route.fulfill({ json: { prompts: [] } });
    // provide empty message attachments
    if (/^\/api\/agents\/agent-(?:cora|owen)\/message-files$/u.test(url.pathname)) return route.fulfill({ json: { files: [] } });
    // provide empty workspace notes
    if (place !== undefined && url.pathname.endsWith('/notes')) return route.fulfill({ json: { notes: [] } });
    // provide each agent's pane identity
    if (place !== undefined && url.pathname.endsWith('/panes')) return route.fulfill({ json: { panes: [{ paneId: place === 'cora' ? '%1' : '%2', session: place === 'cora' ? '$1' : '$2', window: '@0', command: 'codex', path: `/worktrees/${place}`, title: '', agent: true }] } });
    // provide empty git comparisons
    if (place !== undefined && url.pathname.endsWith('/comparison')) return route.fulfill({ json: { kind: 'working', base: 'HEAD', gitBase: 'HEAD', files: [], fingerprint: '', truncated: false } });
    // list one file in each workspace
    if (place !== undefined && url.pathname.endsWith('/files/list')) {
      // count Cora's initial and terminal refresh listings
      if (place === 'cora') coraLists += 1;
      const entry = fileEntry(place);
      await route.fulfill({ json: { path: `/worktrees/${place}`, parent: '/worktrees', destinationDirectoryToken: `directory:${place}`, directoryEntry: { ...entry, name: place, hostPath: `/worktrees/${place}`, kind: 'directory', mode: 0o40755, permissions: 'drwxr-xr-x', objectToken: `object-token:${place}:directory:00000000` }, entries: [entry], inaccessibleEntries: 0, limits: { maxEntries: 10_000 } } });
      completeCoraRefresh();
      return;
    }
    // fail only Owen's favorite metadata
    if (place !== undefined && url.pathname.endsWith('/file-favorites') && method === 'GET') {
      // count Cora's initial and terminal refresh favorites
      if (place === 'cora') coraFavorites += 1;
      await route.fulfill({ json: { favorites: place === 'owen' ? [null] : [] } });
      completeCoraRefresh();
      return;
    }
    // prepare Cora's held rename
    if (place === 'cora' && url.pathname.endsWith('/files/operations/prepare')) return route.fulfill({ json: { operationId: 'operation-0000000000000001', kind: 'rename', totalItems: 1, conflicts: [] } });
    // finish Cora only after Owen owns the visible error
    if (place === 'cora' && url.pathname.endsWith('/files/operations/operation-0000000000000001/execute')) {
      markCoraStarted();
      await coraGate;
      await route.fulfill({ status: 202, json: { operationId: 'operation-0000000000000001', kind: 'rename', state: 'completed', phase: 'complete', completedItems: 1, totalItems: 1, bytesCompleted: 0, bytesTotal: 0, results: [] } });
      markCoraFinished();
      return;
    }
    return route.fulfill({ status: 404, json: { error: { code: 'not_found', message: `Not mocked: ${url.pathname}` } } });
  });

  await page.goto('/');
  const coraPanel = await openFiles(page);
  const alpha = coraPanel.locator('.files-row').filter({ hasText: 'alpha.txt' });
  await alpha.getByRole('button', { name: 'Actions for alpha.txt' }).click();
  await page.getByRole('menu', { name: 'Actions for alpha.txt' }).getByRole('menuitem', { name: 'Rename', exact: true }).click();
  const rename = page.getByRole('dialog', { name: 'Rename alpha.txt' });
  await rename.getByRole('textbox', { name: 'Name' }).fill('cora-renamed.txt');
  await rename.getByRole('button', { name: 'Rename', exact: true }).click();
  await coraStarted;
  await expect(filesFeedback(page, 'pending')).toContainText('Working on 1 item…');

  await page.getByRole('tab', { name: /^Owen/u }).click();
  await openFiles(page);
  const owenError = filesFeedback(page, 'error');
  await expect(owenError).toContainText('The favorites response was invalid.');
  releaseCora();
  await coraFinished;
  await coraRefreshed;
  // allow the terminal result to publish after its refresh resolves
  await page.waitForTimeout(250);
  await expect(owenError).toContainText('The favorites response was invalid.');

  await page.getByRole('tab', { name: /^Cora/u }).click();
  const coraSuccess = filesFeedback(page, 'success');
  await expect(coraSuccess).toContainText('1 of 1 items completed.');
  await coraSuccess.getByRole('button', { name: 'Dismiss operation status' }).click();
  await expect(coraSuccess).toHaveCount(0);
  await page.getByRole('tab', { name: /^Owen/u }).click();
  await expect(owenError).toContainText('The favorites response was invalid.');
});
