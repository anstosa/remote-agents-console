import { expect, test, type Page } from '@playwright/test';

// model one server-owned row and revision for each exact command
function command(value: string, actionKind: 'browser' | 'mutation' | 'read', canonicalValue?: string) {
  const stop = canonicalValue === '/stop';
  return {
    value, canonicalValue,
    actionRevision: `revision:${value}`,
    descriptor: {
      rowId: `row:${value}`,
      actionId: `action:${value}`,
      actionKind, effectScope: 'conversation',
      authority: stop ? 'operator-confirmation' : 'operator',
      precondition: actionKind === 'browser' ? 'browser' : actionKind === 'read' ? 'connected' : 'idle',
      confirmation: stop ? 'explicit' : 'none'
    }
  };
}

const commands = [
  command('/config', 'browser'),
  command('/config status', 'read'),
  command('/config summary detailed', 'mutation'),
  command('/config summary none', 'mutation'),
  { ...command('/config summary concise', 'mutation'), unavailable: 'Summary selection is not proved.' },
  command('/goal', 'read'),
  command('/goal status', 'read'),
  command('/plan', 'mutation'),
  command('/plan status', 'read'),
  command('/hooks trust', 'browser'),
  command('/cwd', 'read', '/pwd'),
  command('/pet', 'browser', '/pets'),
  command('/clean', 'mutation', '/stop'),
  command('/invented', 'browser', '/pets')
];

// exercise rendered controls without touching a live conversation
async function mockCommands(page: Page, busy = false) {
  const posts: Array<{ path: string; body: unknown }> = [];
  const queued: Array<{ id: string; text: string; createdAt: string }> = [];
  const clear = command('/clear', 'mutation');
  // keep all privileged effects as observable mock requests
  await page.route('**/api/**', route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    // inventory alone is read-only
    if (path.endsWith('/native-background-terminals') && request.method() === 'GET') return route.fulfill({ json: {
      conversationId: 'thread-1', canPreviewStop: true, nativeAction: { actionId: 'native:literal:stop', actionRevision: 'a'.repeat(43) },
      terminals: [{ itemId: 'terminal-build', processId: '41', generation: '00000000-0000-7000-8000-000000000001' }]
    } });
    // record exact prompt and confirmation payloads
    if (request.method() === 'POST') {
      // ignore unrelated browser housekeeping posts
      if (path.endsWith('/prompt') || path.includes('/native-background-terminals/') || path.startsWith('/api/launch/hooks/')) posts.push({ path, body: request.postDataJSON() });
      // keep prompts queued while the mock agent works
      if (busy && path.endsWith('/prompt')) {
        const prompt = { id: `queued-prompt-${queued.length + 1}`, text: (request.postDataJSON() as { prompt: string }).prompt, createdAt: '2026-12-12T00:00:00Z' };
        queued.push(prompt);
        return route.fulfill({ status: 204, headers: { 'x-rac-prompt-id': prompt.id, ...(prompt.text === '/clear' ? { 'x-rac-prompt-confirmation': 'queue' } : {}) } });
      }
      // preview returns a reviewable scope rather than mutating it
      if (path === '/api/launch/hooks/review') return route.fulfill({ json: { reviewId: 'review-1', profile: '/profiles/current', hooks: [] } });
      // idle native controls report completion separately from queued prompts
      return route.fulfill({ status: 204, headers: !busy && path.endsWith('/prompt') ? { 'x-rac-prompt-handled': 'true' } : {} });
    }
    // expose one authenticated native composer
    if (path === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    // bind the catalog to the selected agent
    if (path === '/api/dashboard') return route.fulfill({ json: { generation: 1, projects: [], agents: [{
      id: 'omx-1', transport: 'structured', panel: 'transcript', kind: 'omx', home: '/workspace', title: '', attention: busy ? 'working' : 'finished', conversationId: 'thread-1',
      structured: { lifecycle: 'live', revision: 1, nativeActionCatalogRevision: 'catalog-1', nativeCapabilities: { backgroundTerminalList: true, backgroundTerminalStopPreview: true, backgroundTerminalStopCommit: true } }
    }] } });
    // advertise queueable clear only when exercising the busy composer
    if (path === '/api/agents/omx-1/commands') return route.fulfill({ json: { commands: busy ? [...commands, { ...clear, descriptor: { ...clear.descriptor, precondition: 'connected' } }] : commands } });
    // keep ordinary transcript and draft owners ready
    if (path.endsWith('/transcript')) return route.fulfill({ json: { items: [] } });
    // expose accepted queue entries independently from prompt history
    if (path.endsWith('/queued-prompts')) return route.fulfill({ json: { prompts: queued } });
    // avoid stale history affecting editor behavior
    if (path.endsWith('/prompt-history') || path.endsWith('/saved-prompts')) return route.fulfill({ json: { prompts: [] } });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  return posts;
}

// queue a native reset without blocking the next draft
test('queues /clear while the native agent is working', async ({ page }) => {
  const posts = await mockCommands(page, true);
  await page.goto('/');
  const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true });
  await prompt.fill('/cle');
  await page.getByRole('option', { name: '/clear', exact: true }).click();
  await expect(prompt).toHaveValue('/clear');
  await prompt.press('Enter');
  await expect(page.getByRole('button', { name: 'Queued prompts (1)' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Queueing', exact: true })).toHaveCount(0);
  await expect(prompt).toHaveValue('');
  await prompt.fill('Follow-up');
  await prompt.press('Enter');
  await page.getByRole('button', { name: 'Queued prompts (2)' }).click();
  await expect(page.getByRole('button', { name: 'Queueing', exact: true })).toHaveAttribute('aria-busy', 'true');
  await expect(page.getByLabel('Queued prompts', { exact: true }).locator('.queued-prompt-copy')).toHaveText(['/clear', 'Follow-up']);
  expect(posts.map(post => post.body)).toEqual([
    { prompt: '/clear', attachments: [], nativeAction: { actionId: 'action:/clear', actionRevision: 'revision:/clear' } },
    { prompt: 'Follow-up', attachments: [] }
  ]);
});

// partial forms replace only their active span and carry their exact token on submission
test('completes multiword commands without submitting or consuming nearby draft text', async ({ page }) => {
  const posts = await mockCommands(page);
  await page.goto('/');
  const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true });
  await prompt.fill('/config summary ');
  await expect(page.getByRole('option', { name: /summary concise/u })).toBeDisabled();
  await expect(page.getByRole('option', { name: '/config summary detailed', exact: true })).toBeEnabled();

  await prompt.fill('Before /config summary deOLD  after\nnext line');
  // place the caret inside the last command word
  await prompt.evaluate(input => (input as HTMLTextAreaElement).setSelectionRange('Before /config summary de'.length, 'Before /config summary de'.length));
  await prompt.press('t');
  await page.getByRole('option', { name: '/config summary detailed', exact: true }).click();
  await expect(prompt).toHaveValue('Before /config summary detailed  after\nnext line');
  await expect.poll(() => prompt.evaluate(input => (input as HTMLTextAreaElement).selectionStart)).toBe('Before /config summary detailed'.length);
  expect(posts).toEqual([]);

  await prompt.fill('Before /config summary  after');
  // complete from inside a separator run without consuming the surrounding spaces
  await prompt.evaluate(input => (input as HTMLTextAreaElement).setSelectionRange('Before /config summary '.length, 'Before /config summary '.length));
  await prompt.press('Space');
  await page.getByRole('option', { name: '/config summary detailed', exact: true }).click();
  await expect(prompt).toHaveValue('Before /config summary detailed   after');
  expect(posts).toEqual([]);

  await prompt.fill('/config sta');
  await expect(page.getByRole('option', { name: '/config status', exact: true })).toBeVisible();
  await prompt.press('Enter');
  await expect(prompt).toHaveValue('/config status');
  expect(posts).toEqual([]);
  await prompt.press('Enter');
  await expect.poll(() => posts).toEqual([{ path: '/api/agents/omx-1/prompt', body: {
    prompt: '/config status', attachments: [], nativeAction: { actionId: 'action:/config status', actionRevision: 'revision:/config status' }
  } }]);

  await prompt.fill('/config\t  status');
  // dismiss autocomplete to submit the author's exact whitespace
  await prompt.press('Escape');
  await prompt.press('Enter');
  await expect.poll(() => posts.at(-1)?.body).toEqual({
    prompt: '/config\t  status', attachments: [], nativeAction: { actionId: 'action:/config status', actionRevision: 'revision:/config status' }
  });

  await prompt.fill('Before /config status  after');
  // reselect the full form from its first word without duplicating the existing argument
  await prompt.evaluate(input => (input as HTMLTextAreaElement).setSelectionRange('Before /confi'.length, 'Before /confi'.length));
  await prompt.press('g');
  await prompt.press('Backspace');
  await page.getByRole('option', { name: '/config status', exact: true }).click();
  await expect(prompt).toHaveValue('Before /config status  after');
  expect(posts).toHaveLength(2);
});

// an earlier caret can complete matching arguments without replacing the surrounding prose
test('completes partial arguments to the right of the command caret', async ({ page }) => {
  const posts = await mockCommands(page);
  await page.goto('/');
  const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true });
  await prompt.fill('Before /confi sta  after');
  // put the caret inside the partial root and update the active suggestion
  await prompt.evaluate(input => (input as HTMLTextAreaElement).setSelectionRange('Before /conf'.length, 'Before /conf'.length));
  await prompt.press('x');
  await prompt.press('Backspace');
  await page.getByRole('option', { name: '/config status', exact: true }).click();
  await expect(prompt).toHaveValue('Before /config status  after');
  await expect.poll(() => prompt.evaluate(input => (input as HTMLTextAreaElement).selectionStart)).toBe('Before /config status'.length);
  expect(posts).toEqual([]);
});

// recognize the server's command separator without rewriting the request body
test('binds the exact form across newlines and nonbreaking spaces', async ({ page }) => {
  const posts = await mockCommands(page);
  await page.goto('/');
  const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true });
  // wait for the current selection's catalog before submitting
  await prompt.fill('/goal');
  await expect(page.getByRole('option', { name: '/goal status', exact: true })).toBeVisible();
  // exercise both root separators and separators between form arguments
  for (const [raw, form] of [
    ['/goal\nstatus', '/goal status'],
    ['/plan\u00a0status', '/plan status'],
    ['/config\nsummary\nnone', '/config summary none'],
    ['/config\u00a0summary\u00a0none', '/config summary none']
  ]) {
    await prompt.fill(raw);
    await prompt.press('Enter');
    await expect.poll(() => posts.at(-1)?.body).toEqual({
      prompt: raw, attachments: [], nativeAction: { actionId: `action:${form}`, actionRevision: `revision:${form}` }
    });
  }
});

// completing a browser command does not open its scope review until submission
test('completes hook trust separately from reviewing or confirming hooks', async ({ page }) => {
  const posts = await mockCommands(page);
  await page.goto('/');
  const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true });
  await prompt.fill('/hooks tr');
  await page.getByRole('option', { name: '/hooks trust', exact: true }).click();
  await expect(prompt).toHaveValue('/hooks trust');
  expect(posts).toEqual([]);
  await prompt.press('Enter');
  await expect(page.getByRole('alertdialog', { name: /review.*hooks/iu })).toBeVisible();
  await expect.poll(() => posts).toEqual([{ path: '/api/launch/hooks/review', body: { kind: 'omx', target: { type: 'agent', id: 'omx-1' } } }]);
});

// guard local browser aliases independently of their display metadata
test('aliases preserve exact action binding and stop only opens the existing confirmation flow', async ({ page }) => {
  const posts = await mockCommands(page);
  await page.goto('/');
  const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true });
  await prompt.fill('/cwd');
  await page.getByRole('option', { name: '/cwd', exact: true }).click();
  expect(posts).toEqual([]);
  await prompt.press('Enter');
  await expect.poll(() => posts).toEqual([{ path: '/api/agents/omx-1/prompt', body: {
    prompt: '/cwd', attachments: [], nativeAction: { actionId: 'action:/cwd', actionRevision: 'revision:/cwd' }
  } }]);

  await prompt.fill('/cle');
  await page.getByRole('option', { name: '/clean', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Stop background terminals' });
  await expect(dialog).toBeHidden();
  await prompt.press('Enter');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Preview stop' })).toBeDisabled();
  expect(posts).toHaveLength(1);
  await dialog.getByRole('button', { name: 'Close background terminal stop' }).click();

  await prompt.fill('/pet');
  await page.getByRole('option', { name: '/pet', exact: true }).click();
  await prompt.press('Enter');
  const petSettings = page.getByRole('region', { name: 'Browser pet settings' });
  await expect(petSettings).toBeVisible();
  expect(posts).toHaveLength(1);
  await petSettings.getByRole('button', { name: 'Done' }).click();

  await prompt.fill('/invented');
  await page.getByRole('option', { name: '/invented', exact: true }).click();
  await prompt.press('Enter');
  await expect.poll(() => posts).toHaveLength(2);
  await expect(petSettings).toBeHidden();

  // an adjacent filesystem segment is not an alias
  await prompt.fill('/cwd/some-path');
  await prompt.press('Enter');
  await expect.poll(() => posts.at(-1)?.body).toEqual({ prompt: '/cwd/some-path', attachments: [] });
});
