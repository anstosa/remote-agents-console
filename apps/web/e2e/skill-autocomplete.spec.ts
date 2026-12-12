import { expect, test } from '@playwright/test';

test('includes repo-local skills in prompt autocomplete', async ({ page }) => {
  // serve one complete command catalog
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    if (url.pathname === '/api/dashboard') return route.fulfill({ json: { generation: 1, agents: [{ id: 'agent-1', sessionId: 'socket:$1', home: '/worktrees/ferry.fyi', title: 'Ready' }], projects: [] } });
    if (url.pathname === '/api/push/public-key') return route.fulfill({ json: {} });
    if (url.pathname === '/api/panes/ticket') return route.fulfill({ json: { ticket: 'log-ticket' } });
    if (url.pathname === '/api/agents/agent-1/saved-prompts') return route.fulfill({ json: { prompts: [] } });
    // return runtime and built-in commands
    if (url.pathname === '/api/agents/agent-1/commands') return route.fulfill({ json: { commands: [{ value: '$oh-my-codex:plan', description: 'Plan through the installed plugin.' }, { value: '$push', description: 'Review, commit, and push the current branch.' }, { value: '/permissions', description: 'Choose what Codex is allowed to do' }, { value: '/fast', description: 'Faster responses' }, { value: '/ultrafast', description: 'Fastest responses' }] } });
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });

  await page.goto('/');
  const prompt = page.getByRole('textbox', { name: 'Prompt' });
  await prompt.fill('$');
  await expect(page.getByRole('option', { name: /\$oh-my-codex:plan/u })).toBeVisible();
  await prompt.fill('/');
  await expect(page.getByRole('option', { name: /\/permissions/u })).toBeVisible();
  // both tier commands match the /fast search but enter should complete /fast
  await prompt.fill('/fast');
  await expect(page.getByRole('option', { name: /^\/fast\b/u })).toBeVisible();
  await expect(page.getByRole('option', { name: /^\/ultrafast\b/u })).toBeVisible();
  await prompt.press('Enter');
  await expect(prompt).toHaveValue('/fast');
  await expect(page.getByRole('listbox', { name: '/ commands' })).toHaveCount(0);
  await prompt.fill('$pu');

  const option = page.getByRole('option', { name: /\$push/u });
  await expect(option).toBeVisible();

  await option.click();
  await expect(prompt).toHaveValue('$push');
});

// native omx plugin workflows remain discoverable by their short names
test('shows and selects OMX workflows in native autocomplete without submitting', async ({ page }) => {
  const submitted: unknown[] = [];
  // publish the same typed prompt descriptors as the native command endpoint
  const commands = ['autopilot', 'deep-interview', 'ralplan'].map(name => ({
    value: `$oh-my-codex:${name}`,
    description: `Run OMX ${name}`,
    descriptor: { rowId: `skill:$oh-my-codex:${name}`, actionId: `native:skill:$oh-my-codex:${name}`, actionKind: 'prompt', effectScope: 'conversation', authority: 'operator', precondition: 'idle', confirmation: 'none' }
  }));
  const conflict = { value: '$commit', unavailable: 'Multiple enabled skills share this name.', descriptor: { rowId: 'skill:$commit', actionId: 'native:skill:$commit', actionKind: 'unavailable', effectScope: 'conversation', authority: 'none', precondition: 'unavailable', confirmation: 'none' } };
  // isolate browser rendering from host authentication and existing conversations
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    // record any accidental model submission
    if (path.endsWith('/prompt') && request.method() === 'POST') {
      submitted.push(request.postDataJSON());
      return route.fulfill({ status: 204 });
    }
    // expose one authenticated test browser
    if (path === '/api/auth/session') return route.fulfill({ json: { csrfToken: 'csrf-token', active: true, deviceName: 'Test device' } });
    // select an idle native omx conversation with typed skill support
    if (path === '/api/dashboard') return route.fulfill({ json: { generation: 1, projects: [], agents: [{
      id: 'omx-1', transport: 'structured', panel: 'transcript', kind: 'omx', home: '/workspace', title: '', attention: 'finished', conversationId: 'thread-1',
      structured: { lifecycle: 'live', revision: 1, nativeActionCatalogRevision: 'catalog-1', nativeCapabilities: { skillsList: true, skillsTypedInput: true } }
    }] } });
    // supply only independently selected plugin commands
    if (path === '/api/agents/omx-1/commands') return route.fulfill({ json: { commands: [...commands, conflict] } });
    // keep the idle transcript empty
    if (path.endsWith('/transcript')) return route.fulfill({ json: { items: [] } });
    // retain an empty queue and prompt history
    if (path.endsWith('/queued-prompts') || path.endsWith('/prompt-history') || path.endsWith('/saved-prompts')) return route.fulfill({ json: { prompts: [] } });
    // unrelated panels remain unavailable
    return route.fulfill({ status: 404, json: { error: 'not mocked' } });
  });
  await page.goto('/');
  const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true });
  await prompt.fill('$');
  await expect(page.getByRole('listbox', { name: '$ commands' }).getByRole('option')).toHaveCount(4);
  await expect(page.getByRole('option', { name: '$commit Multiple enabled skills share this name.', exact: true })).toBeDisabled();
  // substring search includes the plugin leaf rather than requiring its namespace
  for (const name of ['autopilot', 'deep-interview', 'ralplan']) {
    await prompt.fill(`$${name}`);
    const option = page.getByRole('option', { name: `$oh-my-codex:${name} Run OMX ${name}`, exact: true });
    await expect(option).toBeVisible();
    await expect(option).toBeEnabled();
  }
  await prompt.press('Enter');
  await expect(prompt).toHaveValue('$oh-my-codex:ralplan');
  await expect(page.getByRole('listbox', { name: '$ commands' })).toHaveCount(0);
  expect(submitted).toEqual([]);
});
