import { describe, expect, it } from 'vitest';
import { agentToolNames, createAgentTools, type AgentToolPorts } from '../src/integrations/mcp/agent-tools.js';
import { integrationTools } from '../src/integrations/mcp/catalog.js';
import { createDavoTools } from '../src/integrations/mcp/davo-tools.js';
import { mcpPermissionCapabilities, mcpToolAllowed } from '../src/integrations/mcp/permissions.js';
import { createWorkerTools, type DeveloperWorkerDependencies } from '../src/integrations/mcp/worker-tools.js';
import { createWorkspaceTools, type WorkspaceToolsDependencies } from '../src/integrations/mcp/workspace-tools.js';

// provide inert ports for descriptor construction
const ports = Object.fromEntries(agentToolNames.map(name => [name, async () => ({ ok: true, version: 'v2', value: {} })])) as AgentToolPorts;

// construct every descriptor without executing a domain operation
function descriptors() {
  return [
    ...integrationTools,
    ...createAgentTools(ports),
    ...createWorkspaceTools({} as WorkspaceToolsDependencies),
    ...createWorkerTools({} as DeveloperWorkerDependencies),
    ...createDavoTools({} as never)
  ];
}

describe('MCP capability permissions', () => {
  // keep the static manifest complete as tool registries evolve
  it('covers every runtime projection with one matching fail-closed lane', () => {
    const capabilities = new Map(mcpPermissionCapabilities.map(capability => [capability.name, capability]));
    const tools = descriptors();
    expect(tools).toHaveLength(151);
    expect(capabilities.size).toBe(135);
    // every audience projection must retain the same configurable lane
    for (const tool of tools) expect(capabilities.get(tool.name)?.mode).toBe(tool.risk === 'read' ? 'read' : 'write');
    expect(new Set(tools.map(tool => tool.name))).toEqual(new Set(capabilities.keys()));
  });

  // a cell is the operator's choice where set, else the manifest's default, and never opens a locked one
  it('reads one cell of the caller matrix', () => {
    expect(mcpToolAllowed(undefined, 'list_agents', 'chatgpt')).toBe(true);
    expect(mcpToolAllowed({ list_agents: { chatgpt: false } }, 'list_agents', 'chatgpt')).toBe(false);
    expect(mcpToolAllowed(undefined, 'run_stack_action', 'agents')).toBe(false);
    expect(mcpToolAllowed({ run_stack_action: { agents: true } }, 'run_stack_action', 'agents')).toBe(true);
    expect(mcpToolAllowed({ spawn_agent: { agents: true } }, 'spawn_agent', 'agents')).toBe(false);
    expect(mcpToolAllowed({ future_tool: { chatgpt: true } } as never, 'future_tool', 'chatgpt')).toBe(false);
  });
});
