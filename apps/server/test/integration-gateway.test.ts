import { mkdtemp, readFile, rm } from 'node:fs/promises';
import Fastify from 'fastify';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { developerTool, developerSuccess, type DeveloperTool } from '../src/integrations/mcp/developer-tool.js';
import { createAgentTools } from '../src/integrations/mcp/agent-tools.js';
import { createAgentOperations } from '../src/integrations/mcp/agent-operations.js';
import { createReviewDraftPort } from '../src/integrations/mcp/review-draft.js';
import { registerMcpServer } from '../src/integrations/mcp/server.js';
import type { FederationForwardContext } from '../src/integrations/federation/service.js';
import { PullRequestReviewError } from '../src/review-tour/pr-review.js';
import { IntegrationAuditService } from '../src/integrations/audit/service.js';
import type { AuditEvent } from '../src/integrations/audit/service.js';
import type { IntegrationPrincipal } from '../src/integrations/auth/index.js';
import { MaintenanceGate } from '../src/maintenance/gate.js';
import { IntegrationGateway } from '../src/integrations/mcp/gateway.js';
import { createWorkspaceTools, type WorkspaceToolsDependencies } from '../src/integrations/mcp/workspace-tools.js';
import { ConfiguredButtonCatalog } from '../src/button-actions/catalog.js';
import { defaultButtons } from '../src/config/buttons.js';
import { validateToolSchema } from '../src/integrations/mcp/legacy-output.js';
import { IntegrationPolicyService, IntegrationPolicyWriteError } from '../src/integrations/policy/service.js';
import { IntegrationControlService } from '../src/integrations/control/index.js';
import type { IntegrationConfig } from '../src/config/schema.js';
import { mcpCallerDefault, mcpPermissionCapabilities, type McpToolCells } from '../src/integrations/mcp/permissions.js';

const principal: IntegrationPrincipal = { authentication: 'oauth', subjectId: 'user', clientId: 'chatgpt', audience: 'https://agents.example.com/mcp', scopes: ['status:read', 'prompts:write'] };
const config: IntegrationConfig = { enabled: true, realtime: { enabled: true, name: 'Davo', context: '' }, multiInstance: { enabled: true } };
// the fixture's caller matrix: ChatGPT may also make its ordinary writes, and Davo relay answers
const fixtureCells: McpToolCells = { ...Object.fromEntries(mcpPermissionCapabilities.filter(tool => tool.callers.chatgpt === 'off' && tool.risk !== 'dangerous').map(tool => [tool.name, { chatgpt: true }])), relay_agent_question_answer: { davo: true } };

// create one private policy-backed gateway fixture
async function fixture(audit?: { record: (event: AuditEvent) => Promise<void> }, cells: McpToolCells = {}, tools: DeveloperTool[] = [], forwardProbe?: (context: FederationForwardContext) => boolean, switches: Partial<typeof config> = {}, agentsEnabled = false, maintenanceEnabled = false) {
  const root = await mkdtemp(join(tmpdir(), 'rac-gateway-'));
  let queued = 0;
  const stackActions: unknown[] = [];
  const scopes: unknown[] = [];
  const actors: unknown[][] = [];
  const githubCalls: unknown[] = [];
  const freshness = { state: 'cold', fetchedAt: null, ageSeconds: null, network: 'none', problem: null, backgroundPoll: 'none' };
  const orchestration = {
    githubOverview: async (input: unknown) => { githubCalls.push(['overview', input]); return { ok: true as const, version: 'v1' as const, value: { freshness, coverage: { viewer: null, repositories: [], lists: {}, notCovered: [] } } }; },
    githubPullRequest: async (input: unknown) => { githubCalls.push(['pull', input]); return { ok: true as const, version: 'v1' as const, value: { freshness, repository: 'octo/repo', number: 7, pullRequest: null } }; },
    scoped: (admits: unknown, ...actor: unknown[]) => { scopes.push(admits); actors.push(actor); return orchestration; },
    hasAgent: async () => true,
    listWorktrees: async () => ({ ok: true as const, version: 'v1' as const, value: [] }),
    listInstances: async () => ({ ok: true as const, version: 'v1' as const, value: [{ id: 'https://agents.example.com', name: 'Local', url: 'https://agents.example.com', local: true }] }),
    queuePrompt: async () => { queued += 1; return { ok: true as const, version: 'v1' as const, value: { accepted: true as const, prompt_id: 'prompt-id-12345678' } }; },
    deactivate: async () => ({ ok: true as const, version: 'v1' as const, value: { deactivated: true as const } }),
    runStackAction: async (input: unknown) => { stackActions.push(input); return { ok: true as const, version: 'v1' as const, value: { started: true as const } }; }
  };
  const forwarded: Array<{ instanceId: string; name: string; leaseBound: boolean }> = [];
  const policy = new IntegrationPolicyService(join(root, 'policy.json'));
  const control = new IntegrationControlService(() => 'browser-session');
  control.startVoice('browser-session', 'voice-session-123456789');
  const maintenance = maintenanceEnabled ? await MaintenanceGate.load(join(root, 'maintenance.json')) : undefined;
  const gateway = new IntegrationGateway({
    ...(maintenance === undefined ? {} : { maintenance }),
    config: { ...config, ...switches },
    tools: { ...fixtureCells, ...cells },
    agentsEnabled,
    instanceId: 'https://agents.example.com',
    orchestration: orchestration as never,
    policy,
    audit: audit ?? new IntegrationAuditService(join(root, 'audit.jsonl')),
    control,
    developerTools: () => tools,
    forward: async (instanceId, _principal, name, _args, context) => {
      // model asynchronous discovery followed by the real issuance authorization callback
      if (forwardProbe !== undefined && !forwardProbe(context)) return undefined;
      forwarded.push({ instanceId, name, leaseBound: context.controlLeaseKey !== undefined });
      return { content: [{ type: 'text', text: '{"ok":true}' }], structuredContent: { ok: true, remote: true } };
    }
  });
  return { root, gateway, control, policy, maintenance, queued: () => queued, forwarded, stackActions, scopes, actors, githubCalls };
}

describe('IntegrationGateway', () => {
  // read-only tool calls may finish existing turns but new tool mutations cannot enter a drain
  it('fences typed local and forwarded mutations without suppressing reads', async () => {
    const { root, gateway, maintenance, queued, forwarded } = await fixture(undefined, {}, [], undefined, {}, false, true);
    try {
      const drain = await maintenance!.beginDrain('fixture-controller');
      if (!drain.ok) throw new Error(drain.reason);
      const args = { agent_id: 'agent-1', prompt: 'Review', request_id: 'request-maintenance' };
      await expect(gateway.call(principal, 'queue_prompt', args)).resolves.toMatchObject({ structuredContent: { error: { code: 'maintenance_in_progress' } } });
      await expect(gateway.call(principal, 'queue_prompt', { ...args, instance_id: 'https://peer.example.com' })).resolves.toMatchObject({ structuredContent: { error: { code: 'maintenance_in_progress' } } });
      await expect(gateway.call(principal, 'list_instances', {})).resolves.toMatchObject({ structuredContent: { ok: true } });
      expect(queued()).toBe(0);
      expect(forwarded).toEqual([]);
      expect((await maintenance!.abortDrain(drain.epoch, 'fixture-controller')).ok).toBe(true);
      await expect(gateway.call(principal, 'queue_prompt', args)).resolves.toMatchObject({ structuredContent: { ok: true } });
      expect(queued()).toBe(1);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  // GitHub reads are the Conductor's alone, and only once the operator turns its cells on
  it('offers the GitHub reads only to a Conductor whose cells allow them, scoped to its Places', async () => {
    const github = ['get_github_overview', 'get_github_pull_request'];
    const conductor: IntegrationPrincipal = { authentication: 'conductor', subjectId: 'conductor-1', clientId: 'conductor', audience: principal.audience, places: () => true };
    const closed = await fixture();
    try {
      expect(closed.gateway.listTools(conductor).map(tool => tool.name).filter(name => github.includes(name))).toEqual([]);
      await expect(closed.gateway.call(conductor, 'get_github_overview', {})).resolves.toMatchObject({ structuredContent: { error: { code: 'tool_disabled' } } });
    } finally { await rm(closed.root, { recursive: true, force: true }); }
    const { root, gateway, githubCalls, scopes } = await fixture(undefined, { get_github_overview: { conductor: true }, get_github_pull_request: { conductor: true } });
    try {
      const listed = (who: IntegrationPrincipal) => gateway.listTools(who).map(tool => tool.name).filter(name => github.includes(name));
      // never to the operator's own integrations, whatever their scopes
      const oauth = { ...principal, scopes: [...principal.scopes!, 'github:read' as const] };
      expect(listed(oauth)).toEqual([]);
      await expect(gateway.call(oauth, 'get_github_overview', {})).resolves.toMatchObject({ structuredContent: { error: { code: 'tool_disabled' } } });

      const reader = conductor;
      expect(gateway.listTools(reader).filter(tool => github.includes(tool.name)).map(tool => [tool.name, tool.annotations.readOnlyHint])).toEqual([['get_github_overview', true], ['get_github_pull_request', true]]);
      await expect(gateway.call(reader, 'get_github_overview', { lists: ['reviews'], waiting_only: true, limit: 5, refresh: 'cached' })).resolves.toMatchObject({ structuredContent: { ok: true } });
      await expect(gateway.call(reader, 'get_github_pull_request', { repository: 'octo/repo', number: 7, sections: ['discussion'], threads: 'all', include_outdated: true, max_body_chars: 300, max_entries: 4, max_thread_comments: 2, cursor: 'abc', refresh: 'now' })).resolves.toMatchObject({ structuredContent: { ok: true } });
      expect(githubCalls).toEqual([
        ['overview', { lists: ['reviews'], waitingOnly: true, limit: 5, refresh: 'cached' }],
        ['pull', { repository: 'octo/repo', number: 7, sections: ['discussion'], threads: 'all', includeOutdated: true, maxBodyChars: 300, maxEntries: 4, maxThreadComments: 2, cursor: 'abc', refresh: 'now' }]
      ]);
      // each ran through the Conductor's Places
      expect(scopes).toHaveLength(2);
      // a malformed repository or an unknown refresh never reaches GitHub
      for (const bad of [{ repository: 'octo', number: 1 }, { repository: 'octo/repo', number: 0 }, { repository: 'octo/repo', number: 1, refresh: 'always' }, { repository: 'octo/repo', number: 1, max_body_chars: 9_000 }]) {
        await expect(gateway.call(reader, 'get_github_pull_request', bad)).resolves.toMatchObject({ structuredContent: { error: { code: 'invalid_request' } } });
      }
      expect(githubCalls).toHaveLength(2);
      await expect(gateway.call(reader, 'get_github_overview', { instance_id: 'https://peer.example.com' })).resolves.toMatchObject({ structuredContent: { error: { code: 'instance_unavailable' } } });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  // an ordinary Agent is decided by its column and its switch, acts as itself on its own Place, and is never forwarded
  it('serves an Agent the tools its cells allow while Agents are switched on, without a Davo lease, and never forwards its calls', async () => {
    const agent: IntegrationPrincipal = { authentication: 'agent', subjectId: 'agent-1', clientId: 'agent', audience: principal.audience, places: worktree => worktree.id === 'fern' };
    const cells: McpToolCells = { list_worktrees: { chatgpt: true }, get_stack_status: { agents: true }, run_stack_action: { agents: true } };
    const off = await fixture(undefined, cells);
    try {
      expect(off.gateway.listTools(agent)).toEqual([]);
      await expect(off.gateway.call(agent, 'run_stack_action', { worktree_id: 'fern', action: 'restart', request_id: 'request-agent-0' })).resolves.toMatchObject({ structuredContent: { error: { code: 'tool_disabled' } } });
      expect(off.stackActions).toEqual([]);
    } finally { await rm(off.root, { recursive: true, force: true }); }
    const { root, gateway, control, stackActions, actors, forwarded } = await fixture(undefined, cells, [], undefined, {}, true);
    try {
      // nothing it lists reaches another instance
      expect(gateway.listTools(agent).map(tool => [tool.name, tool.annotations.openWorldHint])).toEqual([['get_stack_status', false], ['run_stack_action', true]]);
      expect(gateway.listTools({ ...principal, scopes: ['status:read'] }).find(tool => tool.name === 'get_stack_status')?.annotations.openWorldHint).toBe(true);
      control.stopVoice('browser-session', 'voice-session-123456789');
      await expect(gateway.call(agent, 'run_stack_action', { worktree_id: 'fern', action: 'restart', request_id: 'request-agent-1' })).resolves.toMatchObject({ structuredContent: { ok: true } });
      expect(stackActions).toEqual([{ worktreeId: 'fern', action: 'restart' }]);
      // it acts through operations held to its Places, as itself rather than as a Conductor
      expect(actors).toEqual([[undefined, 'agent-1']]);
      // a tool its column leaves off, and one it never has, are refused like any hidden tool
      await expect(gateway.call(agent, 'get_worktree_status', { worktree_id: 'fern' })).resolves.toMatchObject({ structuredContent: { error: { code: 'tool_disabled' } } });
      await expect(gateway.call(agent, 'list_worktrees', {})).resolves.toMatchObject({ structuredContent: { error: { code: 'tool_disabled' } } });
      await expect(gateway.call(agent, 'get_stack_status', { worktree_id: 'fern', instance_id: 'https://peer.example.com' })).resolves.toMatchObject({ structuredContent: { error: { code: 'instance_unavailable' } } });
      expect(forwarded).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  // the cell decides whether the Conductor presses buttons at all, runBy which shell buttons
  it('lets the Conductor run a shell button that names it and read its result', async () => {
    const conductor: IntegrationPrincipal = { authentication: 'conductor', subjectId: 'conductor-1', clientId: 'conductor', audience: principal.audience, places: () => true };
    const catalog = new ConfiguredButtonCatalog({ buttons: { ...structuredClone(defaultButtons), pullRequest: [], leftNav: [{ text: 'Pull latest', color: 'green', style: 'outline', action: { shellCommand: 'git pull', runBy: ['conductor'] } }] }, projects: [] });
    const pull = catalog.value.application.leftNav[0]!;
    const operation = { id: 'operation-12345678', state: 'complete', exitCode: 0 };
    const call = async (cells: McpToolCells) => {
      const tools = createWorkspaceTools({ now: Date.now, resolvePlace: async () => ({ id: 'place-a', projectId: 'project-a', label: 'Place', home: '/place' }), owner: () => ({ namespace: 'conductor', principalOwnerKey: 'conductor-1' }), buttonCatalog: catalog, tools: cells, buttons: { startOwned: async () => operation, statusOwned: async () => operation } } as unknown as WorkspaceToolsDependencies);
      const { root, gateway } = await fixture(undefined, cells, tools);
      try {
        const listed = await gateway.call(conductor, 'list_configured_actions', { place_id: 'place-a' });
        const resolved = await gateway.call(conductor, 'resolve_configured_action', { action_id: pull.id, revision: catalog.value.revision, place_id: 'place-a' });
        const invocation = (resolved.structuredContent as { data?: { invocation_id?: string } }).data?.invocation_id ?? 'invocation-unavailable';
        const invoked = await gateway.call(conductor, 'invoke_configured_action', { request_id: 'request-pull-latest', invocation_id: invocation });
        const status = await gateway.call(conductor, 'get_configured_action_status', { operation_id: operation.id });
        return { listed: listed.structuredContent, resolved: resolved.structuredContent, invoked: invoked.structuredContent, status: status.structuredContent };
      } finally { await rm(root, { recursive: true, force: true }); }
    };
    expect(await call({})).toMatchObject({ listed: { ok: true, data: { items: [{ label: 'Pull latest', kind: 'shell' }] } }, invoked: { ok: true, data: { state: 'complete', exit_code: 0 } }, status: { ok: true, data: { operation_id: operation.id, exit_code: 0 } } });
    expect(await call({ invoke_configured_action: { conductor: false } })).toMatchObject({ listed: { ok: true, data: { items: [] } }, resolved: { ok: false, error: { code: 'not_found' } } });
  });

  // an Agent presses only shell buttons that name Agents, never a prompt, and only at its own Place
  it('lets an Agent run only the shell buttons that name Agents, at its own Place', async () => {
    const agent: IntegrationPrincipal = { authentication: 'agent', subjectId: 'agent-1', clientId: 'agent', audience: principal.audience, places: place => place.id === 'fern' };
    const shell = (text: string, runBy: ('davo' | 'conductor' | 'agents')[]) => ({ text, color: 'green' as const, style: 'outline' as const, action: { shellCommand: `echo ${text}`, runBy } });
    const catalog = new ConfiguredButtonCatalog({ buttons: { ...structuredClone(defaultButtons), leftNav: [shell('Pull latest', ['agents']), shell('Deploy', ['conductor'])] }, projects: [] });
    const id = (text: string) => [...catalog.value.application.leftNav, ...catalog.value.application.pullRequest].find(action => action.text === text)!.id;
    const started: string[] = [];
    const operation = { id: 'operation-12345678', state: 'complete', exitCode: 0 };
    const places = { fern: { id: 'fern', projectId: 'project-a', label: 'Fern', home: '/fern' }, oak: { id: 'oak', projectId: 'project-a', label: 'Oak', home: '/oak' } } as Record<string, { id: string; projectId: string; label: string; home: string }>;
    const tools = createWorkspaceTools({ now: Date.now, resolvePlace: async (placeId: string, who: IntegrationPrincipal) => places[placeId] === undefined || who.places?.(places[placeId]!) === false ? undefined : places[placeId], resolveAgent: async (agentId: string) => ({ agentId, worktreeId: 'fern', projectId: 'project-a' }), canInvokeActionTarget: async () => true, owner: () => undefined, buttonCatalog: catalog, tools: { invoke_configured_action: { agents: true }, list_configured_actions: { agents: true }, resolve_configured_action: { agents: true }, get_configured_action_status: { agents: true } }, buttons: { startOwned: async (_owner: unknown, input: { actionId: string }) => { started.push(input.actionId); return operation; }, statusOwned: async () => operation } } as unknown as WorkspaceToolsDependencies);
    const cells: McpToolCells = { invoke_configured_action: { agents: true }, list_configured_actions: { agents: true }, resolve_configured_action: { agents: true }, get_configured_action_status: { agents: true } };
    const { root, gateway } = await fixture(undefined, cells, tools, undefined, {}, true);
    try {
      expect(gateway.listTools(agent).map(tool => tool.name).sort()).toEqual(['get_configured_action_status', 'invoke_configured_action', 'list_configured_actions', 'resolve_configured_action']);
      await expect(gateway.call(agent, 'list_configured_actions', { place_id: 'fern' })).resolves.toMatchObject({ structuredContent: { ok: true, data: { items: [{ label: 'Pull latest', kind: 'shell' }] } } });
      const resolve = async (text: string, place = 'fern') => (await gateway.call(agent, 'resolve_configured_action', { action_id: id(text), revision: catalog.value.revision, place_id: place, ...(text === 'Commit/Push' ? { target_agent_id: 'agent-1' } : {}) })).structuredContent as { ok: boolean; data?: { invocation_id: string }; error?: { code: string } };
      const pull = await resolve('Pull latest');
      await expect(gateway.call(agent, 'invoke_configured_action', { request_id: 'request-agent-pull', invocation_id: pull.data!.invocation_id })).resolves.toMatchObject({ structuredContent: { ok: true, data: { state: 'complete', exit_code: 0 } } });
      // a shell button that does not name Agents, a prompt, and another Place are all refused
      expect(await resolve('Deploy')).toMatchObject({ ok: false, error: { code: 'not_found' } });
      expect(await resolve('Commit/Push')).toMatchObject({ ok: false, error: { code: 'not_found' } });
      expect(await resolve('Pull latest', 'oak')).toMatchObject({ ok: false, error: { code: 'not_found' } });
      expect(started).toEqual([id('Pull latest')]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  // `process` narrows the action to one Stack process; without it the call is as it always was
  it('passes an optional Stack process name through to a stack action', async () => {
    const { root, gateway, stackActions } = await fixture();
    try {
      const operator = { ...principal, scopes: [...principal.scopes!, 'stack:operate' as const] };
      await expect(gateway.call(operator, 'run_stack_action', { worktree_id: 'fern', action: 'restart', process: 'api', request_id: 'request-stack-1' })).resolves.toMatchObject({ structuredContent: { ok: true } });
      await expect(gateway.call(operator, 'run_stack_action', { worktree_id: 'fern', action: 'start', request_id: 'request-stack-2' })).resolves.toMatchObject({ structuredContent: { ok: true } });
      await expect(gateway.call(operator, 'run_stack_action', { worktree_id: 'fern', action: 'start', process: '', request_id: 'request-stack-3' })).resolves.toMatchObject({ structuredContent: { ok: false } });
      expect(stackActions).toEqual([{ worktreeId: 'fern', action: 'restart', process: 'api' }, { worktreeId: 'fern', action: 'start' }]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('runs mutations only during voice mode and replays idempotent results', async () => {
    const { root, gateway, control, queued } = await fixture();
    try {
      const args = { agent_id: 'agent-1', prompt: 'Review the branch', request_id: 'request-123' };
      const completed = await gateway.call(principal, 'queue_prompt', args);
      expect(completed.structuredContent).toMatchObject({ ok: true, data: { accepted: true } });
      const replayed = await gateway.call(principal, 'queue_prompt', args);
      expect(replayed.structuredContent).toMatchObject({ ok: true, replayed: true });
      expect(queued()).toBe(1);
      control.stopVoice('browser-session', 'voice-session-123456789');
      await expect(gateway.call(principal, 'queue_prompt', { ...args, request_id: 'request-voice-off' })).resolves.toMatchObject({ structuredContent: { error: { code: 'voice_mode_required' } } });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('forwards an explicitly selected configured instance', async () => {
    const { root, gateway, forwarded } = await fixture();
    try {
      const result = await gateway.call(principal, 'list_instances', { instance_id: 'https://peer.example.com' });
      expect(result.structuredContent).toEqual({ ok: true, remote: true });
      const mutation = await gateway.call(principal, 'queue_prompt', { instance_id: 'https://peer.example.com', agent_id: 'agent-1', prompt: 'Review', request_id: 'request-remote' });
      expect(mutation.structuredContent).toEqual({ ok: true, remote: true });
      expect(forwarded).toEqual([{ instanceId: 'https://peer.example.com', name: 'list_instances', leaseBound: false }, { instanceId: 'https://peer.example.com', name: 'queue_prompt', leaseBound: true }]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('fails closed before mutations when audit intent cannot be stored', async () => {
    const { root, gateway, queued } = await fixture({ record: async event => {
      // fail only the pre-effect audit
      if (event.phase === 'intent') throw new Error('disk unavailable');
    } });
    try {
      const args = { agent_id: 'agent-1', prompt: 'Review the branch', request_id: 'request-456' };
      await expect(gateway.call(principal, 'queue_prompt', args)).resolves.toMatchObject({ structuredContent: { error: { code: 'audit_unavailable' } } });
      expect(queued()).toBe(0);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('keeps the Conductor on its own instance and its reads within its Places', async () => {
    const { root, gateway, forwarded, scopes } = await fixture();
    try {
      const places = () => true;
      const conductor: IntegrationPrincipal = { authentication: 'conductor', subjectId: 'conductor-1', clientId: 'conductor', audience: principal.audience, places };
      await expect(gateway.call(conductor, 'list_instances', { instance_id: 'https://peer.example.com' })).resolves.toMatchObject({ structuredContent: { error: { code: 'instance_unavailable' } } });
      expect(forwarded).toEqual([]);
      await expect(gateway.call(conductor, 'list_worktrees', {})).resolves.toMatchObject({ structuredContent: { ok: true } });
      expect(scopes).toEqual([places]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('closes every mutation to the Conductor that is not on its list, so a tool added later stays closed', async () => {
    const { root, gateway } = await fixture();
    try {
      const conductor: IntegrationPrincipal = { authentication: 'conductor', subjectId: 'conductor-1', clientId: 'conductor', audience: principal.audience, places: () => true };
      // a mutation the catalog has but the list does not name: neither listed nor callable
      const listed = gateway.listTools(conductor).map(tool => tool.name);
      expect(listed).toContain('queue_prompt');
      expect(listed).not.toContain('move_queued_prompt');
      await expect(gateway.call(conductor, 'move_queued_prompt', { agent_id: 'a', prompt_id: 'prompt-123456789', direction: 'earlier', request_id: 'request-move-1' })).resolves.toMatchObject({ structuredContent: { error: { code: 'tool_disabled' } } });
      expect(mcpCallerDefault('some_future_tool', 'conductor')).toBe('never');
      // the dangerous ones it may call are off by default
      expect(mcpCallerDefault('deactivate_agent', 'conductor')).toBe('off');
      for (const never of ['answer_agent_question', 'launch_worktree_agent', 'launch_scratch_agent']) expect(mcpCallerDefault(never, 'conductor')).toBe('never');
      // the Conductor's own tools are never offered to the operator's integrations
      const oauth: IntegrationPrincipal = { ...principal, scopes: ['status:read', 'logs:read', 'stack:operate', 'agents:control'] };
      expect(gateway.listTools(oauth).map(tool => tool.name)).toEqual(expect.not.arrayContaining(['list_notes', 'get_process_log', 'spawn_agent', 'close_agent', 'create_worktree']));
      expect(gateway.listTools(conductor).map(tool => tool.name)).toEqual(expect.arrayContaining(['list_notes', 'get_process_log', 'create_worktree']));
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  // one rule for every caller: its switch, then its own cell; a Conductor holds no scopes
  it('decides each caller by its switch and its own cell of the caller matrix', async () => {
    const conductor: IntegrationPrincipal = { authentication: 'conductor', subjectId: 'conductor-1', clientId: 'conductor', audience: principal.audience, places: () => true };
    const realtime: IntegrationPrincipal = { authentication: 'realtime', subjectId: 'voice-1', audience: principal.audience, leaseKey: 'voice-lease' };
    const { root, gateway, queued } = await fixture(undefined, { deactivate_agent: { conductor: true }, queue_prompt: { chatgpt: false }, list_worktrees: { davo: false } });
    try {
      expect(gateway.listTools(conductor).map(tool => tool.name)).toEqual(expect.arrayContaining(['queue_prompt', 'deactivate_agent', 'list_worktrees']));
      await expect(gateway.call(conductor, 'queue_prompt', { agent_id: 'a', prompt: 'Lint', request_id: 'request-gate-1' })).resolves.toMatchObject({ structuredContent: { ok: true } });
      await expect(gateway.call(conductor, 'deactivate_agent', { agent_id: 'a', request_id: 'request-gate-2' })).resolves.toMatchObject({ structuredContent: { ok: true } });
      // a cell turned off holds only its own caller, in listings and direct calls alike
      expect(gateway.listTools(principal).map(tool => tool.name)).not.toContain('queue_prompt');
      await expect(gateway.call(principal, 'queue_prompt', { agent_id: 'a', prompt: 'Lint', request_id: 'request-gate-3' })).resolves.toMatchObject({ structuredContent: { error: { code: 'tool_disabled' } } });
      expect(gateway.listTools(realtime).map(tool => tool.name)).not.toContain('list_worktrees');
      await expect(gateway.call(realtime, 'list_worktrees', {})).resolves.toMatchObject({ structuredContent: { error: { code: 'tool_disabled' } } });
      expect(gateway.listTools(principal).map(tool => tool.name)).toContain('list_worktrees');
      expect(queued()).toBe(1);
      // ChatGPT is still held to its token's scopes
      const narrow = { ...principal, scopes: ['logs:read' as const] };
      expect(gateway.listTools(narrow).map(tool => tool.name)).not.toContain('list_worktrees');
      await expect(gateway.call(narrow, 'list_worktrees', {})).resolves.toMatchObject({ structuredContent: { error: { code: 'insufficient_scope' } } });
    } finally { await rm(root, { recursive: true, force: true }); }
    // the integrations' switch closes ChatGPT and Davo, never the Conductor; Davo's own switch closes only Davo
    const off = await fixture(undefined, {}, [], undefined, { enabled: false });
    const voiceOff = await fixture(undefined, {}, [], undefined, { realtime: { ...config.realtime, enabled: false } });
    try {
      expect(off.gateway.listTools(principal)).toEqual([]);
      expect(off.gateway.listTools(realtime)).toEqual([]);
      expect(off.gateway.listTools(conductor).map(tool => tool.name)).toContain('queue_prompt');
      expect(voiceOff.gateway.listTools(realtime)).toEqual([]);
      expect(voiceOff.gateway.listTools(principal).map(tool => tool.name)).toContain('list_worktrees');
    } finally {
      await rm(off.root, { recursive: true, force: true });
      await rm(voiceOff.root, { recursive: true, force: true });
    }
  });

  // require explicit opt-in for branch-new davo capabilities
  it('keeps branch-new Davo tools off until explicitly permitted without widening their audience', async () => {
    const tool = internalTool('delegate_request', 'write');
    const davo: IntegrationPrincipal = { authentication: 'realtime', subjectId: 'voice-1', audience: principal.audience, leaseKey: 'voice-lease' };
    const inherited = await fixture(undefined, {}, [tool]);
    try {
      expect(inherited.gateway.listTools(davo).map(item => item.name)).not.toContain('delegate_request');
      await expect(inherited.gateway.call(davo, 'delegate_request', { request_id: 'request-davo-off' })).resolves.toMatchObject({ structuredContent: { error: { code: 'tool_disabled' } } });
    } finally { await rm(inherited.root, { recursive: true, force: true }); }
    const optedIn = await fixture(undefined, { delegate_request: { davo: true } }, [tool]);
    try {
      expect(optedIn.gateway.listTools(davo).map(item => item.name)).toContain('delegate_request');
      expect(optedIn.gateway.listTools(principal).map(item => item.name)).not.toContain('delegate_request');
    } finally { await rm(optedIn.root, { recursive: true, force: true }); }
  });

  // require future developer tools to join the reviewed manifest before any principal sees them
  it('fails closed for an unrecognized future capability in listings and direct calls', async () => {
    const tool = internalTool('future_tool', 'read');
    const { root, gateway } = await fixture(undefined, {}, [tool]);
    try {
      const conductor: IntegrationPrincipal = { authentication: 'conductor', subjectId: 'conductor-1', audience: principal.audience, places: () => true };
      expect(gateway.listTools(conductor).map(item => item.name)).not.toContain(tool.name);
      await expect(gateway.call(conductor, tool.name, {})).resolves.toMatchObject({ structuredContent: { error: { code: 'tool_disabled' } } });
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

// build one strict internal fixture without adding it to the public catalog
function internalTool(name: string, risk: 'read' | 'write' | 'dangerous', execute = async () => developerSuccess({ accepted: true }), domainCursor = false): DeveloperTool {
  const mutation = risk !== 'read' && !domainCursor;
  return developerTool({ name, title: name, description: name, risk, audiences: ['conductor', 'realtime'], requiredScopes: risk === 'read' ? ['files:read'] : risk === 'write' ? ['files:write'] : ['agents:control', 'admin:dangerous'], schema: mutation ? z.object({ request_id: z.string().min(8) }).strict() : z.object({}).strict(), inputSchema: { type: 'object', properties: mutation ? { request_id: { type: 'string', minLength: 8 } } : {}, required: mutation ? ['request_id'] : [], additionalProperties: false }, output: z.object({ accepted: z.literal(true) }).strict(), dataSchema: { type: 'object', properties: { accepted: { const: true } }, required: ['accepted'], additionalProperties: false }, ...(domainCursor ? { idempotency: 'domain_cursor' } : {}), execute });
}

describe('gateway authority, uncertainty and audience regression guards', () => {
  // a failed claim is a correlated tool refusal rather than a route-level internal error
  it.each(['before', 'published', 'unknown'] as const)('preserves RPC identity when claim persistence fails %s publication', async failure => {
    const events: AuditEvent[] = [];
    const instance = await fixture({ record: async event => { events.push(event); } });
    const app = Fastify();
    const claim = instance.policy.claim.bind(instance.policy);
    let first = true;
    instance.policy.claim = async (...args) => {
      // inject one private storage failure at the replay-protection boundary
      if (first) {
        first = false;
        // post-publication failures leave an actual durable claim for later retries
        if (failure !== 'before') await claim(...args);
        throw failure === 'before' ? new Error('/private/policy: unavailable') : new IntegrationPolicyWriteError(failure);
      }
      return await claim(...args);
    };
    registerMcpServer({ app, publicOrigin: 'https://agents.example.com', gateway: instance.gateway, realtimeScopes: [], auth: { authenticateAccessToken: async () => ({ ok: true, value: principal }) } as never });
    const request = { jsonrpc: '2.0', id: `claim-${failure}`, method: 'tools/call', params: { name: 'queue_prompt', arguments: { agent_id: 'agent', prompt: 'hello', request_id: `request-claim-${failure}` } } };
    // exercise the actual HTTP transport with the policy-backed gateway
    const call = async () => await app.inject({ method: 'POST', url: '/mcp', headers: { host: 'agents.example.com', authorization: 'Bearer fixture', 'mcp-protocol-version': '2025-06-18' }, payload: request });
    try {
      const denied = await call();
      expect(denied.statusCode).toBe(200);
      expect(denied.json()).toMatchObject({ id: request.id, result: { isError: true, structuredContent: { ok: false, error: { code: failure === 'before' ? 'audit_unavailable' : 'unknown_outcome' } } } });
      expect(denied.body).not.toContain('/private/policy');
      expect(instance.queued()).toBe(0);
      expect(events.some(event => event.phase === 'intent')).toBe(false);
      const retry = await call();
      // only a definitely unpersisted first claim can acquire a new dispatch on retry
      if (failure === 'before') {
        expect(retry.json().result.structuredContent.ok).toBe(true);
        expect(instance.queued()).toBe(1);
      } else {
        expect(retry.json().result.structuredContent.error.code).toBe('in_progress');
        await instance.policy.recoverUnknownOutcomes();
        const recovered = await call();
        expect(recovered.json().result.structuredContent).toMatchObject({ replayed: true, error: { code: 'unknown_outcome' } });
        expect(instance.queued()).toBe(0);
      }
    } finally { await app.close(); await rm(instance.root, { recursive: true, force: true }); }
  });
  // Realtime reads need the same exact origin lease recheck after metadata discovery
  it('does not forward a Davo read after lease replacement while preserving OAuth reads', async () => {
    let instance: Awaited<ReturnType<typeof fixture>>;
    instance = await fixture(undefined, {}, [], context => {
      instance.control.startVoice('browser-session', 'replacement-session-1234');
      return context.authorize?.() === true;
    });
    try {
      const credential = instance.control.startVoiceLease('browser-session', 'remote-read-session-1234', ['status:read'])!;
      const davo = instance.control.authenticateRealtimeBearer(credential.bearer)!;
      expect((await instance.gateway.call(davo, 'list_instances', { instance_id: 'https://peer.example.com' })).structuredContent).toMatchObject({ error: { code: 'instance_unavailable' } });
      expect(instance.forwarded).toEqual([]);
      expect((await instance.gateway.call(principal, 'list_instances', { instance_id: 'https://peer.example.com' })).structuredContent).toMatchObject({ ok: true });
      expect(instance.forwarded).toHaveLength(1);
    } finally { await rm(instance.root, { recursive: true, force: true }); }
  });
  // paged comparison reads must project into the advertised files/options keys, not the shared page's items
  it('publishes comparison files and merge-base options through the strict output contract', async () => {
    const agent = { id: 'agent-1', transport: 'structured', home: '/repo', title: '', kind: 'codex', attention: 'finished', worktreeId: 'worktree-1' };
    const worktree = { id: 'worktree-1', identity: '/repo', path: '/repo' };
    const sha = 'a'.repeat(40);
    const operations = createAgentOperations({
      structuredAgents: {} as never,
      comparison: {
        patch: async () => ({ ok: true, kind: 'working', patch: { base: 'HEAD', gitBase: sha, fingerprint: 'f'.repeat(16), truncated: false, files: [{ change: { code: ' M', path: 'src/a.ts', additions: 2, deletions: 1 }, kind: 'text' }] } }),
        mergeBases: async () => ({ current: { ref: 'main', sha }, options: [{ ref: 'origin/main', label: 'origin/main', sha }] })
      } as never,
      resolveAgent: async () => ({ agent, worktree }) as never,
      processGeneration: async () => 1,
      capabilities: () => ({ attachments: false, steer: false, compact: false, resume: false, restart: false }),
      createdAt: () => undefined
    });
    const instance = await fixture(undefined, {}, createAgentTools(operations));
    try {
      const conductor: IntegrationPrincipal = { authentication: 'conductor', subjectId: 'agent-1', clientId: 'conductor', audience: principal.audience, places: () => true };
      const comparison = await instance.gateway.call(conductor, 'get_comparison', { agent_id: 'agent-1', mode: 'working' });
      expect(comparison.structuredContent).toMatchObject({ ok: true, data: { mode: 'working', base: 'HEAD', files: [{ path: 'src/a.ts', status: 'modified', additions: 2, deletions: 1 }], truncated: false } });
      const bases = await instance.gateway.call(conductor, 'list_merge_bases', { agent_id: 'agent-1' });
      expect(bases.structuredContent).toMatchObject({ ok: true, data: { current: { ref: 'main', sha }, options: [{ ref: 'origin/main', sha }], truncated: false } });
    } finally { await rm(instance.root, { recursive: true, force: true }); }
  });
  // real review-draft projection must preserve ambiguous GitHub effects through durable replay
  it.each(['draft', 'body', 'thread', 'missing-id'])('never reposts an uncertain review %s effect', async stage => {
    let posts = 0;
    const fingerprint = 'fingerprint-1234567890';
    const port = createReviewDraftPort({ worktrees: () => [{ id: 'worktree', path: '/repo', available: true }], repositoryAt: async () => ({ owner: 'acme', name: 'repo' }), current: async () => ({ worktreeId: 'worktree', workspace: '/repo', branch: 'feature', scope: 'pr', base: 'main', includeTests: true, includeDocs: true, fingerprint, changes: [] }), post: async () => {
      posts += 1;
      // missing identifiers and post-write provider failures are equally uncertain
      if (stage === 'missing-id') return { status: 'ok', sections: [], comments: [], review: { url: 'https://github.com/acme/repo/pull/7/files', pullRequest: { number: 7, url: 'https://github.com/acme/repo/pull/7' } } };
      throw new PullRequestReviewError('github_failed', true, `/private/${stage}: provider detail`);
    } });
    // exercise replay through a synthetic admitted-tool alias without exposing raw review mutation
    const tools = createAgentTools({ create_pull_request_review_draft: port }).map(tool => tool.name === 'create_pull_request_review_draft' ? { ...tool, name: 'delegate_request' } : tool);
    const instance = await fixture(undefined, { delegate_request: { davo: true } }, tools);
    try {
      const credential = instance.control.startVoiceLease('browser-session', 'draft-session-123456789', ['github:write'])!;
      const davo = instance.control.authenticateRealtimeBearer(credential.bearer)!;
      const args = { repository: 'acme/repo', number: 7, fingerprint, body: 'review', request_id: `request-review-${stage}` };
      const result = await instance.gateway.call(davo, 'delegate_request', args);
      expect(result.structuredContent).toMatchObject({ contract_version: 'v2', error: { code: 'unknown_outcome' } });
      expect(JSON.stringify(result)).not.toContain('/private/');
      const replay = await instance.gateway.call(davo, 'delegate_request', args);
      expect(replay.structuredContent).toMatchObject({ replayed: true, error: { code: 'unknown_outcome' } });
      expect(posts).toBe(1);
      const stored = JSON.parse(await readFile(join(instance.root, 'policy.json'), 'utf8'));
      expect(stored.idempotency[0].state).toBe('unknown_outcome');
    } finally { await rm(instance.root, { recursive: true, force: true }); }
  });
  // a lease change during the durable intent cannot borrow the replacement lease
  it('rechecks the exact captured OAuth lease after intent and before dispatch', async () => {
    let instance: Awaited<ReturnType<typeof fixture>>;
    instance = await fixture({ record: async event => {
      // simulate a controller replacing voice while audit persistence is awaiting
      if (event.phase === 'intent') { instance.control.stopVoice('browser-session', 'voice-session-123456789'); instance.control.startVoice('browser-session', 'replacement-session-1234'); }
    } });
    try {
      const response = await instance.gateway.call(principal, 'queue_prompt', { agent_id: 'agent', prompt: 'hello', request_id: 'request-lease-race' });
      expect(response.structuredContent).toMatchObject({ ok: false, error: { code: 'voice_lease_changed' } });
      expect(instance.queued()).toBe(0);
    } finally { await rm(instance.root, { recursive: true, force: true }); }
  });
  // failure after dispatch is never described as an operation that did not run
  it('retains an unresolved claim and reports unknown_outcome after completion-write failure', async () => {
    const instance = await fixture();
    instance.policy.finish = async () => { throw new Error('disk full'); };
    try {
      const args = { agent_id: 'agent', prompt: 'hello', request_id: 'request-outcome-failure' };
      expect((await instance.gateway.call(principal, 'queue_prompt', args)).structuredContent).toMatchObject({ ok: false, error: { code: 'unknown_outcome' } });
      expect((await instance.gateway.call(principal, 'queue_prompt', args)).structuredContent).toMatchObject({ ok: false, error: { code: 'in_progress' } });
      expect(instance.queued()).toBe(1);
    } finally { await rm(instance.root, { recursive: true, force: true }); }
  });
  // internal scopes never add new OAuth names or replace its existing schemas
  it('keeps developer extensions hidden from OAuth and validates actual internal output', async () => {
    const tool = internalTool('get_agent_runtime', 'read', async () => developerSuccess({ unexpected: 'secret' }));
    const instance = await fixture(undefined, {}, [tool]);
    try {
      const oauth = { ...principal, scopes: ['files:read' as const, 'files:write' as const] };
      expect(instance.gateway.listTools(oauth).map(item => item.name)).not.toContain(tool.name);
      expect((await instance.gateway.call(oauth, tool.name, {})).structuredContent.ok).toBe(false);
      const credential = instance.control.startVoiceLease('browser-session', 'internal-session-123456789', ['files:read'])!;
      const davo = instance.control.authenticateRealtimeBearer(credential.bearer)!;
      expect((await instance.gateway.call(davo, tool.name, {})).structuredContent).toMatchObject({ ok: false, contract_version: 'v2', error: { code: 'invalid_output' } });
    } finally { await rm(instance.root, { recursive: true, force: true }); }
  });
  // a contract served to Davo is still refused where the manifest locks Davo out, and never reaches OAuth
  it('blocks re-audienced raw mutations for Davo without changing OAuth isolation', async () => {
    const tool = { ...internalTool('spawn_agent', 'write'), contractVersion: 'v1' as const };
    const instance = await fixture(undefined, {}, [tool]);
    try {
      const credential = instance.control.startVoiceLease('browser-session', 'worker-session-123456789', ['files:write'])!;
      const davo = instance.control.authenticateRealtimeBearer(credential.bearer)!;
      expect(instance.gateway.listTools(davo).map(item => item.name)).not.toContain('spawn_agent');
      expect((await instance.gateway.call(davo, 'spawn_agent', { request_id: 'request-worker-audience' })).structuredContent).toMatchObject({ ok: false, error: { code: 'tool_disabled' } });
      expect(instance.gateway.listTools({ ...principal, scopes: ['files:write'] }).map(item => item.name)).not.toContain('spawn_agent');
    } finally { await rm(instance.root, { recursive: true, force: true }); }
  });
  // unexpected domain failures cannot disclose implementation details or deny a possible effect
  it('sanitizes unexpected domain exceptions and preserves mutation uncertainty', async () => {
    let effects = 0;
    const write = internalTool('delegate_request', 'write', async () => { effects += 1; throw new Error('/sensitive/path secret'); });
    const read = internalTool('get_agent_runtime', 'read', async () => { throw new Error('/sensitive/path secret'); });
    const instance = await fixture(undefined, { delegate_request: { davo: true } }, [write, read]);
    try {
      const credential = instance.control.startVoiceLease('browser-session', 'error-session-123456789', ['files:write', 'files:read'])!;
      const davo = instance.control.authenticateRealtimeBearer(credential.bearer)!;
      const result = await instance.gateway.call(davo, write.name, { request_id: 'request-unknown-effect' });
      expect(result.structuredContent).toMatchObject({ error: { code: 'unknown_outcome' } });
      expect(JSON.stringify(result)).not.toContain('/sensitive/path');
      const failure = await instance.gateway.call(davo, read.name, {});
      expect(failure.structuredContent).toMatchObject({ error: { code: 'operation_failed' } });
      expect(JSON.stringify(failure)).not.toContain('/sensitive/path');
      const replay = await instance.gateway.call(davo, write.name, { request_id: 'request-unknown-effect' });
      expect(replay.structuredContent).toMatchObject({ ok: false, contract_version: 'v2', replayed: true, error: { code: 'unknown_outcome', message: expect.any(String), retryable: true } });
      expect(validateToolSchema(write.outputSchema!, replay.structuredContent)).toBe(true);
      expect(effects).toBe(1);
    } finally { await rm(instance.root, { recursive: true, force: true }); }
  });
  // invalid post-effect output must retain uncertainty and a valid replay envelope
  it('reports unknown_outcome for an invalid mutation result without repeating its effect', async () => {
    let effects = 0;
    const tool = internalTool('delegate_request', 'write', async () => { effects += 1; return developerSuccess({ private: 'invalid result' }); });
    const instance = await fixture(undefined, { delegate_request: { davo: true } }, [tool]);
    try {
      const credential = instance.control.startVoiceLease('browser-session', 'invalid-output-session-1234', ['files:write'])!;
      const davo = instance.control.authenticateRealtimeBearer(credential.bearer)!;
      const args = { request_id: 'request-invalid-output' };
      const first = await instance.gateway.call(davo, tool.name, args);
      expect(first.structuredContent).toMatchObject({ ok: false, error: { code: 'unknown_outcome' } });
      expect(JSON.stringify(first)).not.toContain('invalid result');
      const replay = await instance.gateway.call(davo, tool.name, args);
      expect(replay.structuredContent).toMatchObject({ ok: false, replayed: true, error: { code: 'unknown_outcome' } });
      expect(validateToolSchema(tool.outputSchema!, replay.structuredContent)).toBe(true);
      expect(effects).toBe(1);
    } finally { await rm(instance.root, { recursive: true, force: true }); }
  });
  // uncertain domain receipts must not ask the operator for tracking identifiers
  it('keeps omitted domain request ids internal after an uncertain outcome audit', async () => {
    const tool = internalTool('bind_davo_target', 'write', async () => developerSuccess({ accepted: true }), true);
    const instance = await fixture({ record: async event => {
      // fail only the post-effect audit receipt
      if (event.phase === 'outcome') throw new Error('audit unavailable');
    } }, { bind_davo_target: { davo: true } }, [tool]);
    try {
      const credential = instance.control.startVoiceLease('browser-session', 'internal-id-session-123456789', ['files:write'])!;
      const davo = instance.control.authenticateRealtimeBearer(credential.bearer)!;
      const result = await instance.gateway.call(davo, tool.name, {});
      expect(result.structuredContent).toMatchObject({ ok: false, error: { code: 'unknown_outcome' } });
      expect(JSON.stringify(result)).not.toContain('same request identifier');
      expect(JSON.stringify(result)).toContain('RAC handles internal tracking automatically');
    } finally {
      // remove only this isolated gateway fixture
      await rm(instance.root, { recursive: true, force: true });
    }
  });

  // offset and prefix retries must not fill the generic durable claim store
  it('dispatches domain cursors without generic idempotency records', async () => {
    let calls = 0;
    const tool = internalTool('bind_davo_target', 'write', async () => { calls += 1; return developerSuccess({ accepted: true }); }, true);
    const instance = await fixture(undefined, { bind_davo_target: { davo: true } }, [tool]);
    instance.policy.claim = async () => { throw new Error('generic claim must not run'); };
    try {
      const credential = instance.control.startVoiceLease('browser-session', 'domain-session-123456789', ['files:write'])!;
      const davo = instance.control.authenticateRealtimeBearer(credential.bearer)!;
      expect((await instance.gateway.call(davo, tool.name, {})).structuredContent).toMatchObject({ ok: true, contract_version: 'v2' });
      expect((await instance.gateway.call(davo, tool.name, {})).structuredContent.ok).toBe(true);
      expect(calls).toBe(2);
      instance.control.stopVoice('browser-session', 'domain-session-123456789');
      expect((await instance.gateway.call(davo, tool.name, {})).structuredContent.ok).toBe(false);
      expect(calls).toBe(2);
    } finally { await rm(instance.root, { recursive: true, force: true }); }
  });
});
