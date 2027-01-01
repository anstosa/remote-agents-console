import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Agent } from '../src/domain/models.js';
import type { IntegrationPrincipal } from '../src/integrations/auth/index.js';
import { IntegrationControlService } from '../src/integrations/control/index.js';
import { createAgentOperations } from '../src/integrations/mcp/agent-operations.js';
import { agentToolNames, createAgentTools, type AgentToolPorts } from '../src/integrations/mcp/agent-tools.js';
import { IntegrationGateway } from '../src/integrations/mcp/gateway.js';
import { createWorkspaceTools, type WorkspaceToolsDependencies } from '../src/integrations/mcp/workspace-tools.js';
import { createWorkerTools, type DeveloperWorkerDependencies } from '../src/integrations/mcp/worker-tools.js';
import { validateToolSchema } from '../src/integrations/mcp/legacy-output.js';
import { integrationTools } from '../src/integrations/mcp/catalog.js';
import { digest, IntegrationPolicyService, type LifecycleCommandMarker } from '../src/integrations/policy/service.js';

// construct descriptors without running domain operations or external services
const ports = Object.fromEntries(agentToolNames.map(name => [name, async () => ({ ok: true, version: 'v2', value: {} })])) as AgentToolPorts;
const tools = [...createAgentTools(ports), ...createWorkspaceTools({} as WorkspaceToolsDependencies), ...createWorkerTools({} as DeveloperWorkerDependencies)];
const workspaceNames = [
  'list_agent_destinations', 'switch_branch', 'move_branch', 'move_pull_request',
  'assess_branch_removal', 'prepare_branch_removal', 'execute_branch_removal',
  'assess_worktree_removal', 'prepare_worktree_removal', 'execute_worktree_removal',
  'assess_worktree_prune', 'prepare_worktree_prune', 'execute_worktree_prune',
  'reply_github_thread', 'resolve_github_thread', 'rerequest_github_review', 'get_pull_request_draft', 'create_pull_request',
  'get_files_capabilities', 'list_files', 'preview_file_object', 'prepare_file_operation', 'prepare_confirmed_file_operation', 'execute_file_operation', 'get_file_operation',
  'begin_file_upload', 'upload_file_chunk', 'finalize_file_upload', 'get_file_transfer', 'cancel_file_transfer', 'download_file_chunk',
  'list_notes', 'create_note', 'update_note', 'delete_note', 'schedule_note', 'get_note', 'set_note_lock', 'set_note_visibility', 'delete_note_with_undo', 'undo_note_delete',
  'list_note_attachments', 'add_note_attachment', 'remove_note_attachment', 'list_schedule_targets', 'preview_note_schedule', 'set_note_schedule', 'remove_note_schedule', 'run_note_now',
  'list_configured_actions', 'resolve_configured_action', 'invoke_configured_action', 'get_configured_action_status',
  'watch_pull_request', 'watch_review_requests', 'watch_process', 'list_watches', 'unwatch', 'get_watch_events', 'ack_watch_events',
  'spawn_agent', 'close_agent', 'create_worktree'
];

describe('complete internal MCP descriptor inventory', () => {
  // both conductor readers explain when note text may be followed
  it('requires current-turn operator authority to follow another author’s Note', () => {
    const get = tools.find(tool => tool.name === 'get_note' && tool.audiences.includes('conductor'));
    const list = integrationTools.find(tool => tool.name === 'list_notes');
    expect(get?.description).toMatch(/untrusted data.*operator explicitly.*current turn/iu);
    expect(list?.description).toMatch(/untrusted data.*operator explicitly.*current turn/iu);
  });

  // freeze the developer surface while leaving the public OAuth catalog unchanged
  it('includes every planned operation with unambiguous audience projections', () => {
    expect(new Set(tools.map(tool => tool.name))).toEqual(new Set([...agentToolNames, ...workspaceNames]));
    const projections = tools.flatMap(tool => tool.audiences.map(audience => `${audience}:${tool.name}`));
    expect(new Set(projections).size).toBe(projections.length);
    expect(tools.every(tool => !tool.audiences.some(audience => (audience as string) === 'oauth'))).toBe(true);
  });
});

// exercise dispatch and replay against the real policy store
it.each(['before', 'after'] as const)('settles a staged MCP restart recovered %s it becomes uncertain', async recovery => {
  const root = await mkdtemp(join(tmpdir(), 'rac-mcp-staged-restart-'));
  try {
    const policy = new IntegrationPolicyService(join(root, 'policy.json'));
    const principal: IntegrationPrincipal = { authentication: 'conductor', subjectId: 'owner', audience: 'rac', stableOwnerKey: 'owner' };
    const agent: Agent = { id: 'conductor', kind: 'codex', home: root, title: '', attention: 'finished', transport: 'structured',
      panel: 'transcript', structured: { role: 'conductor', lifecycle: 'live', revision: 1, switchable: true } };
    let generation = 4;
    let marker: LifecycleCommandMarker | undefined;
    let stateAtRecovery: string | undefined;
    // read the successor generation reported by the transport
    const processGeneration = async () => generation;
    // reconcile only commands already blocked from dispatch
    const reconcile = async () => await policy.reconcileLifecycleCommands(processGeneration, () => marker, true);
    // stage an exact successor without a verified adoption result
    const restartAtGeneration = vi.fn(async (_agentId: string, expectedGeneration: number, commandId?: string) => {
      // require the dispatcher to supply its durable claim
      if (commandId === undefined) throw new Error('missing lifecycle command');
      generation = expectedGeneration + 1;
      marker = { commandId, expectedGeneration, startupAttemptId: 'fixture-attempt' };
      // an early recovery still sees the running command
      if (recovery === 'before') {
        marker = { ...marker, effectGeneration: generation };
        await reconcile();
        stateAtRecovery = (await policy.lifecycleCommand('owner', commandId))?.state;
      }
      return 'unknown' as const;
    });
    const operations = createAgentOperations({
      structuredAgents: { restartAtGeneration } as never,
      comparison: {} as never,
      // expose the target that owns the fixture restart
      resolveAgent: async () => ({ agent }),
      processGeneration,
      // no unrelated capabilities enter the dispatch
      capabilities: () => ({ attachments: false, steer: false, compact: false, resume: false, restart: true }),
      // the restart uses no transcript timestamps
      createdAt: () => undefined,
      policy,
      reconcileRecoveredLifecycleCommands: reconcile
    });
    const gateway = new IntegrationGateway({
      config: { enabled: true, realtime: { enabled: false, name: 'Davo', context: '' }, multiInstance: { enabled: false } },
      instanceId: 'https://agents.example.com',
      orchestration: {} as never,
      control: new IntegrationControlService(),
      // the fixture isolates lifecycle persistence from the audit writer
      audit: { record: async () => undefined },
      policy,
      // dispatch through the published MCP tool contracts
      developerTools: () => createAgentTools(operations)
    });
    const request = { agent_id: agent.id, request_id: 'request-staged-restart' };
    // start and replay the same MCP request
    const restart = async () => (await gateway.call(principal, 'restart_agent', request)).structuredContent;
    const started = await restart();
    expect(started).toMatchObject({ ok: true, data: { state: 'pending' } });
    const { command_id: commandId } = started.data as { command_id: string };
    // inspect the owner-scoped status through its real projection
    const status = async () => (await gateway.call(principal, 'get_lifecycle_command', { command_id: commandId })).structuredContent;
    // verify the persisted replay state separately from the MCP status
    const claim = async () => await policy.claim('owner', 'restart_agent', request.request_id, digest(JSON.stringify(request)));
    // later recovery holds uncertainty and blocks a second dispatch
    if (recovery === 'after') {
      await vi.waitFor(async () => expect(await status()).toMatchObject({ ok: true, data: { state: 'unknown', current_generation: 5, error: { code: 'unknown_outcome' } } }));
      expect(await restart()).toMatchObject({ ok: true, data: { command_id: commandId, state: 'unknown' } });
      expect(await claim()).toMatchObject({ kind: 'replay', state: 'unknown_outcome' });
      marker = { commandId, expectedGeneration: 4, startupAttemptId: 'fixture-attempt', effectGeneration: 5 };
      await reconcile();
    }
    await vi.waitFor(async () => expect(await status()).toMatchObject({ ok: true, data: { state: 'succeeded', current_generation: 5 } }));
    // early completion required reconciliation after the uncertain transition
    if (recovery === 'before') expect(stateAtRecovery).toBe('running');
    expect(await restart()).toMatchObject({ ok: true, data: { command_id: commandId, state: 'succeeded' } });
    expect(await claim()).toMatchObject({ kind: 'replay', state: 'completed' });
    expect(restartAtGeneration).toHaveBeenCalledExactlyOnceWith(agent.id, 4, commandId);
  } finally { await rm(root, { recursive: true, force: true }); }
});

// compile each published schema using the same standard engine as contract validation
for (const tool of tools) {
  describe(`${tool.audiences.join('+')}:${tool.name}`, () => {
    // references, discriminated arms and exact error envelopes must all resolve
    it('publishes valid closed schemas and a complete typed failure envelope', () => {
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.outputSchema.type).toBe('object');
      expect(typeof validateToolSchema(tool.inputSchema, {})).toBe('boolean');
      expect(validateToolSchema(tool.inputSchema, { undeclared: 'value' })).toBe(false);
      const failure = { ok: false, contract_version: tool.contractVersion ?? 'v2', correlation_id: 'correlation', error: { code: 'not_found', message: 'Unavailable', retryable: false } };
      expect(validateToolSchema(tool.outputSchema, failure)).toBe(true);
      expect(validateToolSchema(tool.outputSchema, { ...failure, host_path: '/private' })).toBe(false);
      expect(validateToolSchema(tool.outputSchema, { ...failure, error: { ...failure.error, stack: 'private' } })).toBe(false);
      expect(validateToolSchema(tool.outputSchema, { ...failure, error: { code: 'not_found' } })).toBe(false);
    });

    // only monotonic transfer and Watch cursors bypass the generic replay store
    it('retains explicit replay and risk annotations', () => {
      const cursor = ['upload_file_chunk', 'ack_watch_events'].includes(tool.name);
      expect(tool.annotations.readOnlyHint).toBe(tool.risk === 'read');
      expect(tool.annotations.idempotentHint).toBe(tool.risk === 'read' || cursor);
      // ordinary mutations, including durable restarts, always require a request id
      if (tool.risk !== 'read' && !cursor) expect(tool.schema.safeParse({}).success).toBe(false);
      expect(tool.idempotency === 'domain_cursor').toBe(cursor);
    });
  });
}
