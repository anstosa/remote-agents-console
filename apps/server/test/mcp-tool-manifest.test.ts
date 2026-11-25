import { describe, expect, it } from 'vitest';
import type { IntegrationConfig } from '../src/config/schema.js';
import { internalIntegrationScopes, supportedIntegrationScopes, type IntegrationPrincipal, type IntegrationScope } from '../src/integrations/auth/index.js';
import { agentToolNames, createAgentTools, type AgentToolPorts } from '../src/integrations/mcp/agent-tools.js';
import { createDavoTools } from '../src/integrations/mcp/davo-tools.js';
import { IntegrationGateway } from '../src/integrations/mcp/gateway.js';
import { integrationTools } from '../src/integrations/mcp/catalog.js';
import { mcpCallerDefault, mcpPermissionCapabilities, mcpToolCallers, type McpToolCells } from '../src/integrations/mcp/permissions.js';
import { planCallerMatrixMigration } from '../src/migrations/caller-matrix.js';
import { createWorkerTools, type DeveloperWorkerDependencies } from '../src/integrations/mcp/worker-tools.js';
import { createWorkspaceTools, type WorkspaceToolsDependencies } from '../src/integrations/mcp/workspace-tools.js';

// every developer descriptor the console registers, with inert ports
const ports = Object.fromEntries(agentToolNames.map(name => [name, async () => ({ ok: true, version: 'v2', value: {} })])) as AgentToolPorts;
const developerTools = [...createAgentTools(ports), ...createWorkspaceTools({} as WorkspaceToolsDependencies), ...createWorkerTools({} as DeveloperWorkerDependencies), ...createDavoTools({} as never)];

const scopes = ['status:read', 'logs:read', 'files:read', 'prompts:write', 'agents:control', 'stack:operate', 'review:write', 'admin:dangerous', 'agents:spawn', 'notes:write', 'github:read', 'files:write'];
const gates = { readEnabled: true, writeEnabled: false, dangerousEnabled: false };
const realtime = { enabled: true, writeToolsEnabled: false };

// one named deployment as it was configured before the caller matrix, and the scopes ChatGPT's token holds
type Deployment = { integrations: { enabled: boolean; mcp: Record<string, unknown>; realtime: Record<string, unknown> }; conductor?: Record<string, unknown>; oauthScopes?: readonly IntegrationScope[] };
const deployments: Record<string, Deployment> = {
  defaults: { integrations: { enabled: true, mcp: gates, realtime } },
  'ChatGPT writes and dangerous on': { integrations: { enabled: true, mcp: { ...gates, writeEnabled: true, dangerousEnabled: true }, realtime } },
  'integrations off': { integrations: { enabled: false, mcp: gates, realtime } },
  'reads off': { integrations: { enabled: true, mcp: { ...gates, readEnabled: false }, realtime } },
  'Davo writes on': { integrations: { enabled: true, mcp: gates, realtime: { ...realtime, writeToolsEnabled: true } } },
  'Davo off': { integrations: { enabled: true, mcp: gates, realtime: { ...realtime, enabled: false } } },
  'Conductor with every scope': { integrations: { enabled: true, mcp: gates, realtime }, conductor: { scopes } },
  'Conductor with reduced scopes': { integrations: { enabled: true, mcp: gates, realtime }, conductor: { scopes: ['status:read', 'prompts:write'] } },
  'ceiling overrides': { integrations: { enabled: true, mcp: { ...gates, writeEnabled: true, permissions: { delegate_request: { write: true }, bind_davo_target: { write: true }, answer_davo_choice: { write: true }, list_worktrees: { read: false }, queue_prompt: { write: false } } }, realtime: { ...realtime, writeToolsEnabled: true } } },
  'every gate and scope': { integrations: { enabled: true, mcp: { ...gates, writeEnabled: true, dangerousEnabled: true }, realtime: { ...realtime, writeToolsEnabled: true } }, conductor: { scopes }, oauthScopes: internalIntegrationScopes },
  // the old ceiling defaulted every tool on but these three, so this turns every lane the other way
  // added with the matrix, so its snapshot was not recorded from the old gateway; a fuzz of old against new configs matched it
  'every ceiling cell flipped': { integrations: { enabled: true, mcp: { ...gates, writeEnabled: true, dangerousEnabled: true, permissions: Object.fromEntries(mcpPermissionCapabilities.map(tool => [tool.name, { [tool.mode]: ['answer_davo_choice', 'bind_davo_target', 'delegate_request'].includes(tool.name) }])) }, realtime: { ...realtime, writeToolsEnabled: true } }, conductor: { scopes, permissions: { spawn_agent: { write: false } } } },
  reductions: { integrations: { enabled: true, mcp: gates, realtime: { ...realtime, permissions: { list_agents: { read: false } } } }, conductor: { permissions: { spawn_agent: { write: false }, list_worktrees: { read: false } } } }
};

// the tools each caller is offered once the deployment is migrated, `+` marking a developer contract
function listings({ oauthScopes = supportedIntegrationScopes, ...source }: Deployment): Record<string, string> {
  const plan = planCallerMatrixMigration({ publicOrigin: 'https://agents.example.com', ...source });
  expect(plan.errors).toEqual([]);
  const migrated = plan.newConfig as { integrations: { enabled: boolean; realtime: { enabled: boolean } }; mcp?: { tools: McpToolCells } };
  const config: IntegrationConfig = { enabled: migrated.integrations.enabled, realtime: { enabled: migrated.integrations.realtime.enabled, name: 'Davo', context: '' }, multiInstance: { enabled: false } };
  const gateway = new IntegrationGateway({ config, ...(migrated.mcp === undefined ? {} : { tools: migrated.mcp.tools }), instanceId: 'https://agents.example.com', developerTools: () => developerTools } as never);
  const callers: Record<string, IntegrationPrincipal> = {
    chatgpt: { authentication: 'oauth', subjectId: 'user', clientId: 'chatgpt', audience: 'aud', scopes: [...oauthScopes] },
    davo: { authentication: 'realtime', subjectId: 'voice', audience: 'aud', leaseKey: 'lease' },
    conductor: { authentication: 'conductor', subjectId: 'conductor-1', clientId: 'conductor', audience: 'aud', places: () => true }
  };
  return Object.fromEntries(Object.entries(callers).map(([caller, principal]) => [caller, gateway.listTools(principal).map(tool => `${'execute' in tool ? '+' : ''}${tool.name}`).sort().join(' ')]));
}

describe('console tool callers', () => {
  // the listings recorded under the old scopes, gates and permission tables, before the manifest
  it.each(Object.keys(deployments))('offers each caller the same tools: %s', name => {
    expect(listings(deployments[name]!)).toMatchSnapshot();
  });
});

describe('console tool manifest', () => {
  // every default is reviewed: adding a tool or changing a cell fails here first
  it('declares each tool\'s risk and default per caller', () => {
    const rows = mcpPermissionCapabilities.map(tool => [tool.name, tool.risk, ...mcpToolCallers.map(caller => `${caller}:${tool.callers[caller] ?? 'missing'}`)].join(' '));
    expect(rows).toMatchSnapshot();
  });

  it('names every caller on every tool', () => {
    for (const tool of mcpPermissionCapabilities) expect(Object.keys(tool.callers).sort()).toEqual([...mcpToolCallers].sort());
  });

  it('never allows a dangerous tool by default', () => {
    const dangerous = mcpPermissionCapabilities.filter(tool => tool.risk === 'dangerous');
    expect(dangerous.length).toBeGreaterThan(0);
    for (const tool of dangerous) for (const caller of mcpToolCallers) expect(mcpCallerDefault(tool.name, caller)).not.toBe('on');
    // and no caller is offered one under the default deployment
    const offered = Object.values(listings(deployments.defaults!)).join(' ').split(' ').map(name => name.replace(/^\+/u, ''));
    expect(offered.filter(name => dangerous.some(tool => tool.name === name))).toEqual([]);
  });

  // execute_file_operation runs a destructive preparation only for Davo, so Davo needs all three cells;
  // while any is 'never', the operator's prepare_confirmed_file_operation cell cannot open destructive Files
  it('keeps destructive Files unreachable while any of Davo\'s Files operation cells is never', () => {
    const chain = ['prepare_file_operation', 'prepare_confirmed_file_operation', 'execute_file_operation'];
    expect(chain.some(name => mcpCallerDefault(name, 'davo') === 'never')).toBe(true);
    for (const caller of mcpToolCallers.filter(caller => caller !== 'davo')) expect(mcpCallerDefault('prepare_confirmed_file_operation', caller)).toBe('never');
  });

  it('declares the risk every registered contract of the tool has', () => {
    const risks = new Map(mcpPermissionCapabilities.map(tool => [tool.name, tool.risk]));
    for (const tool of [...integrationTools, ...developerTools]) expect([tool.name, risks.get(tool.name)]).toEqual([tool.name, tool.risk]);
  });

  it('locks a tool without a manifest entry for every caller', () => {
    for (const caller of mcpToolCallers) expect(mcpCallerDefault('future_tool', caller)).toBe('never');
  });
});
