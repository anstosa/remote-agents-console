import { expect, test, type Locator, type Page } from '@playwright/test';
import { applicationSettingsSchema } from '../../server/src/settings/schema.js';
import { mcpPermissionGroups } from '../../server/src/integrations/mcp/permission-groups.js';
import { mcpPermissionCapabilities, mcpToolCallers, type McpToolCaller } from '../../server/src/integrations/mcp/permissions.js';
import { applyPatch } from '../../server/src/settings/patches.js';
import type { SettingsPatch } from '../src/settings/contracts.js';
import { mockAccountSocket } from './account-fixture.js';

type Transaction = { changes: Array<{ sourceId: string; patches?: SettingsPatch[] }> };
type SetupOptions = {
  writable?: boolean;
  tools?: unknown;
  integrations?: boolean;
  davo?: boolean;
  agents?: boolean;
  conductor?: 'enabled' | 'disabled' | 'absent';
  invalidPath?: string[];
  observerFirst?: boolean;
  reconnectDenied?: boolean;
};

// mount the real settings schema with an isolated in-memory configuration
async function setup(page: Page, options: SetupOptions = {}) {
  await mockAccountSocket(page);
  const conductor = options.conductor === 'absent' ? undefined : {
    enabled: options.conductor !== 'disabled',
    kind: 'pi',
    project: 'fixture',
    model: 'fixture/model'
  };
  const value = {
    name: 'Fixture',
    integrations: { enabled: options.integrations ?? true, realtime: { enabled: options.davo ?? true } },
    agents: { enabled: options.agents ?? true },
    ...(options.tools === undefined ? {} : { mcp: { tools: options.tools } }),
    ...(conductor === undefined ? {} : { conductor })
  };
  const source = { id: 'app', label: 'Application config', format: 'json', exists: true, writable: options.writable ?? true, protected: false, tracked: false, revisionId: 'app-r1', apply: 'rac-restart', value: value as unknown, content: JSON.stringify(value), schema: applicationSettingsSchema() };
  const validations: Transaction[] = [];
  const saves: Transaction[] = [];
  let settingsReads = 0;
  let sessionReads = 0;
  // keep every settings request away from the host configuration
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    // provide the normal authenticated application shell
    if (path === '/api/auth/session') {
      sessionReads += 1;
      return route.fulfill({ json: { csrfToken: 'fixture-csrf', active: !(options.reconnectDenied && sessionReads > 1), deviceName: 'Fixture', server: { name: 'Fixture', url: 'https://fixture.invalid', remotes: [] }, davo: { enabled: false, available: false, name: 'Davo', context: '' } } });
    }
    // keep the dashboard independent of developer services
    if (path === '/api/dashboard') return route.fulfill({ json: { generation: 1, agents: [], projects: [], cleanupPending: 0, reviews: [], reviewTour: { available: false } } });
    // provide only a synthetic socket ticket
    if (path === '/api/dashboard/ticket') return route.fulfill({ json: { ticket: 'fixture' } });
    // preserve the standard settings transaction metadata
    if (path === '/api/settings/status') return route.fulfill({ json: { pending: false, targets: [], effective: 'known', restartAvailable: true } });
    // load the current in-memory source including saved overrides
    if (path === '/api/settings' && request.method() === 'GET') {
      settingsReads += 1;
      const observer = options.observerFirst === true && settingsReads === 1;
      const snapshotSource = observer ? { ...source, writable: false } : source;
      return route.fulfill({ json: { version: 1, revisionId: source.revisionId, installationKind: 'compose', sources: [snapshotSource], status: { pending: false, targets: [], effective: 'known', restartAvailable: true } } });
    }
    // validate without ever mutating a source
    if (path === '/api/settings/validate') {
      validations.push(request.postDataJSON());
      return route.fulfill({ json: { valid: options.invalidPath === undefined, issues: options.invalidPath === undefined ? [] : [{ sourceId: 'app', path: options.invalidPath, code: 'fixture', message: 'Permission fixture issue.' }], warnings: [] } });
    }
    // save only the explicit application leaf patches
    if (path === '/api/settings' && request.method() === 'PATCH') {
      const body = request.postDataJSON() as Transaction;
      saves.push(body);
      // apply the same patch semantics as the real settings service
      for (const change of body.changes) {
        // unrelated sources must never enter this fixture transaction
        if (change.sourceId !== 'app') throw new Error('unexpected source');
        // retain omitted defaults rather than materializing the catalog
        for (const patch of change.patches ?? []) source.value = applyPatch(source.value, patch);
      }
      source.revisionId = `app-r${saves.length + 1}`;
      source.content = JSON.stringify(source.value);
      return route.fulfill({ json: { version: 1, revisionId: source.revisionId, installationKind: 'compose', sources: [source], status: { pending: true, targets: ['rac'], effective: 'known', restartAvailable: true } } });
    }
    // unrelated optional integrations remain disabled
    if (path === '/api/settings/cloudflare/health') return route.fulfill({ json: { state: 'disabled', failures: 0, reconnecting: false, canReconnect: false } });
    // expose no connection configuration
    if (path === '/api/settings/cloudflare') return route.fulfill({ json: { supported: false, enabled: false, connected: false, tokenPresent: false } });
    // unavailable optional reads have no mutation effect
    return route.fulfill({ status: 404, json: { error: 'fixture_unavailable' } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Global settings' }).first().click();
  const settings = page.getByRole('dialog', { name: 'Settings' });
  await settings.getByRole('navigation', { name: 'Settings sources' }).getByRole('button', { name: 'MCP', exact: true }).click();
  await expect(settings.getByRole('heading', { name: 'MCP', level: 2 })).toBeVisible();
  return { settings, source, validations, saves, reads: () => ({ settings: settingsReads, session: sessionReads }) };
}

const labels: Record<McpToolCaller, string> = { chatgpt: 'ChatGPT', davo: 'Davo', conductor: 'Conductor', agents: 'Agents' };
const manifest = new Map(mcpPermissionCapabilities.map(capability => [capability.name as string, capability]));
// one caller's checkbox on a capability group's row, or on one tool's row once its group is open
const groupCell = (settings: Locator, group: string, caller: McpToolCaller) => settings.locator(`[data-mcp-group="${group}"] td[data-caller="${caller}"]`).getByRole('checkbox');
const toolCell = (settings: Locator, tool: string, caller: McpToolCaller) => settings.locator(`[data-mcp-tool="${tool}"] td[data-caller="${caller}"]`).getByRole('checkbox');
const patchesOf = (saves: Transaction[]) => saves.flatMap(save => save.changes.flatMap(change => change.patches ?? []));

// every group shows each caller's defaults from the manifest, and a column with no open cell is locked
test('shows each capability group with every caller\'s defaults without dirtying settings', async ({ page }) => {
  const { settings, validations, saves } = await setup(page);
  await expect(settings.locator('[data-mcp-group]')).toHaveCount(mcpPermissionGroups.length);
  await expect(settings.locator('[data-mcp-tool]')).toHaveCount(0);
  await expect(settings.getByRole('table', { name: 'Console tools by caller' }).getByRole('columnheader')).toHaveText(['Capability', 'ChatGPT', 'Davo', 'Conductor', 'Agents']);
  for (const group of mcpPermissionGroups) {
    for (const caller of mcpToolCallers) {
      const cells = [...group.read, ...group.write].map(name => manifest.get(name)!.callers[caller]).filter(cell => cell !== 'never');
      const control = groupCell(settings, group.name, caller);
      if (cells.length === 0) { await expect(control).toBeDisabled(); continue; }
      await expect(control).toBeEnabled();
      await expect(control).toHaveAttribute('aria-checked', cells.every(cell => cell === 'on') ? 'true' : cells.some(cell => cell === 'on') ? 'mixed' : 'false');
    }
  }
  await expect(settings.getByRole('button', { name: 'Save changes' })).toHaveCount(0);
  expect(validations).toEqual([]);
  expect(saves).toEqual([]);
});

// a group opens to its tools, each with its risk, and a locked cell says why
test('expands a group to its tools with their risk and locked cells', async ({ page }) => {
  const { settings } = await setup(page);
  const stack = settings.locator('[data-mcp-group="stack"]');
  await stack.getByRole('button', { name: 'Stack' }).click();
  await expect(stack.getByRole('button', { name: 'Stack' })).toHaveAttribute('aria-expanded', 'true');
  const action = settings.locator('[data-mcp-tool="run_stack_action"]');
  await expect(action).toContainText('run_stack_action');
  await expect(action).toContainText('Operational');
  await expect(toolCell(settings, 'run_stack_action', 'conductor')).toBeChecked();
  await expect(toolCell(settings, 'run_stack_action', 'agents')).not.toBeChecked();
  await expect(toolCell(settings, 'run_stack_action', 'davo')).toBeDisabled();
  await expect(toolCell(settings, 'run_stack_action', 'davo')).toHaveAttribute('title', 'Never offered to Davo.');
  await expect(toolCell(settings, 'run_stack_action', 'davo')).toHaveAccessibleDescription('Never offered to Davo.');
  await stack.getByRole('button', { name: 'Stack' }).click();
  await expect(settings.locator('[data-mcp-tool]')).toHaveCount(0);
});

// a cell is written only where it differs from the default, and a tool's record goes once it matches again
test('writes only the cells that differ from the default', async ({ page }) => {
  const { settings, source, saves } = await setup(page);
  await settings.locator('[data-mcp-group="stack"]').getByRole('button', { name: 'Stack' }).click();
  await toolCell(settings, 'run_stack_action', 'agents').check();
  await toolCell(settings, 'get_stack_status', 'chatgpt').uncheck();
  await toolCell(settings, 'get_stack_log', 'agents').check();
  await toolCell(settings, 'get_stack_log', 'agents').uncheck();
  await settings.getByRole('button', { name: 'Save changes' }).click();
  await expect.poll(() => saves.length).toBe(1);
  expect(source.value).toMatchObject({ mcp: { tools: { run_stack_action: { agents: true }, get_stack_status: { chatgpt: false } } } });
  expect((source.value as { mcp: { tools: Record<string, unknown> } }).mcp.tools).not.toHaveProperty('get_stack_log');
  expect(patchesOf(saves).every(patch => patch.path.length === 3 && patch.path[0] === 'mcp' && patch.path[1] === 'tools')).toBe(true);
});

// one caller's cell leaves the other callers' cells on the same tool alone
test('keeps another caller\'s cell when one caller returns to its default', async ({ page }) => {
  const { settings, source, saves } = await setup(page, { tools: { list_agents: { chatgpt: false, conductor: false } } });
  await settings.locator('[data-mcp-group="agents"]').getByRole('button', { name: 'Agents' }).click();
  await toolCell(settings, 'list_agents', 'chatgpt').check();
  await settings.getByRole('button', { name: 'Save changes' }).click();
  await expect.poll(() => saves.length).toBe(1);
  expect((source.value as { mcp: { tools: Record<string, unknown> } }).mcp.tools.list_agents).toEqual({ conductor: false });
});

// a cell turned on and back off leaves no empty `mcp` behind
test('stages nothing once every cell is back at its default', async ({ page }) => {
  const { settings } = await setup(page);
  await settings.locator('[data-mcp-group="stack"]').getByRole('button', { name: 'Stack' }).click();
  await toolCell(settings, 'run_stack_action', 'agents').check();
  await expect(settings.getByRole('button', { name: 'Save changes' })).toBeVisible();
  await toolCell(settings, 'run_stack_action', 'agents').uncheck();
  await expect(settings.getByRole('button', { name: 'Save changes' })).toHaveCount(0);
});

// a group checkbox sets every open tool in it for that caller, and shows a partial group as mixed
test('sets a whole group for one caller and shows partial groups as mixed', async ({ page }) => {
  const { settings, source, saves } = await setup(page, { tools: { list_notes: { agents: true } } });
  const notes = groupCell(settings, 'notes', 'agents');
  await expect(notes).toHaveAttribute('aria-checked', 'mixed');
  await notes.check();
  await settings.getByRole('button', { name: 'Save changes' }).click();
  await expect.poll(() => saves.length).toBe(1);
  const open = [...mcpPermissionGroups.find(group => group.name === 'notes')!.read, ...mcpPermissionGroups.find(group => group.name === 'notes')!.write].filter(name => manifest.get(name)!.callers.agents === 'off');
  expect(open.sort()).toEqual(['create_note', 'delete_note', 'list_notes', 'update_note']);
  for (const name of open) expect((source.value as { mcp: { tools: Record<string, unknown> } }).mcp.tools[name]).toEqual({ agents: true });
  await expect(notes).toHaveAttribute('aria-checked', 'true');
});

// "Only reads" allows every read the caller may make, including reads that default off, and denies every write
test('allows only reads in one column', async ({ page }) => {
  const { settings, source, saves } = await setup(page);
  await settings.getByRole('button', { name: 'Allow only reads for Conductor' }).click();
  await settings.getByRole('button', { name: 'Save changes' }).click();
  await expect.poll(() => saves.length).toBe(1);
  const tools = (source.value as { mcp: { tools: Record<string, Record<string, boolean>> } }).mcp.tools;
  expect(tools.queue_prompt).toEqual({ conductor: false });
  expect(tools.get_github_overview).toEqual({ conductor: true });
  expect(tools).not.toHaveProperty('list_agents');
  for (const [name, cells] of Object.entries(tools)) expect(Object.keys(cells)).toEqual(['conductor'], name);
  await expect(groupCell(settings, 'github', 'conductor')).toHaveAttribute('aria-checked', 'true');
});

// a caller whose switch is off keeps its column, greyed, with a way to its switch
test('greys a switched-off caller and links to its switch', async ({ page }) => {
  const { settings } = await setup(page, { agents: false, conductor: 'disabled' });
  await expect(settings.getByRole('columnheader', { name: 'Agents', exact: true })).toHaveClass('settings-mcp-off');
  await expect(groupCell(settings, 'stack', 'agents')).toBeDisabled();
  await expect(groupCell(settings, 'stack', 'agents')).toHaveAccessibleDescription('Agents is off.');
  await expect(settings.getByRole('button', { name: 'Allow only reads for Agents' })).toHaveCount(0);
  await settings.getByRole('button', { name: 'Turn on Agents' }).click();
  await expect(settings.getByRole('switch', { name: 'Agents use console tools' })).toBeFocused();
  await settings.getByRole('switch', { name: 'Agents use console tools' }).check();
  await expect(groupCell(settings, 'stack', 'agents')).toBeEnabled();
  await settings.getByRole('button', { name: 'Turn on Conductor' }).click();
  await expect(settings.getByRole('heading', { name: 'Conductor', level: 2 })).toBeVisible();
  await expect(settings.locator('[data-settings-search-highlight="true"]').getByRole('switch', { name: 'Conductor enabled' })).toBeVisible();
});

// Davo needs integrations on as well, so its link reaches whichever switch is off
test('links a switched-off Davo to the integrations switch, then to Voice', async ({ page }) => {
  const { settings } = await setup(page, { integrations: false, davo: true });
  for (const caller of ['chatgpt', 'davo'] as const) await expect(groupCell(settings, 'stack', caller)).toBeDisabled();
  await expect(settings.getByRole('columnheader', { name: 'Davo', exact: true })).toHaveClass('settings-mcp-off');
  await settings.getByRole('button', { name: 'Turn on Davo' }).click();
  await expect(settings.getByRole('switch', { name: 'ChatGPT and other OAuth clients' })).toBeFocused();
  await settings.getByRole('button', { name: 'Turn on ChatGPT' }).click();
  await expect(settings.getByRole('switch', { name: 'ChatGPT and other OAuth clients' })).toBeFocused();
  await settings.getByRole('switch', { name: 'ChatGPT and other OAuth clients' }).check();
  await expect(groupCell(settings, 'stack', 'davo')).toBeEnabled();
});

test('opens Voice from a switched-off Davo while integrations are on', async ({ page }) => {
  const { settings } = await setup(page, { davo: false });
  await settings.getByRole('button', { name: 'Turn on Davo' }).click();
  await expect(settings.getByRole('heading', { name: 'Voice', level: 2 })).toBeVisible();
  await expect(settings.locator('[data-settings-search-highlight="true"]').getByRole('switch')).toBeVisible();
});

// keep read-only sources immutable
test('keeps read-only sources immutable', async ({ page }) => {
  const { settings, saves } = await setup(page, { writable: false, tools: { list_agents: { chatgpt: false } } });
  await expect(groupCell(settings, 'agents', 'chatgpt')).toHaveAttribute('aria-checked', 'mixed');
  await expect(settings.getByRole('table').locator('input:enabled')).toHaveCount(0);
  for (const name of ['ChatGPT and other OAuth clients', 'Agents use console tools']) await expect(settings.getByRole('switch', { name })).toBeDisabled();
  expect(saves).toEqual([]);
});

// route validation feedback to the cell and the MCP page marker
test('shows cell validation errors without saving invalid changes', async ({ page }) => {
  const { settings, saves } = await setup(page, { invalidPath: ['mcp', 'tools', 'list_agents', 'chatgpt'] });
  await groupCell(settings, 'agents', 'chatgpt').click();
  await settings.getByRole('button', { name: 'Save changes' }).click();
  await expect(settings.getByRole('alert').filter({ hasText: 'Permission fixture issue.' })).toBeVisible();
  await expect(settings.getByRole('navigation').getByRole('button', { name: /^MCP(?:\s|$)/u })).toHaveAttribute('data-has-issues', 'true');
  expect(saves).toEqual([]);
});

// a tool's name finds its capability group on the MCP page
test('routes tool search to its group on the MCP page', async ({ page }) => {
  const { settings } = await setup(page);
  const search = settings.getByRole('searchbox', { name: 'Search settings', exact: true });
  await search.fill('list_agents');
  const results = page.getByRole('listbox', { name: 'Settings search results', exact: true });
  await results.getByRole('option').filter({ hasText: 'MCP' }).first().click();
  await expect(settings.getByRole('heading', { name: 'MCP', level: 2 })).toBeVisible();
  await expect(settings.locator('[data-mcp-group="agents"]')).toBeFocused();
});

// the matrix is the only permission table: Conductor and Voice have none
test('shows no permission table on the Conductor and Voice pages', async ({ page }) => {
  const { settings } = await setup(page);
  for (const surface of ['Conductor', 'Voice'] as const) {
    await settings.getByRole('navigation', { name: 'Settings sources' }).getByRole('button', { name: new RegExp(`^${surface}(?:\\s|$)`, 'u') }).click();
    await expect(settings.getByRole('heading', { name: surface, level: 2 })).toBeVisible();
    await expect(settings.locator('.settings-mcp-table')).toHaveCount(0);
    await expect(settings).not.toContainText('scope');
  }
});

// retain the shared source lock instead of allowing raw and structured edits together
test('disables the matrix while the application raw editor owns the source', async ({ page }) => {
  const { settings } = await setup(page);
  await settings.getByRole('navigation').getByRole('button', { name: 'Application', exact: true }).click();
  await settings.getByRole('button', { name: 'Edit base file' }).click();
  await settings.getByRole('navigation', { name: 'Settings sources' }).getByRole('button', { name: 'MCP', exact: true }).click();
  await expect(settings.getByRole('table', { name: 'Console tools by caller' }).locator('input:enabled')).toHaveCount(0);
});

// a displaced browser cannot promote its cached observer catalog
test('keeps the matrix locked when controller revalidation is denied', async ({ page }) => {
  const { settings, saves, reads } = await setup(page, { observerFirst: true, reconnectDenied: true });
  await expect.poll(() => reads().session).toBe(2);
  await expect(groupCell(settings, 'agents', 'chatgpt')).toBeDisabled();
  expect(reads().settings).toBe(1);
  expect(saves).toEqual([]);
});
