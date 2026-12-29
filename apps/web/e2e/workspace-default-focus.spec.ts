import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';

type Workspace = { name: string; attention?: 'finished' | 'working'; unread?: boolean; pinned?: boolean; agentIds?: readonly string[] };
const conductor: Workspace = { name: 'Conductor', attention: 'finished' };
const empty: Workspace = { name: 'Empty' };
const first: Workspace = { name: 'First', attention: 'finished' };
const second: Workspace = { name: 'Second', attention: 'finished' };

// publish ordered workspace tabs and simulate explicit ownership changes
async function mockConsole(page: Page, workspaces: Workspace[]) {
  const scenario = { active: true, version: undefined as string | undefined, generation: 1, workspaces, socket: undefined as WebSocketRoute | undefined };
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  // keep discovery order distinct from worktree tab order
  const dashboard = () => ({
    generation: scenario.generation,
    agents: [...scenario.workspaces].reverse().flatMap(({ name, attention, unread, agentIds }) => {
      // empty pinned workspaces still have tabs
      if (attention === undefined) return [];
      // publish each live agent under its shared workspace
      return (agentIds ?? [name]).map(id => ({ id, kind: 'pi', panel: 'transcript', transport: 'structured', home: `/worktrees/${name}`, placeId: name, worktreeId: name, title: '', attention, unread, queuedPromptCount: 0, structured: { lifecycle: 'live', revision: 1, ...(name === 'Conductor' ? { role: 'conductor' } : {}) } }));
    }),
    projects: [{ id: 'repo', label: 'Repo', available: true, worktrees: scenario.workspaces.map(({ name, pinned }, order) => ({ id: name, projectId: 'repo', label: name, path: `/worktrees/${name}`, available: true, pinned: pinned ?? true, order })) }]
  });
  // retain the dashboard stream so the test can publish a new priority
  await page.routeWebSocket('**/ws/dashboard', socket => { scenario.socket = socket; });
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    // transfer control only on the explicit request
    if (path === '/api/auth/take-control') scenario.active = true;
    // serve session checks and successful claims
    if (path === '/api/auth/session' || path === '/api/auth/take-control') return route.fulfill({ json: { csrfToken: 'csrf-token', active: scenario.active, deviceName: 'Test device', controllingDeviceName: scenario.active ? 'Test device' : 'Other device' } });
    // expose a newer bundle for stale takeover
    if (path === '/api/ui-version') return route.fulfill({ json: { version: scenario.version } });
    // provide the current workspace inventory
    if (path === '/api/dashboard') return route.fulfill({ json: dashboard() });
    // authorize the dashboard stream
    if (path === '/api/dashboard/ticket') return route.fulfill({ json: { ticket: 'dashboard-ticket' } });
    // leave the transcript empty
    if (path.endsWith('/transcript')) return route.fulfill({ json: { items: [], status: { extension: [] } } });
    const conversation = /^\/api\/agents\/([^/]+)\/conversation$/u.exec(path);
    // show which sibling conversation is selected
    if (conversation !== null) return route.fulfill({ json: { name: `Conversation ${conversation[1]}` } });
    // provide empty workspace collections
    if (path.endsWith('/notes')) return route.fulfill({ json: { notes: [] } });
    // keep the terminal inventory empty
    if (path.endsWith('/panes')) return route.fulfill({ json: { panes: [] } });
    // provide no queued prompts or history
    if (/\/(?:queued-prompts|prompt-history|saved-prompts)$/u.test(path)) return route.fulfill({ json: { prompts: [] } });
    // accept theme and notification writes
    if (route.request().method() !== 'GET') return route.fulfill({ status: 204 });
    return route.fulfill({ json: {} });
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  return {
    scenario,
    errors,
    // apply a new snapshot through HTTP and the dashboard stream
    async publish(next: Workspace[]) {
      scenario.workspaces = next;
      scenario.generation += 1;
      await expect.poll(() => scenario.socket !== undefined).toBe(true);
      scenario.socket?.send(JSON.stringify({ v: 1, type: 'dashboard', dashboard: dashboard() }));
    }
  };
}

// wait for the console to discover a newer bundle
async function markUiStale(page: Page, scenario: Awaited<ReturnType<typeof mockConsole>>['scenario']) {
  scenario.version = '/assets/new-workspace-bundle.js';
  await expect.poll(async () => {
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    return page.getByRole('status', { name: 'UI update available' }).isVisible();
  }).toBe(true);
}

// claim control and wait for document navigation when the bundle is stale
async function takeControl(page: Page, stale: boolean) {
  const takeover = page.getByRole('button', { name: 'Take control', exact: true });
  await expect(takeover).toBeVisible();
  const reloaded = stale ? page.waitForRequest(request => request.isNavigationRequest() && request.frame() === page.mainFrame()) : Promise.resolve();
  await takeover.click();
  await reloaded;
}

// query the selected tab independently of its current status
const selectedWorkspace = (page: Page) => page.getByRole('tab', { selected: true });

// verify each priority against another workspace that could otherwise win
for (const { name, workspaces, expected } of [
  { name: 'first unread ready workspace beats active work and later unread output', workspaces: [{ ...conductor, attention: 'working' }, empty, { ...first, unread: true }, { ...second, unread: true }], expected: 'First' },
  { name: 'unread Conductor wins over a later unread workspace', workspaces: [empty, { ...first, unread: true }, { ...conductor, unread: true }], expected: 'Conductor' },
  { name: 'first working workspace beats an idle Conductor and earlier open workspace', workspaces: [conductor, empty, { ...first, attention: 'working' }, { ...second, attention: 'working' }], expected: 'First' },
  { name: 'working Conductor wins over a later working workspace', workspaces: [empty, { ...first, attention: 'working' }, { ...conductor, attention: 'working' }], expected: 'Conductor' },
  { name: 'first ordinary open workspace wins when no workspace is unread or working', workspaces: [conductor, empty, first], expected: 'Empty' },
  { name: 'Conductor is the fallback when it is the only open workspace', workspaces: [conductor], expected: 'Conductor' }
] satisfies { name: string; workspaces: Workspace[]; expected: string }[]) {
  // check the rendered selected tab on first entry
  test(name, async ({ page }) => {
    const { errors } = await mockConsole(page, workspaces);
    await page.goto('/');
    await expect(selectedWorkspace(page)).toHaveAccessibleName(new RegExp(`^${expected} —`, 'u'));
    expect(errors).toEqual([]);
  });
}

// keep an automatic selection through live updates and a real document reload
test('an automatic selection survives a new unread workspace and a reload', async ({ page }) => {
  const { publish, errors } = await mockConsole(page, [conductor, first, second]);
  await page.goto('/');
  await expect(selectedWorkspace(page)).toHaveAccessibleName(/^First —/u);
  await expect(page).not.toHaveURL(/#/u);

  await publish([conductor, first, { ...second, unread: true }]);
  await expect(page.getByRole('tab', { name: /^Second —.*Unread/u })).toBeVisible();
  await expect(selectedWorkspace(page)).toHaveAccessibleName(/^First —/u);
  await page.reload();
  await expect(page.getByRole('tab', { name: /^Second —.*Unread/u })).toBeVisible();
  await expect(selectedWorkspace(page)).toHaveAccessibleName(/^First —/u);
  expect(errors).toEqual([]);
});

// an unpinned workspace opened explicitly is still the same workspace after a reload
test('reload restores an explicitly opened empty workspace', async ({ page }) => {
  const { errors } = await mockConsole(page, [conductor, first, { ...empty, pinned: false }]);
  await page.goto('/#worktree=Empty');
  await expect(selectedWorkspace(page)).toHaveAccessibleName(/^Empty —/u);
  await expect(page.getByRole('region', { name: 'Empty workspace' })).toBeVisible();
  await page.reload();
  await expect(selectedWorkspace(page)).toHaveAccessibleName(/^Empty —/u);
  await expect(page.getByRole('region', { name: 'Empty workspace' })).toBeVisible();
  expect(errors).toEqual([]);
});

// follow an encoded sibling link while its restored workspace stays open
for (const closes of [false, true]) {
  // distinguish a pending sibling from a previously closed workspace
  test(closes ? 'a pending sibling cannot reopen the workspace that closed after reload' : 'reload follows a sibling link when that agent is discovered later', async ({ page }) => {
    const unpinned = { ...second, pinned: false };
    const withSibling = { ...unpinned, agentIds: ['Second', 'Sibling'] };
    const { scenario, publish, errors } = await mockConsole(page, [conductor, first, withSibling]);
    await page.goto('/#agent=%53ibling');
    const switcher = page.getByRole('button', { name: /^Switch Agent at Second/u });
    await expect(switcher).toContainText('Conversation Sibling');

    scenario.workspaces = [conductor, { ...first, unread: true }, unpinned];
    scenario.generation += 1;
    scenario.socket = undefined;
    await page.reload();
    await expect(selectedWorkspace(page)).toHaveAccessibleName(/^Second —/u);
    await expect(switcher).toContainText('Conversation Second');

    // closing the restored workspace transfers focus before the sibling appears
    if (closes) {
      await publish([conductor, first, { name: 'Second', pinned: false }]);
      await expect(selectedWorkspace(page)).toHaveAccessibleName(/^First —/u);
      await publish([conductor, first, { ...unpinned, agentIds: ['Sibling'] }]);
      await expect(page.getByRole('tab', { name: /^Second —/u })).toBeVisible();
      // let the selected tab settle after the rediscovery render
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await expect(selectedWorkspace(page)).toHaveAccessibleName(/^First —/u);
    } else {
      await publish([conductor, first, withSibling]);
      await expect(selectedWorkspace(page)).toHaveAccessibleName(/^Second —/u);
      await expect(switcher).toContainText('Conversation Sibling');
    }
    expect(errors).toEqual([]);
  });
}

// a new link during reload takes precedence once the dashboard can follow it
for (const { naming, stale, label } of [
  { naming: false, stale: false, label: 'session checking' },
  { naming: true, stale: false, label: 'device naming' },
  { naming: true, stale: true, label: 'device naming on a stale UI' }
]) {
  // hold the dashboard behind session restoration or the device name prompt
  test(`reload follows a new link received during ${label}`, async ({ page }) => {
    const { scenario, errors } = await mockConsole(page, [first, second]);
    await page.goto('/#agent=First');
    await expect(selectedWorkspace(page)).toHaveAccessibleName(/^First —/u);

    let savedDeviceName = naming ? undefined : 'Test device';
    let releaseSession = () => { /* naming does not need a pending response */ };
    const sessionGate = naming ? Promise.resolve() : new Promise<void>(resolve => { /* release only after the link arrives */ releaseSession = resolve; });
    // return the saved device name to any replacement document
    await page.route('**/api/auth/session', async route => {
      await sessionGate;
      return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: savedDeviceName } });
    });
    // save the submitted name before the stale ui can reload
    await page.route('**/api/auth/take-control', route => {
      savedDeviceName = (route.request().postDataJSON() as { deviceName: string }).deviceName;
      return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: savedDeviceName } });
    });
    const deviceName = page.getByRole('textbox', { name: 'Device name' });
    try {
      const sessionCheck = page.waitForRequest('**/api/auth/session');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await sessionCheck;
      const gate = naming ? deviceName : page.getByText('Restoring secure session', { exact: true });
      await expect(gate).toBeVisible();
      // discover the deployment while the naming screen still owns the page
      if (stale) {
        scenario.version = '/assets/new-workspace-bundle.js';
        const updated = page.waitForResponse('**/api/ui-version');
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
        await (await updated).finished();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      }
      // deliver the new destination before the dashboard mounts
      await page.evaluate(() => new Promise<void>(resolve => {
        window.addEventListener('hashchange', () => { /* wait for browser navigation */ resolve(); }, { once: true });
        location.hash = 'agent=Second';
      }));
      await expect(page).toHaveURL(/#agent=Second$/u);
    } finally {
      releaseSession();
    }
    // name this device without taking control from another browser
    if (naming) {
      await deviceName.fill('Test device');
      const reloaded = stale ? page.waitForRequest(request => request.isNavigationRequest() && request.frame() === page.mainFrame()) : Promise.resolve();
      await page.getByRole('button', { name: 'Save device name' }).click();
      await reloaded;
    }
    await expect(selectedWorkspace(page)).toHaveAccessibleName(/^Second —/u);
    expect(errors).toEqual([]);
  });
}

// keep the restored workspace when an old address resolves somewhere else
test('a stale agent address cannot replace the workspace restored on reload', async ({ page }) => {
  const unpinned = { ...second, pinned: false };
  const { scenario, publish, errors } = await mockConsole(page, [first, unpinned]);
  await page.goto('/');
  await page.getByRole('tab', { name: /^Second —/u }).click();
  await expect(selectedWorkspace(page)).toHaveAccessibleName(/^Second —/u);
  await expect(page).toHaveURL(/#agent=Second$/u);
  await publish([first, { name: 'Second', pinned: false }]);
  await expect(selectedWorkspace(page)).toHaveAccessibleName(/^First —/u);

  scenario.socket = undefined;
  await page.reload();
  await expect(selectedWorkspace(page)).toHaveAccessibleName(/^First —/u);
  await publish([first, unpinned]);
  await expect(page.getByRole('tab', { name: /^Second —/u })).toBeVisible();
  await expect(selectedWorkspace(page)).toHaveAccessibleName(/^First —/u);
  expect(errors).toEqual([]);
});

// leave a closed workspace out of the restored selection once discovery confirms it closed
test('reload after the last workspace closes leaves the console empty', async ({ page }) => {
  const { publish, errors } = await mockConsole(page, [{ ...first, pinned: false }]);
  await page.goto('/');
  await expect(selectedWorkspace(page)).toHaveAccessibleName(/^First —/u);
  await publish([{ name: 'First', pinned: false }]);
  await expect(page.getByRole('heading', { name: 'No sessions' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'No sessions' })).toBeVisible();
  expect(errors).toEqual([]);
});

// takeovers use current priorities after a selection or a followed link
for (const { stale, followed, label } of [
  { stale: false, followed: false, label: 'on the current UI' },
  { stale: true, followed: false, label: 'after a stale UI reload' },
  { stale: false, followed: true, label: 'after following an agent link' }
]) {
  // begin from a workspace address that already selected a tab
  test(`takeover picks the current unread workspace ${label}`, async ({ page }) => {
    const { scenario, errors } = await mockConsole(page, [conductor, first, second]);
    await page.goto(followed ? '/#agent=Second' : '/');
    // select the tab through its ordinary control
    if (!followed) await page.getByRole('tab', { name: /^Second —/u }).click();
    await expect(selectedWorkspace(page)).toHaveAccessibleName(/^Second —/u);
    await expect(page).toHaveURL(/#agent=Second$/u);
    // wait for visible update guidance before losing control
    if (stale) await markUiStale(page, scenario);

    scenario.active = false;
    scenario.workspaces = [conductor, { ...first, unread: true }, second];
    scenario.generation += 1;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await takeControl(page, stale);
    await expect(selectedWorkspace(page)).toHaveAccessibleName(/^First —/u);
    expect(errors).toEqual([]);
  });
}

// follow an explicit destination that arrived while the browser lacked control
for (const stale of [false, true]) {
  // deliver a link before the new dashboard can process it
  test(`takeover follows an inbound agent link ${stale ? 'after a stale UI reload' : 'on the current UI'}`, async ({ page }) => {
    const { scenario, errors } = await mockConsole(page, [conductor, { ...first, unread: true }, second]);
    // retain the prior workspace address while the stale browser loses control
    if (stale) {
      await page.goto('/');
      await page.getByRole('tab', { name: /^First —/u }).click();
      await expect(page).toHaveURL(/#agent=First$/u);
      await markUiStale(page, scenario);
      scenario.active = false;
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(page.getByRole('button', { name: 'Take control', exact: true })).toBeVisible();
    } else {
      scenario.active = false;
    }
    await page.goto('/#agent=Second');
    await takeControl(page, stale);
    await expect(selectedWorkspace(page)).toHaveAccessibleName(/^Second —/u);
    expect(errors).toEqual([]);
  });
}
