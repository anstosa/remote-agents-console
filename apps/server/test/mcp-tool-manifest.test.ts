import { describe, expect, it } from 'vitest';
import type { IntegrationConfig } from '../src/config/schema.js';
import { conductorOptInScopes, conductorScopes, internalIntegrationScopes, supportedIntegrationScopes, type IntegrationPrincipal, type IntegrationScope } from '../src/integrations/auth/index.js';
import { agentToolNames, createAgentTools, type AgentToolPorts } from '../src/integrations/mcp/agent-tools.js';
import { createDavoTools } from '../src/integrations/mcp/davo-tools.js';
import { IntegrationGateway } from '../src/integrations/mcp/gateway.js';
import { integrationTools } from '../src/integrations/mcp/catalog.js';
import { mcpCallerDefault, mcpPermissionCapabilities, mcpToolCallers, type McpPermissions } from '../src/integrations/mcp/permissions.js';
import { createWorkerTools, type DeveloperWorkerDependencies } from '../src/integrations/mcp/worker-tools.js';
import { createWorkspaceTools, type WorkspaceToolsDependencies } from '../src/integrations/mcp/workspace-tools.js';

// every developer descriptor the console registers, with inert ports
const ports = Object.fromEntries(agentToolNames.map(name => [name, async () => ({ ok: true, version: 'v2', value: {} })])) as AgentToolPorts;
const developerTools = [...createAgentTools(ports), ...createWorkspaceTools({} as WorkspaceToolsDependencies), ...createWorkerTools({} as DeveloperWorkerDependencies), ...createDavoTools({} as never)];

const defaults: IntegrationConfig = { enabled: true, mcp: { readEnabled: true, writeEnabled: false, dangerousEnabled: false }, realtime: { enabled: true, name: 'Davo', context: '', writeToolsEnabled: false }, multiInstance: { enabled: false } };
const davoScopes = (writes: boolean): IntegrationScope[] => ['status:read', 'logs:read', 'files:read', 'github:read', ...(writes ? ['prompts:write' as const] : [])];
const defaultConductorScopes = conductorScopes.filter(scope => !conductorOptInScopes.includes(scope));

// one named deployment: its config, the Conductor's reduction and scopes, or every scope for every caller
type Deployment = { config: IntegrationConfig; conductorPermissions?: McpPermissions; conductorScopes?: readonly IntegrationScope[]; everyScope?: true };
const deployments: Record<string, Deployment> = {
  defaults: { config: defaults },
  'ChatGPT writes and dangerous on': { config: { ...defaults, mcp: { ...defaults.mcp, writeEnabled: true, dangerousEnabled: true } } },
  'integrations off': { config: { ...defaults, enabled: false } },
  'reads off': { config: { ...defaults, mcp: { ...defaults.mcp, readEnabled: false } } },
  'Davo writes on': { config: { ...defaults, realtime: { ...defaults.realtime, writeToolsEnabled: true } } },
  'Davo off': { config: { ...defaults, realtime: { ...defaults.realtime, enabled: false } } },
  'Conductor with every scope': { config: defaults, conductorScopes },
  'Conductor with reduced scopes': { config: defaults, conductorScopes: ['status:read', 'prompts:write'] },
  'ceiling overrides': { config: { ...defaults, mcp: { ...defaults.mcp, writeEnabled: true, permissions: { delegate_request: { write: true }, bind_davo_target: { write: true }, answer_davo_choice: { write: true }, list_worktrees: { read: false }, queue_prompt: { write: false } } }, realtime: { ...defaults.realtime, writeToolsEnabled: true } } },
  'every gate and scope': { config: { ...defaults, mcp: { ...defaults.mcp, writeEnabled: true, dangerousEnabled: true }, realtime: { ...defaults.realtime, writeToolsEnabled: true } }, everyScope: true },
  reductions: { config: { ...defaults, realtime: { ...defaults.realtime, permissions: { list_agents: { read: false } } } }, conductorPermissions: { spawn_agent: { write: false }, list_worktrees: { read: false } } }
};

// the tools each caller is offered in one deployment, `+` marking a developer contract
function listings({ config, conductorPermissions, conductorScopes: conductor = defaultConductorScopes, everyScope }: Deployment): Record<string, string> {
  const gateway = new IntegrationGateway({ config, ...(conductorPermissions === undefined ? {} : { conductorPermissions }), instanceId: 'https://agents.example.com', developerTools: () => developerTools } as never);
  const callers: Record<string, IntegrationPrincipal> = {
    chatgpt: { authentication: 'oauth', subjectId: 'user', clientId: 'chatgpt', audience: 'aud', scopes: [...everyScope ? internalIntegrationScopes : supportedIntegrationScopes] },
    davo: { authentication: 'realtime', subjectId: 'voice', audience: 'aud', scopes: everyScope ? [...internalIntegrationScopes] : davoScopes(config.realtime.writeToolsEnabled), leaseKey: 'lease' },
    conductor: { authentication: 'conductor', subjectId: 'conductor-1', clientId: 'conductor', audience: 'aud', scopes: [...everyScope ? internalIntegrationScopes : conductor], places: () => true }
  };
  return Object.fromEntries(Object.entries(callers).map(([caller, principal]) => [caller, gateway.listTools(principal).map(tool => `${'execute' in tool ? '+' : ''}${tool.name}`).sort().join(' ')]));
}

describe('console tool callers', () => {
  // the listings recorded before the caller rules moved into the manifest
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

  it('allows no caller by default a tool the shared ceiling holds off', () => {
    for (const tool of mcpPermissionCapabilities.filter(candidate => !candidate.defaultEnabled)) expect(Object.values(tool.callers)).not.toContain('on');
  });

  it('declares the risk every registered contract of the tool has', () => {
    const risks = new Map(mcpPermissionCapabilities.map(tool => [tool.name, tool.risk]));
    for (const tool of [...integrationTools, ...developerTools]) expect([tool.name, risks.get(tool.name)]).toEqual([tool.name, tool.risk]);
  });

  it('locks a tool without a manifest entry for every caller', () => {
    for (const caller of mcpToolCallers) expect(mcpCallerDefault('future_tool', caller)).toBe('never');
  });
});
