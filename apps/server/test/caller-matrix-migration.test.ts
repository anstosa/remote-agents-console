import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultButtons } from '../src/config/buttons.js';
import { acquireConfig } from '../src/migrations/boot.js';
import { needsCallerMatrixMigration, planCallerMatrixMigration } from '../src/migrations/caller-matrix.js';
import { isLegacyConfig, MigrationError, runMigration } from '../src/migrations/runner.js';
import { contentHash } from '../src/settings/proof.js';

const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });

// one config file in its own temporary directory
async function fixture(raw: unknown): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'rac-caller-matrix-'));
  directories.push(root);
  const configPath = join(root, 'config.json');
  await writeFile(configPath, JSON.stringify(raw));
  return configPath;
}

const origin = 'https://agents.example.com';

describe('caller matrix migration planner', () => {
  it('removes the old keys and writes nothing when every caller keeps its default tools', () => {
    const plan = planCallerMatrixMigration({ publicOrigin: origin, integrations: { enabled: true, mcp: { readEnabled: true, writeEnabled: false, dangerousEnabled: false }, realtime: { enabled: true, name: 'Davo', writeToolsEnabled: false } } });
    expect(plan).toEqual({ newConfig: { publicOrigin: origin, integrations: { enabled: true, realtime: { enabled: true, name: 'Davo' } } }, cells: 0, runBy: 0, errors: [] });
    expect(needsCallerMatrixMigration(plan.newConfig)).toBe(false);
  });

  it('writes a cell only where the old rules and the default disagree', () => {
    const plan = planCallerMatrixMigration({ publicOrigin: origin, integrations: { mcp: { writeEnabled: true, permissions: { list_worktrees: { read: false } } } }, conductor: { kind: 'pi', scopes: ['status:read', 'stack:operate'], permissions: { run_stack_action: { write: false } } } });
    const tools = (plan.newConfig.mcp as { tools: Record<string, Record<string, boolean>> }).tools;
    expect(plan.errors).toEqual([]);
    // ChatGPT writes turned on, one read held off for everyone
    expect(tools.run_stack_action).toEqual({ chatgpt: true, conductor: false });
    expect(tools.list_worktrees).toEqual({ chatgpt: false, davo: false, conductor: false });
    // a Conductor without prompts:write loses queueing, and keeps its stack:operate watch_command
    expect(tools.queue_prompt).toEqual({ chatgpt: true, conductor: false });
    expect(tools.watch_command).toBeUndefined();
    // Agents had no old rules
    expect(Object.values(tools).some(cells => 'agents' in cells)).toBe(false);
    expect(plan.newConfig.conductor).toEqual({ kind: 'pi' });
    expect(plan.newConfig.integrations).toEqual({});
    expect(Object.keys(plan.newConfig)).toEqual(['publicOrigin', 'integrations', 'mcp', 'conductor']);
  });

  it('turns Davo writes into its cells and never opens a cell that was locked', () => {
    const plan = planCallerMatrixMigration({ publicOrigin: origin, integrations: { mcp: { writeEnabled: true, dangerousEnabled: true, permissions: { delegate_request: { write: true } } }, realtime: { writeToolsEnabled: true } } });
    const tools = (plan.newConfig.mcp as { tools: Record<string, Record<string, boolean>> }).tools;
    expect(tools.delegate_request).toEqual({ davo: true });
    expect(tools.relay_agent_question_answer).toEqual({ davo: true });
    // dangerous for Davo was never reachable: Davo never held admin:dangerous
    expect(tools.prepare_confirmed_file_operation).toBeUndefined();
    expect(tools.bind_davo_target).toBeUndefined();
  });

  it('lets Davo keep running every existing shell button', () => {
    const pull = { text: 'Pull', color: 'green', style: 'outline', action: { shellCommand: 'git pull' } };
    const named = { text: 'Named', color: 'green', style: 'outline', action: { shellCommand: 'make', runBy: ['conductor'] } };
    const ask = { text: 'Ask', color: 'mauve', style: 'solid', action: { agentPrompt: 'explain' } };
    const plan = planCallerMatrixMigration({ buttons: { leftNav: [pull, ask, named], splits: { files: [pull] } }, projects: [{ id: 'atlas', path: '/srv/atlas', buttons: { issue: [pull] } }, { id: 'plain', path: '/srv/plain' }], integrations: { mcp: {} } });
    const davoPull = { ...pull, action: { shellCommand: 'git pull', runBy: ['davo'] } };
    expect(plan.errors).toEqual([]);
    expect(plan.runBy).toBe(3);
    expect(plan.newConfig.buttons).toEqual({ leftNav: [davoPull, ask, named], splits: { files: [davoPull] } });
    expect(plan.newConfig.projects).toEqual([{ id: 'atlas', path: '/srv/atlas', buttons: { issue: [davoPull] } }, { id: 'plain', path: '/srv/plain' }]);
  });

  it('leaves shell buttons alone in a config the stage does not migrate', () => {
    const raw = { buttons: { leftNav: [{ text: 'Pull', color: 'green', style: 'outline', action: { shellCommand: 'git pull' } }] } };
    expect(planCallerMatrixMigration(raw)).toEqual({ newConfig: raw, cells: 0, runBy: 0, errors: [] });
    expect(isLegacyConfig(raw)).toBe(false);
  });

  it('reports values the old schema refused and a config that already has the matrix', () => {
    expect(planCallerMatrixMigration({ integrations: { mcp: { writeEnabled: 'yes', permissions: { no_such_tool: { read: true }, list_agents: { write: true } } } }, conductor: { scopes: ['root'] } }).errors).toEqual([
      'conductor.scopes must list known scopes',
      'integrations.mcp.writeEnabled must be a boolean',
      'integrations.mcp.permissions.no_such_tool is not a known tool',
      'integrations.mcp.permissions.list_agents takes only a boolean `read`'
    ]);
    expect(planCallerMatrixMigration({ integrations: { mcp: {} }, mcp: { tools: {} } }).errors).toEqual(['configuration declares both `mcp` and the permission settings it replaces; migrate one representation only']);
  });
});

describe('caller matrix migration at boot', () => {
  it('rewrites the config once, keeps its own backup and attests the transition', async () => {
    const configPath = await fixture({ publicOrigin: origin, buttons: { ...defaultButtons, tabLead: [{ text: 'Pull', color: 'green', style: 'outline', action: { shellCommand: 'git pull' } }] }, integrations: { enabled: true, mcp: { writeEnabled: true } } });
    await writeFile(`${configPath}.pre-buttons.bak`, 'earlier migration backup');
    const original = await readFile(configPath, 'utf8');
    let transition: unknown;
    const lines: string[] = [];
    const config = await acquireConfig({ RAC_CONFIG: configPath }, line => lines.push(line), (_content, migration) => { transition = migration; });
    const migrated = await readFile(configPath, 'utf8');
    expect(transition).toEqual({ kind: 'caller-matrix-v1', fromHash: contentHash(original), toHash: contentHash(migrated) });
    expect(await readFile(`${configPath}.pre-caller-matrix.bak`, 'utf8')).toBe(original);
    expect(lines.join('')).toMatch(/MCP scopes, gates and permission tables migrated to mcp\.tools \(\d+ cells\)/u);
    expect(lines.join('')).toContain('runBy: [davo] written on 1 shell button');
    expect(config.mcpTools.queue_prompt).toEqual({ chatgpt: true });
    expect(config.buttons?.tabLead[0]?.action).toEqual({ shellCommand: 'git pull', runBy: ['davo'] });
    expect(isLegacyConfig(JSON.parse(migrated))).toBe(false);
  });

  it('warns when an older backup keeps this run\'s bytes from being saved', async () => {
    const configPath = await fixture({ publicOrigin: origin, buttons: defaultButtons, integrations: { mcp: { writeEnabled: true } } });
    await writeFile(`${configPath}.pre-caller-matrix.bak`, 'earlier attempt');
    const report = await runMigration({ configPath });
    expect(report.backups).toEqual([]);
    expect(report.warnings).toContain(`${configPath}.pre-caller-matrix.bak already exists and was kept; these original bytes were not backed up`);
    expect(await readFile(`${configPath}.pre-caller-matrix.bak`, 'utf8')).toBe('earlier attempt');
  });

  it('refuses a config with both representations without writing', async () => {
    const configPath = await fixture({ publicOrigin: origin, buttons: defaultButtons, integrations: { mcp: {} }, mcp: { tools: {} } });
    const original = await readFile(configPath, 'utf8');
    await expect(runMigration({ configPath })).rejects.toBeInstanceOf(MigrationError);
    expect(await readFile(configPath, 'utf8')).toBe(original);
  });
});
