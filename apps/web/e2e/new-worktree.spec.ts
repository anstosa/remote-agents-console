import { expect, test } from '@playwright/test';

// the Add-a-Worktree flow: each project section carries a "New worktree…" control that
// opens a dialog with a new-branch and an existing-branch mode, and POSTs the choice
const dashboard = {
  generation: 1,
  serverStartedAt: 1001,
  reviewTour: { available: true },
  adapters: { codex: { program: '/bin/codex', launchable: true, stateSource: 'both', turnCapture: true, inlineQuestions: false, commands: true, sandbox: true } },
  agents: [],
  projects: [
    { id: 'repo', label: 'Repo', available: true, manageWorktrees: true, setup: true, launch: { kind: 'codex', origin: 'project' }, worktrees: [
      { id: 'repo:/repo', projectId: 'repo', label: 'Repo', path: '/repo', main: true, detached: false, locked: false, available: true, pinned: true, order: 0, branch: 'main' }
    ] },
    { id: 'ro', label: 'Mounted Elsewhere', available: true, manageWorktrees: false, manageWorktreesReason: 'the container does not mount this project at its host path, so git cannot manage its worktrees', worktrees: [
      { id: 'ro:/ro', projectId: 'ro', label: 'Mounted Elsewhere', path: '/ro', main: true, detached: false, locked: false, available: true, pinned: true, order: 0, branch: 'main' }
    ] }
  ]
};

// the Project's repository-wide list: own PRs, others' PRs, and who already holds each
const pullRequest = (number: number, title: string, branch: string, extra = {}) => ({ number, title, branch, draft: false, url: `https://github.com/acme/repo/pull/${number}`, checkedOut: false, ...extra });
const switchPrs = {
  pullRequests: [
    pullRequest(12, 'Fix login redirect', 'fix-login'),
    pullRequest(15, 'Dark mode', 'dark-mode', { checkedOut: true, openIn: { worktreeId: 'repo:/repo/wts/dark-mode', worktreeName: 'Repo · dark-mode' } }),
    pullRequest(16, 'Held elsewhere', 'held', { checkedOut: true }),
    pullRequest(30, 'Fork fix', 'patch', { headOnOrigin: false })
  ],
  otherPullRequests: [pullRequest(20, 'Contributor docs', 'docs')],
  branches: [],
  pullRequestsSupported: true
};

const launchOptions = { kinds: [{ kind: 'codex', optionsRevision: 'new-worktree-rev', modelPolicy: { state: 'explicit', allowed: [{ model: 'gpt-default' }, { model: 'gpt-review' }], defaultSelection: { mode: 'model', id: 'gpt-default' }, catalog: [{ id: 'gpt-default', name: 'GPT Default', efforts: ['medium'] }, { id: 'gpt-review', name: 'GPT Review', efforts: ['high'] }], catalogStatus: 'ready' }, security: { controls: [{ id: 'approval', label: 'Approvals', icon: 'hand', options: [{ id: 'ask', label: 'Ask first', risk: 'normal', detail: 'Ask before tool actions' }, { id: 'never', label: 'Never ask', risk: 'warning', detail: 'Run allowed tool actions directly' }] }], defaults: { approval: 'ask' }, constraints: [], status: 'ready' } }] };

async function stub(page: import('@playwright/test').Page, onCreate: (body: unknown) => void) {
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: dashboard });
    if (url.pathname === '/api/push/public-key') return route.fulfill({ json: {} });
    if (url.pathname === '/api/launch/options' && request.method() === 'POST') return route.fulfill({ json: launchOptions });
    if (url.pathname === '/api/projects/repo/branches') return route.fulfill({ json: { branches: [
      { name: 'main', ref: 'main', remote: false, checkedOut: true },
      { name: 'feature', ref: 'feature', remote: false, checkedOut: false },
      { name: 'hotfix', ref: 'origin/hotfix', remote: true, checkedOut: false }
    ], base: 'main' } });
    if (url.pathname === '/api/projects/repo/switch-prs') return route.fulfill({ json: switchPrs });
    if (url.pathname === '/api/projects/repo/worktrees' && request.method() === 'POST') {
      onCreate(request.postDataJSON());
      return route.fulfill({ status: 201, json: { worktreeId: 'repo:/repo/wts/feature-login' } });
    }
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
}

// open the Repo Project's New worktree dialog from the launcher
async function openNewWorktree(page: import('@playwright/test').Page) {
  await page.locator('.new-agent-tab').click();
  await page.getByRole('group', { name: 'Agent launcher' }).getByRole('group', { name: 'Repo' }).getByRole('button', { name: 'New worktree…' }).click();
  return page.getByRole('dialog', { name: 'New worktree' });
}

type NativeKind = 'codex' | 'omx';
type NativeJob = { id: string; kind: NativeKind; phase: 'checking' | 'waiting' | 'answering' | 'ready' | 'failed' | 'cancelled'; fields?: Array<{ id: string; header: string; question: string; options: Array<{ label: string; description: string }>; isOther: boolean; isSecret: boolean }> };
// mount one native-default project whose created checkout becomes discoverable before validation
async function mountNativeNewWorktree(page: import('@playwright/test').Page, kind: NativeKind) {
  const worktreeId = 'repo:/repo/wts/feature-native';
  const capability = { launchable: true, program: '/bin/codex', stateSource: 'reported', turnCapture: true, conversations: true, naming: false, inlineQuestions: true, steer: false, commands: false, sandbox: false };
  const manifest = (optionsRevision: string) => ({ kind, optionsRevision, modelPolicy: { state: 'native-default', allowed: [], defaultSelection: { mode: 'native-default' }, catalog: [], catalogStatus: 'unavailable', message: `${kind} uses its native default.` }, security: { controls: [], defaults: {}, constraints: [], status: 'unsupported' } });
  const nativeProject = { ...dashboard.projects[0]!, launch: { kind, origin: 'project' }, worktrees: dashboard.projects[0]!.worktrees };
  const createdWorktree = { id: worktreeId, projectId: 'repo', label: 'Repo · feature-native', path: '/repo/wts/feature-native', identity: '/repo/wts/feature-native', main: false, detached: false, locked: false, available: true, pinned: true, order: 1, branch: 'feature/native', launch: { kind, origin: 'project' } };
  const fields = [{ id: 'colour', header: 'Colour', question: 'Which fictional colour do you prefer?', options: [{ label: 'Blue', description: 'Cool' }, { label: 'Green', description: 'Calm' }], isOther: false, isSecret: false }];
  let created = false;
  let proved = false;
  let job: NativeJob | null = null;
  const creates: unknown[] = [];
  const optionTargets: unknown[] = [];
  const checks: unknown[] = [];
  const starts: unknown[] = [];
  const answers: unknown[] = [];
  const cancels: unknown[] = [];
  const launches: unknown[] = [];
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    // retain the ordinary authenticated dashboard surface
    if (path === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (path === '/api/dashboard') return route.fulfill({ json: { ...dashboard, adapters: { [kind]: { ...capability, transport: 'structured', transports: { structured: capability } } }, projects: [{ ...nativeProject, worktrees: created ? [...nativeProject.worktrees, createdWorktree] : nativeProject.worktrees }, ...dashboard.projects.slice(1)] } });
    if (path === '/api/push/public-key') return route.fulfill({ json: {} });
    if (path === '/api/projects/repo/branches') return route.fulfill({ json: { branches: [{ name: 'main', ref: 'main', remote: false, checkedOut: true }], base: 'main' } });
    if (path === '/api/projects/repo/switch-prs') return route.fulfill({ json: switchPrs });
    if (path === '/api/launch/options') {
      const target = request.postDataJSON() as { type?: string };
      optionTargets.push(target);
      return route.fulfill({ json: { kinds: [manifest(target.type === 'worktree' ? 'o2.1' : 'o1.1')] } });
    }
    if (path === '/api/projects/repo/worktrees' && request.method() === 'POST') {
      creates.push(request.postDataJSON());
      created = true;
      return route.fulfill({ status: 201, json: { worktreeId } });
    }
    if (path === '/api/launch/native-compatibility/status') return route.fulfill({ json: job });
    if (path === '/api/launch/native-compatibility/check') {
      checks.push(request.postDataJSON());
      return route.fulfill({ json: proved ? { state: 'ready', kind, generationId: 'generation', proofId: 'proof', contextId: 'context', provedAt: new Date().toISOString() } : { state: 'needs-validation', reason: 'validation_required' } });
    }
    if (path === '/api/launch/native-compatibility/start') {
      starts.push(request.postDataJSON());
      job = { id: `canary-${starts.length}`, kind, phase: 'checking' };
      return route.fulfill({ json: job });
    }
    if (path === '/api/launch/native-compatibility/answer') {
      answers.push(request.postDataJSON());
      job = { id: job!.id, kind, phase: 'answering' };
      return route.fulfill({ status: 204 });
    }
    if (path === '/api/launch/native-compatibility/cancel') {
      cancels.push(request.postDataJSON());
      job = { id: job!.id, kind, phase: 'cancelled' };
      return route.fulfill({ status: 204 });
    }
    if (path === `/api/worktrees/${encodeURIComponent(worktreeId)}/launch`) {
      launches.push(request.postDataJSON());
      return route.fulfill({ status: 201, json: { agentId: `${kind}-agent` } });
    }
    // unrelated dashboard reads remain inert
    if (request.method() === 'GET') return route.fulfill({ json: {} });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  await page.goto('/');
  return {
    answers, cancels, checks, creates, launches, optionTargets, starts, worktreeId,
    // expose only controlled server-owned compatibility transitions
    waiting: () => { job = { id: job!.id, kind, phase: 'waiting', fields }; },
    ready: () => { proved = true; job = { id: job!.id, kind, phase: 'ready' }; },
    failed: () => { job = { id: job!.id, kind, phase: 'failed' }; }
  };
}

// prove both structured defaults use the same exact-cwd two-stage path
for (const kind of ['codex', 'omx'] as const) {
  test(`creates empty, survives reload, validates, and explicitly launches structured ${kind}`, async ({ page }) => {
    const fixture = await mountNativeNewWorktree(page, kind);
    const dialog = await openNewWorktree(page);
    await dialog.getByLabel('Branch name').fill('feature/native');
    await expect(dialog.getByText(/will be created without an agent/u)).toBeVisible();
    await dialog.getByRole('button', { name: 'Create worktree' }).click();
    await expect.poll(() => fixture.creates).toEqual([{ mode: 'new', branch: 'feature/native', base: 'main', open: 'empty' }]);
    const handoff = page.getByRole('dialog', { name: 'Worktree created' });
    await expect(handoff).toContainText(fixture.worktreeId);
    await expect.poll(() => fixture.checks).toHaveLength(1);
    expect((fixture.checks[0] as { target: unknown; choice: { optionsRevision?: string } }).target).toEqual({ type: 'worktree', id: fixture.worktreeId });
    expect((fixture.checks[0] as { choice: { optionsRevision?: string } }).choice.optionsRevision).toBe('o2.1');
    expect(fixture.launches).toEqual([]);
    await handoff.getByRole('button', { name: 'Validate native questions' }).click();
    await expect.poll(() => fixture.starts).toHaveLength(1);
    fixture.waiting();
    await expect(page.getByRole('dialog', { name: 'Compatibility validation' })).toBeVisible();
    await page.reload();
    const restoredQuestion = page.getByRole('dialog', { name: 'Compatibility validation' });
    await expect(restoredQuestion).toBeVisible();
    await expect(restoredQuestion.getByRole('radio', { checked: true })).toHaveCount(0);
    await restoredQuestion.getByRole('radio', { name: /Green/u }).check();
    await restoredQuestion.getByRole('button', { name: 'Submit answer' }).click();
    await expect.poll(() => fixture.answers).toEqual([{ id: 'canary-1', answers: { colour: 'Green' } }]);
    expect(fixture.launches).toEqual([]);
    fixture.ready();
    const restoredHandoff = page.getByRole('dialog', { name: 'Worktree created' });
    const launch = restoredHandoff.getByRole('button', { name: kind === 'omx' ? 'Launch OMX' : 'Launch Codex' });
    await expect(launch).toBeEnabled();
    await launch.evaluate(button => { button.click(); button.click(); });
    await expect.poll(() => fixture.launches).toHaveLength(1);
    expect(fixture.launches[0]).toMatchObject({ kind, optionsRevision: 'o2.1' });
    await expect(restoredHandoff).toHaveCount(0);
    expect(fixture.optionTargets).toContainEqual({ type: 'worktree', id: fixture.worktreeId });
  });
}

test('cancelled and failed native validation keep the created worktree without launching', async ({ page }) => {
  const fixture = await mountNativeNewWorktree(page, 'codex');
  const dialog = await openNewWorktree(page);
  await dialog.getByLabel('Branch name').fill('feature/native');
  await dialog.getByRole('button', { name: 'Create worktree' }).click();
  const handoff = page.getByRole('dialog', { name: 'Worktree created' });
  await handoff.getByRole('button', { name: 'Validate native questions' }).click();
  fixture.waiting();
  const question = page.getByRole('dialog', { name: 'Compatibility validation' });
  await expect(question).toBeVisible();
  await question.getByRole('button', { name: 'Cancel validation' }).click();
  await expect.poll(() => fixture.cancels).toEqual([{ id: 'canary-1' }]);
  await expect(handoff).toBeVisible();
  expect(fixture.launches).toEqual([]);
  await expect(handoff.getByRole('button', { name: 'Validate native questions' })).toBeVisible();
  await handoff.getByRole('button', { name: 'Validate native questions' }).click();
  await expect.poll(() => fixture.starts).toHaveLength(2);
  fixture.failed();
  await expect(page.getByRole('dialog', { name: 'Compatibility validation' })).toHaveCount(0);
  await expect(handoff).toContainText(fixture.worktreeId);
  await expect(handoff.getByRole('button', { name: 'Launch Codex' })).toBeDisabled();
  expect(fixture.launches).toEqual([]);
});

test('creates a worktree for a new branch with the default base pre-filled', async ({ page }) => {
  let created: unknown;
  await stub(page, body => { created = body; });
  await page.goto('/');
  await page.locator('.new-agent-tab').click();
  const launcher = page.getByRole('group', { name: 'Agent launcher' });

  // the manageable project offers New worktree…; the bridge-unmounted one has it disabled
  const manageable = launcher.getByRole('group', { name: 'Repo' }).getByRole('button', { name: 'New worktree…' });
  await expect(manageable).toBeEnabled();
  const blocked = launcher.getByRole('group', { name: 'Mounted Elsewhere' }).getByRole('button', { name: 'New worktree…' });
  await expect(blocked).toBeDisabled();
  await expect(blocked).toHaveAttribute('title', /does not mount this project/u);

  await manageable.click();
  const dialog = page.getByRole('dialog', { name: 'New worktree' });
  await expect(dialog).toBeVisible();
  // the base is a picker over every branch — the checked-out default included — pre-selected
  // to the resolved default branch
  const baseSelect = dialog.getByLabel('Base');
  await expect(baseSelect.locator('option')).toHaveText(['main', 'feature', 'hotfix (remote)']);
  await expect(baseSelect).toHaveValue('main');
  // a branch name is not a credential: password managers are told to leave the field alone
  const branchName = dialog.getByLabel('Branch name');
  await expect(branchName).toHaveAttribute('autocomplete', 'off');
  await expect(branchName).toHaveAttribute('data-1p-ignore', 'true');
  await branchName.fill('feature/login');
  // an Agent opens in the new worktree unless the operator chooses otherwise
  await expect(dialog.getByRole('radiogroup', { name: 'Open in the new worktree' }).getByRole('radio', { name: 'Agent' })).toBeChecked();
  await dialog.getByRole('button', { name: 'Create worktree' }).click();

  await expect.poll(() => created).toEqual({ mode: 'new', branch: 'feature/login', base: 'main', open: 'agent' });
  // the dialog closes once the worktree is created
  await expect(dialog).toBeHidden();
});

test('bases a new branch on a chosen branch, sending the ref that resolves it', async ({ page }) => {
  let created: unknown;
  await stub(page, body => { created = body; });
  await page.goto('/');
  const dialog = await openNewWorktree(page);

  await dialog.getByLabel('Branch name').fill('feature/login');
  await dialog.getByLabel('Base').selectOption('origin/hotfix');
  await dialog.getByRole('button', { name: 'Create worktree' }).click();

  await expect.poll(() => created).toEqual({ mode: 'new', branch: 'feature/login', base: 'origin/hotfix', open: 'agent' });
});

// protect an open worktree form if a restart is started from the same page
test('keeps an uncreated worktree draft through a newer UI restart', async ({ page }) => {
  await stub(page, () => { throw new Error('The draft must not create a worktree.'); });
  const pending = { pending: true, targets: ['rac'], effective: 'known', restartAvailable: true };
  const operation = { id: 'worktree-ui-restart', state: 'complete', restart: { state: 'restarted', recoveryDeadline: Date.now() } };
  let complete = false;
  await page.route('**/api/settings/status', route => route.fulfill({ json: complete ? { ...pending, pending: false, targets: [], operation } : pending }));
  await page.route('**/api/settings/restart', route => { complete = true; return route.fulfill({ json: operation }); });
  await page.route('**/api/ui-version', route => route.fulfill({ json: complete ? { version: '/assets/index-after-worktree-restart.js' } : {} }));
  await page.goto('/');
  const dialog = await openNewWorktree(page);
  const branch = dialog.getByLabel('Branch name');
  await branch.fill('feature/unfinished');
  const restart = page.getByRole('status', { name: 'Restart pending', exact: true }).getByRole('button', { name: 'Restart', exact: true });
  // dispatch an already queued restart click without dismissing the overlapping modal
  await restart.evaluate(button => (button as HTMLButtonElement).click());
  const notice = page.getByRole('status', { name: 'UI update available', exact: true });
  await expect(notice).toContainText('Save or discard your unsaved work, then reload to update.');
  await expect(branch).toHaveValue('feature/unfinished');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(notice).toContainText('Reload to use the latest version.');
  // dismiss the launcher restored under the closed dialog before using its backdrop
  await page.keyboard.press('Escape');
  await expect(page.getByRole('group', { name: 'Agent launcher' })).toHaveCount(0);
  const reload = page.waitForEvent('framenavigated', { predicate: frame => frame === page.mainFrame() });
  await notice.getByRole('button', { name: 'Reload UI', exact: true }).click();
  await reload;
});

test('agent chooser click-away consumes the background Create action', async ({ page }) => {
  let created: unknown;
  await stub(page, body => { created = body; });
  await page.goto('/');
  const dialog = await openNewWorktree(page);
  await dialog.getByLabel('Branch name').fill('feature/click-away');
  const create = dialog.getByRole('button', { name: 'Create worktree' });
  await expect(create).toBeEnabled();
  await dialog.getByRole('button', { name: 'Choose agent' }).click();
  const menu = page.getByRole('menu', { name: 'Choose agent' });
  await expect(menu).toBeVisible();
  const createBounds = await create.boundingBox();
  expect(createBounds).not.toBeNull();
  await page.mouse.click(createBounds!.x + createBounds!.width / 2, createBounds!.y + createBounds!.height / 2);
  await expect(menu).toHaveCount(0);
  await expect(dialog).toBeVisible();
  expect(created).toBeUndefined();
});

test('new worktree Agent options send one nested semantic launch choice', async ({ page }) => {
  let created: unknown;
  await stub(page, body => { created = body; });
  await page.goto('/');
  const dialog = await openNewWorktree(page);
  await dialog.getByLabel('Branch name').fill('feature/semantic-launch');
  await dialog.getByRole('button', { name: 'Choose agent' }).click();
  const menu = page.getByRole('menu', { name: 'Choose agent' });
  const card = menu.getByRole('group', { name: 'Codex agent' });
  const model = card.getByRole('button', { name: /Codex model and Effort/u });
  await model.click();
  const modelPanel = menu.getByRole('dialog', { name: 'Codex model and Effort', exact: true });
  await modelPanel.getByRole('radio', { name: /GPT Review/u }).click();
  await expect(modelPanel).toBeVisible();
  const effort = modelPanel.getByRole('combobox', { name: 'Effort', exact: true });
  await effort.click();
  let effortOptions = page.getByRole('listbox', { name: 'Effort options', exact: true });
  await expect(effortOptions).toBeVisible();
  expect(await effortOptions.evaluate(element => element.parentElement === document.body)).toBe(true);
  expect(await effortOptions.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
  })).toBe(true);
  await page.keyboard.press('Escape');
  await expect(effortOptions).toHaveCount(0);
  await expect(modelPanel).toBeVisible();
  await expect(effort).toBeFocused();
  await effort.click();
  effortOptions = page.getByRole('listbox', { name: 'Effort options', exact: true });
  await effortOptions.getByRole('option', { name: 'high', exact: true }).click();
  await modelPanel.getByRole('button', { name: /Back to agents/u }).click();
  await expect(model).toBeFocused();
  await card.getByRole('button', { name: /^Codex security/u }).click();
  await menu.getByLabel('Never ask').check();
  await page.keyboard.press('Escape');
  await card.locator('.launch-card-summary').click();
  await expect(menu).toBeVisible();
  await card.getByRole('menuitem', { name: 'Launch Codex', exact: true }).click();
  await dialog.getByRole('button', { name: 'Create worktree' }).click();
  await expect.poll(() => created).toEqual({ mode: 'new', branch: 'feature/semantic-launch', base: 'main', open: 'agent', choice: { kind: 'codex', model: { mode: 'model', id: 'gpt-review' }, effort: { mode: 'effort', id: 'high' }, security: { approval: 'never' }, optionsRevision: 'new-worktree-rev' } });
});

test('explains that setup is running while a create blocks on it', async ({ page }) => {
  await stub(page, () => {});
  // the create blocks on setup, so delay the response to observe the pending state
  await page.route('**/api/projects/repo/worktrees', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    await new Promise(resolve => setTimeout(resolve, 500));
    return route.fulfill({ status: 201, json: { worktreeId: 'repo:/repo/wts/feature-login' } });
  });
  await page.goto('/');
  const dialog = await openNewWorktree(page);

  await dialog.getByLabel('Branch name').fill('feature/login');
  await dialog.getByRole('button', { name: 'Create worktree' }).click();
  // while the blocking create runs, the dialog tells the operator setup is running
  await expect(dialog.getByText(/Running the setup command/u)).toBeVisible();
  // once it resolves, the dialog closes
  await expect(dialog).toBeHidden();
});

test('surfaces a setup failure returned alongside the created worktree', async ({ page }) => {
  await stub(page, () => {});
  await page.route('**/api/projects/repo/worktrees', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    return route.fulfill({ status: 201, json: { worktreeId: 'repo:/repo/wts/feature-login', setupError: 'setup command exited with status 1' } });
  });
  await page.goto('/');
  const dialog = await openNewWorktree(page);

  await dialog.getByLabel('Branch name').fill('feature/login');
  await dialog.getByRole('button', { name: 'Create worktree' }).click();
  // the worktree stands, but a banner reports that setup failed (so no agent started)
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Worktree created, setup failed')).toBeVisible();
  await expect(page.getByText('setup command exited with status 1')).toBeVisible();
});

test('checks out an existing branch, hiding checked-out ones and marking remote-only ones', async ({ page }) => {
  let created: unknown;
  await stub(page, body => { created = body; });
  await page.goto('/');
  await page.locator('.new-agent-tab').click();
  const launcher = page.getByRole('group', { name: 'Agent launcher' });
  await launcher.getByRole('group', { name: 'Repo' }).getByRole('button', { name: 'New worktree…' }).click();
  const dialog = page.getByRole('dialog', { name: 'New worktree' });

  await dialog.getByRole('tab', { name: 'Existing branch' }).click();
  const select = dialog.getByLabel('Branch', { exact: true });
  await expect(select.locator('option')).toHaveText(['feature', 'hotfix (remote)']);
  await select.selectOption('origin/hotfix');
  // open only a Terminal: the idle shell, no agent, focused as a Terminal panel
  const panes = `/api/worktrees/${encodeURIComponent('repo:/repo/wts/feature-login')}/panes`;
  await page.route(`**${panes}`, route => route.fulfill({ json: { panes: [{ paneId: '%9', session: '$3', role: 'shell', command: 'zsh', path: '/repo/wts/feature-login', title: 'zsh', agent: false }] } }));
  const panesListed = page.waitForRequest(request => new URL(request.url()).pathname === panes);
  await dialog.getByRole('radio', { name: 'Terminal' }).click();
  await dialog.getByRole('button', { name: 'Create worktree' }).click();

  await expect.poll(() => created).toEqual({ mode: 'existing', branch: 'hotfix', open: 'terminal' });
  await panesListed;
  await expect(page.getByText('Worktree created', { exact: true })).toBeVisible();
  await expect(page.getByText('The new worktree is ready with a terminal.')).toBeVisible();
});

test('opens nothing, and remembers that choice for the Project', async ({ page }) => {
  let created: unknown;
  await stub(page, body => { created = body; });
  await page.goto('/');
  let dialog = await openNewWorktree(page);
  await dialog.getByLabel('Branch name').fill('feature/login');
  await dialog.getByRole('radio', { name: 'Nothing' }).click();
  await dialog.getByRole('button', { name: 'Create worktree' }).click();

  await expect.poll(() => created).toEqual({ mode: 'new', branch: 'feature/login', base: 'main', open: 'empty' });
  await expect(dialog).toBeHidden();
  await expect(page.getByText('The new worktree is ready; nothing was opened in it.')).toBeVisible();
  // the next New worktree for this Project starts from the last choice
  dialog = await openNewWorktree(page);
  await expect(dialog.getByRole('radio', { name: 'Nothing' })).toBeChecked();
});

test('names the Terminal when it fails to open', async ({ page }) => {
  await stub(page, () => {});
  await page.route('**/api/projects/repo/worktrees', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    return route.fulfill({ status: 201, json: { worktreeId: 'repo:/repo/wts/feature-login', launchError: 'The worktree was created, but its shell could not be started.' } });
  });
  await page.goto('/');
  const dialog = await openNewWorktree(page);
  await dialog.getByLabel('Branch name').fill('feature/login');
  await dialog.getByRole('radio', { name: 'Terminal' }).click();
  await dialog.getByRole('button', { name: 'Create worktree' }).click();

  await expect(page.getByText('Worktree created, terminal did not open')).toBeVisible();
});

test('Review opens nothing, then opens the guided review start sheet for the new worktree', async ({ page }) => {
  let created: unknown;
  await stub(page, () => {});
  await page.route('**/api/projects/repo/worktrees', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    created = route.request().postDataJSON();
    return route.fulfill({ status: 201, json: { worktreeId: 'repo:/repo/wts/feature' } });
  });
  // once created, the dashboard lists the new Worktree with its PR base
  const worktree = { id: 'repo:/repo/wts/feature', projectId: 'repo', label: 'feature', path: '/repo/wts/feature', main: false, detached: false, locked: false, available: true, pinned: true, order: 1, branch: 'feature', gitPrStatus: { base: 'origin/main', files: 1 } };
  const [repo, ...others] = dashboard.projects;
  await page.route('**/api/dashboard', route => route.fulfill({ json: created === undefined ? dashboard : { ...dashboard, projects: [{ ...repo!, worktrees: [...repo!.worktrees, worktree] }, ...others] } }));
  await page.goto('/');
  const dialog = await openNewWorktree(page);
  await dialog.getByRole('tab', { name: 'Existing branch' }).click();
  await dialog.getByRole('radio', { name: 'Review' }).click();
  await dialog.getByRole('button', { name: 'Create worktree' }).click();

  // a guided review is keyed by the Worktree, so Review asks the server to open nothing in it
  await expect.poll(() => created).toEqual({ mode: 'existing', branch: 'feature', open: 'empty' });
  const sheet = page.getByRole('dialog', { name: 'Start guided review' });
  await expect(sheet).toBeVisible();
  // a PR worktree is reviewed against its base, not as working changes
  await expect(sheet.getByRole('button', { name: 'All PR' })).toHaveAttribute('aria-pressed', 'true');
});

test('disables Review when guided review is unavailable', async ({ page }) => {
  await stub(page, () => {});
  await page.route('**/api/dashboard', route => route.fulfill({ json: { ...dashboard, reviewTour: undefined } }));
  await page.goto('/');
  const dialog = await openNewWorktree(page);
  await expect(dialog.getByRole('radio', { name: 'Review' })).toBeDisabled();
  await expect(dialog.getByTitle('Guided review unavailable on this server')).toHaveText('Review');
});

test('creates a worktree from a pull request chosen in the Pull request tab', async ({ page }) => {
  let created: unknown;
  await stub(page, body => { created = body; });
  await page.goto('/');
  const dialog = await openNewWorktree(page);
  await dialog.getByRole('tab', { name: 'Pull request' }).click();

  // the operator's own PRs come first; others' fold below
  const own = dialog.getByRole('group', { name: '#12: Fix login redirect; Open' });
  await expect(own).toBeVisible();
  await expect(dialog.getByText('Pull requests by others')).toBeVisible();
  const choice = own.getByRole('radio', { name: 'Select #12' });
  await choice.check();
  await expect(choice).toBeChecked();
  await dialog.getByRole('button', { name: 'Create worktree' }).click();

  // the PR is named by number alone; the server resolves its branch
  await expect.poll(() => created).toEqual({ mode: 'pull-request', number: 12, open: 'agent' });
  await expect(dialog).toBeHidden();
});

test('offers a pull request another worktree holds only as a link to that worktree', async ({ page }) => {
  await stub(page, () => {});
  await page.goto('/');
  const dialog = await openNewWorktree(page);
  await dialog.getByRole('tab', { name: 'Pull request' }).click();

  const held = dialog.getByRole('group', { name: '#15: Dark mode; Open' });
  await expect(held.getByRole('radio')).toHaveCount(0);
  await held.getByRole('button', { name: 'Switch to Repo · dark-mode' }).click();
  // following the link leaves the dialog for that worktree
  await expect(dialog).toBeHidden();
});

test('hides the Pull request tab for a Project without a GitHub origin', async ({ page }) => {
  await stub(page, () => {});
  await page.route('**/api/projects/repo/switch-prs', route => route.fulfill({ json: { ...switchPrs, pullRequests: [], otherPullRequests: [], pullRequestsSupported: false } }));
  await page.goto('/');
  const dialog = await openNewWorktree(page);
  // the source tabs stop being busy once the pull request list has settled
  await expect(dialog.getByRole('tablist', { name: 'Branch source' })).toHaveAttribute('aria-busy', 'false');
  await expect(dialog.getByRole('tab', { name: 'Existing branch' })).toBeVisible();
  await expect(dialog.getByRole('tab', { name: 'Pull request' })).toHaveCount(0);
});

test('hides the Pull request tab when the Project has no repository list', async ({ page }) => {
  await stub(page, () => {});
  await page.route('**/api/projects/repo/switch-prs', route => route.fulfill({ status: 404, json: { error: 'repository branch list unavailable' } }));
  await page.goto('/');
  const dialog = await openNewWorktree(page);
  await expect(dialog.getByRole('tablist', { name: 'Branch source' })).toHaveAttribute('aria-busy', 'false');
  await expect(dialog.getByRole('tab', { name: 'Pull request' })).toHaveCount(0);
});

test('marks a fork pull request and opens it with only a Terminal or Nothing', async ({ page }) => {
  let created: unknown;
  await stub(page, body => { created = body; });
  await page.goto('/');
  const dialog = await openNewWorktree(page);
  await dialog.getByRole('tab', { name: 'Pull request' }).click();
  const open = dialog.getByRole('radiogroup', { name: 'Open in the new worktree' });
  await expect(open.getByRole('radio', { name: 'Agent' })).toBeChecked();

  const fork = dialog.getByRole('group', { name: '#30: Fork fix; Open' });
  await expect(fork.getByText('Fork', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('group', { name: '#12: Fix login redirect; Open' }).getByText('Fork', { exact: true })).toHaveCount(0);
  await fork.getByRole('radio', { name: 'Select #30' }).check();

  // a fork's code runs no setup or agent, so the choice falls back to Terminal and says why
  await expect(open.getByRole('radio', { name: 'Agent' })).toBeDisabled();
  await expect(open.getByRole('radio', { name: 'Review' })).toBeDisabled();
  await expect(open.getByRole('radio', { name: 'Terminal' })).toBeChecked();
  await expect(open.getByTitle('Fork pull requests open without setup or an agent')).toHaveCount(2);
  await expect(dialog.getByRole('status').filter({ hasText: 'Fork pull requests open without setup or an agent' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Create worktree' }).click();
  await expect.poll(() => created).toEqual({ mode: 'pull-request', number: 30, open: 'terminal' });
});

test('says a held pull request whose worktree is unresolved is already open elsewhere', async ({ page }) => {
  await stub(page, () => {});
  await page.goto('/');
  const dialog = await openNewWorktree(page);
  await dialog.getByRole('tab', { name: 'Pull request' }).click();
  const held = dialog.getByRole('group', { name: '#16: Held elsewhere; Open' });
  await expect(held).toContainText('Already open in another worktree');
  await expect(held.getByRole('radio')).toHaveCount(0);
});

test('keeps the Pull request tab when the list fails to load, saying so', async ({ page }) => {
  await stub(page, () => {});
  await page.route('**/api/projects/repo/switch-prs', route => route.fulfill({ status: 502, json: { error: 'GitHub is unreachable' } }));
  await page.goto('/');
  const dialog = await openNewWorktree(page);
  await dialog.getByRole('tab', { name: 'Pull request' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('Could not load pull requests.');
  await expect(dialog.getByRole('button', { name: 'Create worktree' })).toBeDisabled();
});
