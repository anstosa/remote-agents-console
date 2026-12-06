import { expect, test, type Page, type Route } from '@playwright/test';

type Job = { id: string; kind: 'codex' | 'omx'; phase: 'checking' | 'waiting' | 'answering' | 'ready' | 'failed' | 'cancelled'; fields?: Array<{ id: string; header: string; question: string; options: Array<{ label: string; description: string }>; isOther: boolean; isSecret: boolean }> };

const capability = { launchable: true, program: '/bin/codex', stateSource: 'reported', turnCapture: true, conversations: true, naming: false, inlineQuestions: true, steer: false, commands: false, sandbox: false };
const dashboard = { generation: 1, adapters: { codex: { ...capability, transport: 'structured', transports: { structured: capability } } }, agents: [], projects: [{ id: 'proj', label: 'Proj', available: true, worktrees: [{ id: 'cora', label: 'Cora', path: '/worktrees/cora', available: true, pinned: true, order: 1, launch: { kind: 'codex', origin: 'worktree' } }] }] };
const options = { kinds: [{ kind: 'codex', optionsRevision: 'native-rev', modelPolicy: { state: 'native-default', allowed: [], defaultSelection: { mode: 'native-default' }, catalog: [], catalogStatus: 'unavailable', message: 'Codex uses its native default.' }, security: { controls: [{ id: 'filesystem', label: 'Filesystem', icon: 'file', options: [{ id: 'inherit', label: 'Default', risk: 'normal', detail: 'Use configured policy' }, { id: 'read-only', label: 'Read only', risk: 'normal', detail: 'No workspace writes' }] }], defaults: { filesystem: 'inherit' }, constraints: [], status: 'ready' } }] };
const fields = [
  { id: 'colour', header: 'Colour', question: 'Which fictional colour do you prefer?', options: [{ label: 'Blue', description: 'Cool' }, { label: 'Green', description: 'Calm' }], isOther: false, isSecret: false },
  { id: 'reason', header: 'Reason', question: 'Why?', options: [], isOther: false, isSecret: false }
];

// mount one structured Codex launch surface with a mutable server-owned canary
async function mount(page: Page, initialJob: Job | null = null) {
  let job = initialJob;
  let proved = false;
  const checks: unknown[] = [];
  const answers: unknown[] = [];
  const starts: unknown[] = [];
  const cancels: unknown[] = [];
  await page.route('**/api/**', async (route: Route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    // retain the authenticated browser fixture
    if (path === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (path === '/api/dashboard') return route.fulfill({ json: dashboard });
    if (path === '/api/push/public-key') return route.fulfill({ json: {} });
    if (path === '/api/agents/updates') return route.fulfill({ json: { agents: [] } });
    if (path === '/api/launch/options') return route.fulfill({ json: options });
    if (path === '/api/launch/native-compatibility/status') return route.fulfill({ json: job });
    if (path === '/api/launch/native-compatibility/check') {
      const body = request.postDataJSON() as { choice?: { security?: unknown } };
      checks.push(body);
      return route.fulfill({ json: proved && body.choice?.security === undefined ? { state: 'ready', kind: 'codex', generationId: 'generation', proofId: 'proof', contextId: 'context', provedAt: new Date().toISOString() } : { state: 'needs-validation', reason: 'validation_required' } });
    }
    if (path === '/api/launch/native-compatibility/start') { starts.push(request.postDataJSON()); return route.fulfill({ json: { id: 'canary-1', kind: 'codex', phase: 'checking' } }); }
    if (path === '/api/launch/native-compatibility/answer') {
      answers.push(request.postDataJSON());
      job = { id: 'canary-1', kind: 'codex', phase: 'answering' };
      return route.fulfill({ status: 204 });
    }
    if (path === '/api/launch/native-compatibility/cancel') { cancels.push(request.postDataJSON()); job = { id: job?.id ?? 'canary-1', kind: job?.kind ?? 'codex', phase: 'cancelled' }; return route.fulfill({ status: 204 }); }
    // unrelated dashboard reads remain inert
    if (request.method() === 'GET') return route.fulfill({ json: {} });
    return route.fulfill({ status: 204 });
  });
  await page.goto('/');
  return {
    answers,
    cancels,
    checks,
    starts,
    // expose only fixed canary transitions owned by this fixture
    waiting: () => { job = { id: 'canary-1', kind: 'codex', phase: 'waiting', fields }; },
    answering: () => { job = { id: 'canary-1', kind: 'codex', phase: 'answering' }; },
    ready: () => { proved = true; job = { id: 'canary-1', kind: 'codex', phase: 'ready' }; }
  };
}

// find the native card in the desktop launch chooser
async function codexCard(page: Page) {
  await page.getByRole('region', { name: 'Workspace toolbar' }).getByRole('button', { name: 'Choose agent' }).click();
  return page.getByRole('menu', { name: 'Choose agent' }).getByRole('group', { name: 'Codex agent' });
}

test('native validation question survives flyout closure and reload without an automatic answer', async ({ page }) => {
  const fixture = await mount(page);
  const card = await codexCard(page);
  await expect(card.getByRole('menuitem', { name: 'Launch Codex', exact: true })).toBeDisabled();
  await card.getByRole('button', { name: 'Validate native questions' }).click();
  await expect.poll(() => fixture.starts).toHaveLength(1);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu', { name: 'Choose agent' })).toHaveCount(0);
  fixture.waiting();
  const dialog = page.getByRole('dialog', { name: 'Compatibility validation' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('radio')).toHaveCount(2);
  await expect(dialog.getByRole('radio', { checked: true })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: /Dismiss|Close/u })).toHaveCount(0);
  await expect(dialog.getByRole('radio', { name: /Blue/u })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(dialog.getByRole('button', { name: 'Cancel validation' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('radio', { name: /Blue/u })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();

  // browser reload rehydrates the same pending native request
  await page.reload();
  const restored = page.getByRole('dialog', { name: 'Compatibility validation' });
  await expect(restored).toBeVisible();
  await expect(restored.getByRole('radio', { checked: true })).toHaveCount(0);
  await restored.getByRole('radio', { name: /Blue/u }).check();
  await restored.getByRole('textbox', { name: 'Reason answer' }).fill('Explicit fixture answer');
  // repeated browser events still produce one exact answer mutation
  await restored.getByRole('button', { name: 'Submit answers' }).evaluate(button => { button.click(); button.click(); });
  await expect.poll(() => fixture.answers).toEqual([{ id: 'canary-1', answers: { colour: 'Blue', reason: 'Explicit fixture answer' } }]);
  await expect(restored.getByRole('status')).toHaveText('Answer accepted. Waiting for agent confirmation.');

  // an accepted answer remains pending after another reload until native settlement
  fixture.answering();
  await page.reload();
  await expect(page.getByRole('dialog', { name: 'Compatibility validation' }).getByRole('status')).toHaveText('Answer accepted. Waiting for agent confirmation.');
  fixture.ready();
  await expect(page.getByRole('dialog', { name: 'Compatibility validation' })).toHaveCount(0);

  // only the exact proved launch choice is enabled
  const readyCard = await codexCard(page);
  await expect(readyCard.getByText('Native questions verified')).toBeVisible();
  await expect(readyCard.getByRole('menuitem', { name: 'Launch Codex', exact: true })).toBeEnabled();
  await readyCard.getByRole('button', { name: /^Codex security/u }).click();
  await page.getByLabel('Read only').check();
  await page.keyboard.press('Escape');
  await expect(readyCard.getByRole('menuitem', { name: 'Launch Codex', exact: true })).toBeDisabled();
  await expect.poll(() => fixture.checks.some(value => JSON.stringify(value).includes('read-only'))).toBe(true);
});

test('native validation dialog fits a phone viewport without preselecting an answer', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const fixture = await mount(page, { id: 'canary-mobile', kind: 'omx', phase: 'waiting', fields });
  const dialog = page.getByRole('dialog', { name: 'Compatibility validation' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('radio', { checked: true })).toHaveCount(0);
  const box = await dialog.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  await expect(dialog.getByRole('button', { name: 'Cancel validation' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel validation' }).click();
  await expect.poll(() => fixture.cancels).toEqual([{ id: 'canary-mobile' }]);
  await expect(dialog).toHaveCount(0);
});
