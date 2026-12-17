import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { IntegrationConfig } from '../src/config/schema.js';
import type { AuditEvent } from '../src/integrations/audit/service.js';
import type { IntegrationPrincipal } from '../src/integrations/auth/index.js';
import { IntegrationControlService } from '../src/integrations/control/index.js';
import { CodexConductorIntentIndex, type CodexConductorIntentEpoch, type CodexConductorIntentIndexOptions } from '../src/integrations/mcp/codex-conductor-intents.js';
import type { CodexConductorCall, CodexConductorCallBinding, CodexConductorCurrent, CodexConductorDispatchLease } from '../src/integrations/mcp/codex-conductor-lease.js';
import { developerSuccess, developerTool, type DeveloperTool } from '../src/integrations/mcp/developer-tool.js';
import { IntegrationGateway, type ToolCallResult } from '../src/integrations/mcp/gateway.js';
import { codexConductorCatalogFingerprint } from '../src/transports/codex-conductor-holder.js';
import type { McpToolCells } from '../src/integrations/mcp/permissions.js';
import { digest, IntegrationPolicyService } from '../src/integrations/policy/service.js';

const base = { ownerAgentId: 'owner', placeId: 'project:/fixture/owner', projectId: 'project', holderId: 'holder-a', holderGeneration: 'holder-birth-a', controllerEpoch: 1, threadId: 'thread-a' };
const first = { turnSequence: 1, turnId: 'turn-a', callId: 'call-a', nativeRequestId: 7 };
const principal: IntegrationPrincipal = { authentication: 'conductor', subjectId: base.ownerAgentId, clientId: 'conductor', audience: 'https://fixture.example/mcp', places: () => true };
const config: IntegrationConfig = { enabled: true, realtime: { enabled: true, name: 'fixture', context: '' }, multiInstance: { enabled: true } };
const mutation = { request_id: 'fixture-request-first', agent_id: 'target', prompt: 'synthetic operation' };
const unavailable = { structuredContent: { error: { code: 'conductor_call_unavailable' } } };
let root: string;

// retain activity only in a disposable private policy store
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'rac-role-lease-')); });
// remove only the policy fixture allocated for this test
afterEach(async () => { await rm(root, { force: true, recursive: true }); });

// pause exactly one async claim, intent, preflight, result, or outcome boundary
function barrier() {
  let enter!: () => void;
  let leave!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const pending = new Promise<void>(resolve => { leave = resolve; });
  return { entered, leave,
    // report the await before allowing the test to move the authority
    async stop() { enter(); await pending; }
  };
}

// establish a bounded independent fixture scope and its actual private intent index
async function intentFixture() {
  const path = await mkdtemp(join(root, 'intent-'));
  const details = await lstat(path, { bigint: true });
  const proof = Symbol('verified fixture ownership');
  const reconciled = Symbol('verified fixture domain reconciliation');
  const opts: CodexConductorIntentIndexOptions = { directory: { path, uid: Number(details.uid), device: String(details.dev), inode: String(details.ino) },
    freshDirectory: () => true,
    // the gateway tests grant only their modeled exact current holder transitions
    verifyEpoch: (_selected, _prior, observation) => observation === proof,
    // require independent fixture provenance before retiring one exact unresolved row
    verifyResolution: (observed, candidate) => candidate === reconciled ? { key: observed.record.key, epochDigest: observed.epochDigest,
      recordDigest: observed.recordDigest, disposition: 'settled', proofDigest: digest('verified fixture domain') } : undefined };
  const index = new CodexConductorIntentIndex(opts);
  expect(await index.initialize()).toBe(true);
  const epoch = await index.activate(base, proof);
  expect(epoch).toBeDefined();
  return { index, epoch: epoch!, opts, proof, reconciled };
}

// provide trusted current state independently of the role's requested binding
async function fixture(options: Readonly<{ policy?: IntegrationPolicyService; audit?: (event: AuditEvent) => Promise<void>;
  intents?: Awaited<ReturnType<typeof intentFixture>>; omitIndex?: boolean; domainReceipt?: (tool: string) => string | undefined }> = {}) {
  const intents = options.intents ?? await intentFixture();
  const cells: McpToolCells = {};
  const tools: DeveloperTool[] = [];
  const policy = options.policy ?? new IntegrationPolicyService(join(root, 'policy.json'));
  const audit = vi.fn(options.audit ?? (async (_event: AuditEvent) => undefined));
  const results: ToolCallResult[] = [];
  // only an exact synchronous writer may receive a result
  const enqueue = (result: ToolCallResult) => { results.push(result); return undefined; };
  const forward = vi.fn();
  const scoped = vi.fn();
  const commands = {
    scoped,
    hasAgent: vi.fn(async () => true),
    listWorktrees: vi.fn(async () => ({ ok: true as const, version: 'v1' as const, value: [] })),
    queuePrompt: vi.fn(async () => ({ ok: true as const, version: 'v1' as const, value: { accepted: true as const, prompt_id: 'fixture-completed-prompt' } }))
  };
  scoped.mockReturnValue(commands);
  const gateway = new IntegrationGateway({ config, tools: cells, instanceId: 'https://fixture.example', orchestration: commands as never,
    policy, audit: { record: audit }, control: new IntegrationControlService(() => 'fixture'), developerTools: () => tools, forward,
    ...(options.omitIndex === true ? {} : { codexConductorIntents: intents.index }),
    ...(options.domainReceipt === undefined ? {} : { codexConductorDomainReceipt: options.domainReceipt }) });
  const registered = new Map<string, CodexConductorCallBinding>();
  let state: Omit<CodexConductorCurrent, 'binding'> = { enabled: true, authorityGeneration: 'policy-a', principal, scope: { projectIds: ['project'], placeIds: ['scratch:/fixture'] } };
  let visible = true;
  const epoch = gateway.openCodexConductorEpoch({ binding: base, intentEpoch: intents.epoch,
    // look up independently registered callbacks instead of trusting their supplied binding
    current: requested => {
      const binding = registered.get(requested.callId);
      return visible && binding !== undefined ? { ...state, binding } : undefined;
    }
  });
  return { gateway, epoch, policy, results, audit, cells, tools, commands, forward, enqueue, registered, intents,
    // rival role opening tests check the process-local drain independently of the index
    successor: (intentEpoch: CodexConductorIntentEpoch = intents.epoch) => gateway.openCodexConductorEpoch({ binding: { ...base, controllerEpoch: 2 }, intentEpoch, current: () => undefined }),
    // stage an independently observed callback in the fixture holder
    claim: (tool: string, call: CodexConductorCall = first) => { registered.set(call.callId, { ...base, ...call, tool }); return epoch.claim(call, tool)!; },
    // dispatch methods never return protected bytes directly
    run: (lease: CodexConductorDispatchLease, name: string, args: unknown = {}) => gateway.callCodexConductor(lease, name, args, enqueue),
    current: (changes: Partial<Omit<CodexConductorCurrent, 'binding'>>) => { state = { ...state, ...changes }; },
    disconnect: () => { visible = false; }
  };
}

// construct a selected tool with an independently callable effect boundary
function extension(name: string, idempotency: DeveloperTool['idempotency'], execute: DeveloperTool['execute'], risk: DeveloperTool['risk'] = 'operational'): DeveloperTool {
  return developerTool({ name, idempotency, execute, risk, title: 'fixture', description: 'synthetic effect', audiences: ['conductor'], requiredScopes: [],
    schema: z.object({ request_id: z.string().min(8).optional() }).strict(), inputSchema: { properties: { request_id: { type: 'string' } }, additionalProperties: false },
    dataSchema: { type: 'object' }, output: z.object({ token: z.string() }).strict() });
}

describe('Codex Conductor private gateway lease', () => {
  // leases cannot be cloned, passed to another gateway, or redirected to a different tool
  it('validates gateway, tool and one-shot callback identity without changing ordinary callers', async () => {
    const authorized = await fixture();
    const other = await fixture();
    const lease = authorized.claim('list_worktrees');
    expect(lease).toBeDefined();
    expect(JSON.stringify(lease)).toBe('{}');
    await expect(other.run(lease, 'list_worktrees')).resolves.toBe(false);
    await expect(authorized.run({ ...lease }, 'list_worktrees')).resolves.toBe(false);
    await expect(authorized.run(lease, 'list_instances')).resolves.toBe(false);
    await expect(authorized.run(lease, 'list_worktrees')).resolves.toBe(true);
    await expect(authorized.run(lease, 'list_worktrees')).resolves.toBe(false);
    expect(authorized.claim('list_worktrees')).toBeUndefined();
    expect(authorized.results).toEqual([expect.objectContaining({ structuredContent: expect.objectContaining({ ok: true }) })]);
    expect(authorized.commands.listWorktrees).toHaveBeenCalledTimes(1);
    await expect(authorized.gateway.call(principal, 'list_worktrees', {})).resolves.toMatchObject({ structuredContent: { ok: true } });
  });

  // current ownership is checked independently from callback data and between turns
  it('rejects wrong owner, Place, holder, epoch, thread, turn, call or native request identity', async () => {
    const sample = await fixture();
    const drifts: Array<Partial<CodexConductorCallBinding>> = [
      { ownerAgentId: 'other' }, { placeId: 'other' }, { holderId: 'other' }, { controllerEpoch: 2 }, { threadId: 'other' },
      { turnId: 'other' }, { turnSequence: 2 }, { callId: 'other' }, { nativeRequestId: 'different' }, { tool: 'list_instances' }
    ];
    // each minted capability loses its recipient when any independent identity drifts
    for (const [index, change] of drifts.entries()) {
      const callback = { ...first, callId: `fixture-${index}` };
      const lease = sample.claim('list_worktrees', callback);
      sample.registered.set(callback.callId, { ...base, ...callback, tool: 'list_worktrees', ...change });
      await expect(sample.run(lease, 'list_worktrees')).resolves.toBe(false);
    }
    const older = sample.claim('list_worktrees', { ...first, callId: 'late' });
    const newer = sample.claim('list_worktrees', { ...first, turnSequence: 2, turnId: 'turn-b' });
    await expect(sample.run(older, 'list_worktrees')).resolves.toBe(false);
    await expect(sample.run(newer, 'list_worktrees')).resolves.toBe(true);
    expect(sample.commands.listWorktrees).toHaveBeenCalledTimes(1);
  });

  // even an enabled role cannot forward its authority to another console
  it('never forwards a foreign instance selector', async () => {
    const sample = await fixture();
    await expect(sample.run(sample.claim('list_worktrees'), 'list_worktrees', { instance_id: 'https://foreign.example' })).resolves.toBe(true);
    expect(sample.results[0]).toMatchObject({ structuredContent: { error: { code: 'instance_unavailable' } } });
    expect(sample.forward).not.toHaveBeenCalled();
    expect(sample.commands.listWorktrees).not.toHaveBeenCalled();
  });

  // a claim that became durable while revoked cannot become a handler permit
  it('refuses a generic mutation revoked while the durable claim is pending', async () => {
    const sample = await fixture();
    const wait = barrier();
    const original = sample.policy.claim.bind(sample.policy);
    const claim = vi.spyOn(sample.policy, 'claim').mockImplementation(async (...args) => {
      const reserved = await original(...args);
      await wait.stop();
      return reserved;
    });
    const run = sample.run(sample.claim('queue_prompt'), 'queue_prompt', mutation);
    await wait.entered;
    sample.epoch.revoke();
    expect(await sample.epoch.drain(0)).toBe('timeout');
    wait.leave();
    await expect(run).resolves.toBe(false);
    expect(sample.commands.queuePrompt).not.toHaveBeenCalled();
    expect(sample.results).toEqual([]);
    const args = claim.mock.calls[0]!;
    expect(await original(...args)).toMatchObject({ kind: 'replay', state: 'failed', result: unavailable.structuredContent });
  });

  // generic, cursor, and lifecycle dispatches all fence after awaited intent writes
  it.each([['queue_prompt', 'generic'], ['watch_command', 'domain_cursor'], ['restart_agent', 'lifecycle']] as const)('blocks %s after its audit intent when authority changes', async (name, mode) => {
    const wait = barrier();
    const sample = await fixture({ audit: async event => { if (event.phase === 'intent') await wait.stop(); } });
    const handle = vi.fn(async () => developerSuccess({ token: 'must-not-run' }));
    sample.tools.push(extension(name, mode, handle));
    const run = sample.run(sample.claim(name), name, { request_id: mutation.request_id });
    await wait.entered;
    sample.current({ authorityGeneration: 'policy-b' });
    wait.leave();
    await expect(run).resolves.toBe(true);
    expect(handle).not.toHaveBeenCalled();
    expect(sample.results[0]).toMatchObject(unavailable);
  });

  // the built-in async agent preflight is before the handler's final lease acquisition
  it('does not dispatch a target after its preflight crossed revocation', async () => {
    const sample = await fixture();
    const wait = barrier();
    sample.commands.hasAgent.mockImplementation(async () => { await wait.stop(); return true; });
    const pending = sample.run(sample.claim('queue_prompt'), 'queue_prompt', mutation);
    await wait.entered;
    sample.epoch.revoke();
    wait.leave();
    await expect(pending).resolves.toBe(false);
    expect(sample.commands.queuePrompt).not.toHaveBeenCalled();
  });

  // current matrix, scope, role switch, definition metadata, and executable all matter
  it.each(['matrix', 'scope', 'switch', 'definition', 'handler'])('fails closed after %s drift before dispatch', async source => {
    const wait = barrier();
    const sample = await fixture({ audit: async event => { if (event.phase === 'intent') await wait.stop(); } });
    const handle = vi.fn(async () => developerSuccess({ token: 'not-present' }));
    const replacement = vi.fn(async () => developerSuccess({ token: 'never-replacement' }));
    const tool = extension('watch_command', 'domain_cursor', handle);
    sample.tools.push(tool);
    const run = sample.run(sample.claim(tool.name), tool.name, { request_id: mutation.request_id });
    await wait.entered;
    // mutate only the selected policy dimension while the fixture awaits
    if (source === 'matrix') sample.cells.watch_command = { conductor: false };
    else if (source === 'scope') sample.current({ scope: { projectIds: ['project', 'widened'], placeIds: [] } });
    else if (source === 'switch') sample.current({ enabled: false });
    else if (source === 'definition') tool.description = 'changed schema epoch';
    else tool.execute = replacement;
    wait.leave();
    await expect(run).resolves.toBe(true);
    expect(handle).not.toHaveBeenCalled();
    expect(replacement).not.toHaveBeenCalled();
    expect(sample.results[0]).toMatchObject(unavailable);
  });

  // scope order and duplicates are not authority drift; use the freshly projected scope
  it('delivers a conforming result using only exact admitted Places', async () => {
    const sample = await fixture();
    const handle = vi.fn(async (_args: Record<string, unknown>, live: IntegrationPrincipal) => {
      expect(live.places?.({ id: base.placeId, projectId: base.projectId })).toBe(true);
      expect(live.places?.({ id: 'scratch:/fixture', projectId: 'scratch' })).toBe(true);
      expect(live.places?.({ id: 'not-admitted', projectId: 'foreign' })).toBe(false);
      return developerSuccess({ token: 'fresh scoped result' });
    });
    sample.tools.push(extension('list_worktrees', undefined, handle, 'read'));
    const lease = sample.claim('list_worktrees');
    sample.current({ scope: { projectIds: ['project', 'project'], placeIds: ['scratch:/fixture', 'scratch:/fixture'] } });
    await expect(sample.run(lease, 'list_worktrees')).resolves.toBe(true);
    expect(handle).toHaveBeenCalledTimes(1);
    expect(sample.results[0]).toMatchObject({ structuredContent: { ok: true, data: { token: 'fresh scoped result' } } });
  });

  // fresh data is withheld when a proved operation outlives its epoch, not retried or rolled back
  it('holds the old epoch through effect and outcome audit, then drains without releasing stale output', async () => {
    const handler = barrier();
    const outcome = barrier();
    const sample = await fixture({ audit: async event => { if (event.phase === 'outcome') await outcome.stop(); } });
    const handle = vi.fn(async () => { await handler.stop(); return developerSuccess({ token: 'protected fresh payload' }); });
    sample.tools.push(extension('watch_command', 'domain_cursor', handle));
    const run = sample.run(sample.claim('watch_command'), 'watch_command', { request_id: mutation.request_id });
    await handler.entered;
    expect(() => sample.successor()).toThrow('epoch');
    sample.epoch.revoke();
    expect(await sample.epoch.drain(0)).toBe('timeout');
    handler.leave();
    await outcome.entered;
    expect(await sample.epoch.drain(0)).toBe('timeout');
    outcome.leave();
    await expect(run).resolves.toBe(false);
    expect(await sample.epoch.drain(10)).toBe('drained');
    expect(sample.results).toEqual([]);
    expect(handle).toHaveBeenCalledTimes(1);
    const next = await sample.intents.index.activate({ ...base, controllerEpoch: 2 }, sample.intents.proof);
    expect(next).toBeDefined();
    expect(() => sample.successor(next)).not.toThrow();
  });

  // no-effect refusal differs from an executed mutation whose audit outcome was lost
  it('keeps an uncertain admitted operation held after its audit failure', async () => {
    const sample = await fixture({ audit: async event => { if (event.phase === 'outcome') throw new Error('fixture unavailable'); } });
    const pending = sample.run(sample.claim('queue_prompt'), 'queue_prompt', mutation);
    await expect(pending).resolves.toBe(true);
    expect(sample.results[0]).toMatchObject({ structuredContent: { error: { code: 'unknown_outcome' } } });
    expect(sample.commands.queuePrompt).toHaveBeenCalledTimes(1);
    const durable = JSON.parse(await readFile(join(root, 'policy.json'), 'utf8'));
    expect(durable.idempotency[0].state).toBe('unknown_outcome');
    sample.epoch.revoke();
    expect(await sample.epoch.drain(10)).toBe('unknown');
    expect(() => sample.successor()).toThrow('epoch');
    const record = (await sample.intents.index.inspect())?.records[0]?.record;
    expect(record).toMatchObject({ state: 'unknown', business: { kind: 'generic' } });
    const next = { ...base, controllerEpoch: 2 };
    expect(await sample.intents.index.activate(next, sample.intents.proof)).toBeUndefined();
    expect(await sample.intents.index.reconcile(record!.key, sample.intents.reconciled)).toBe(true);
    const replacement = await sample.intents.index.activate(next, sample.intents.proof);
    expect(replacement).toBeDefined();
    expect(() => sample.successor(replacement)).not.toThrow();
  });

  // count a permit through the existing durable idempotency write even after the effect returns
  it('keeps the revoked permit draining across generic mutation settlement', async () => {
    const sample = await fixture();
    const wait = barrier();
    const finish = sample.policy.finish.bind(sample.policy);
    vi.spyOn(sample.policy, 'finish').mockImplementation(async (...args) => { await wait.stop(); return await finish(...args); });
    const pending = sample.run(sample.claim('queue_prompt'), 'queue_prompt', mutation);
    await wait.entered;
    sample.epoch.revoke();
    expect(await sample.epoch.drain(1)).toBe('timeout');
    expect(sample.commands.queuePrompt).toHaveBeenCalledTimes(1);
    wait.leave();
    await expect(pending).resolves.toBe(false);
    expect(await sample.epoch.drain(10)).toBe('drained');
  });

  // missing old provenance does not expose prior payload, conflict, progress, or record coordinates
  it.each(['legacy', 'foreign-call', 'conflict', 'pending'])('denies a %s replay with no cache metadata', async kind => {
    const sample = await fixture();
    const previous = { ...first, callId: 'previous', nativeRequestId: 5 };
    // create the requested predecessor using either the existing ordinary or role path
    if (kind === 'legacy' || kind === 'conflict') {
      await sample.gateway.call(principal, 'queue_prompt', kind === 'legacy' ? mutation : { ...mutation, prompt: 'earlier args' });
    } else if (kind === 'foreign-call') {
      await sample.run(sample.claim('queue_prompt', previous), 'queue_prompt', mutation);
    } else {
      await sample.policy.claim(digest('conductor:owner:conductor'), 'queue_prompt', mutation.request_id,
        digest(JSON.stringify({ agent_id: mutation.agent_id, prompt: mutation.prompt, request_id: mutation.request_id })));
    }
    sample.audit.mockClear();
    sample.results.length = 0;
    const pending = sample.run(sample.claim('queue_prompt'), 'queue_prompt', mutation);
    await expect(pending).resolves.toBe(true);
    expect(sample.results[0]).toMatchObject(unavailable);
    expect(sample.results[0]?.structuredContent).not.toHaveProperty('replayed');
    expect(JSON.stringify(sample.results)).not.toContain('fixture-completed-prompt');
    expect(sample.commands.queuePrompt).toHaveBeenCalledTimes(kind === 'pending' ? 0 : 1);
    // report only the same refusal in outcome audit regardless of predecessor state
    expect(sample.audit.mock.calls.map(([event]) => [event.errorCode, event.idempotencyId])).toEqual([['conductor_call_unavailable', undefined]]);
  });

  // model a proven current callback independently of the cached business journal
  it('accepts matching retained provenance but checks it again at the final writer', async () => {
    const source = await fixture();
    await expect(source.run(source.claim('queue_prompt'), 'queue_prompt', mutation)).resolves.toBe(true);
    expect(source.commands.queuePrompt).toHaveBeenCalledTimes(1);
    source.epoch.revoke();
    const selected = await fixture({ policy: source.policy });
    // a fresh gateway fixture represents independently proved identical current authority, not production recovery
    await expect(selected.run(selected.claim('queue_prompt'), 'queue_prompt', mutation)).resolves.toBe(true);
    expect(selected.results[0]).toMatchObject({ structuredContent: { ok: true, replayed: true, data: { prompt_id: 'fixture-completed-prompt' } } });
    expect(selected.commands.queuePrompt).not.toHaveBeenCalled();
    selected.epoch.revoke();
    const wait = barrier();
    const revoked = await fixture({ policy: source.policy, audit: async event => { if (event.phase === 'outcome') await wait.stop(); } });
    const pending = revoked.run(revoked.claim('queue_prompt'), 'queue_prompt', mutation);
    await wait.entered;
    expect(revoked.results).toEqual([]);
    revoked.disconnect();
    wait.leave();
    await expect(pending).resolves.toBe(false);
    expect(revoked.results).toEqual([]);
    expect(revoked.commands.queuePrompt).not.toHaveBeenCalled();
    expect(revoked.audit.mock.calls[0]?.[0]).not.toHaveProperty('idempotencyId');
  });

  // do not release protected fresh or cached data if audit crosses a current matrix change
  it.each([false, true])('rechecks the matrix at the writer (replayed=%s)', async replay => {
    const wait = barrier();
    const source = await fixture();
    // seed independently produced provenance only in the replay case
    if (replay) { await source.run(source.claim('queue_prompt'), 'queue_prompt', mutation); source.epoch.revoke(); }
    const sample = await fixture({ policy: source.policy, audit: async event => { if (event.phase === 'outcome') await wait.stop(); } });
    const pending = sample.run(sample.claim('queue_prompt'), 'queue_prompt', mutation);
    await wait.entered;
    sample.cells.queue_prompt = { conductor: false };
    wait.leave();
    await expect(pending).resolves.toBe(true);
    expect(sample.results[0]).toMatchObject(unavailable);
    expect(sample.results[0]?.structuredContent).not.toHaveProperty('replayed');
    expect(JSON.stringify(sample.results)).not.toContain('fixture-completed-prompt');
    expect(sample.commands.queuePrompt).toHaveBeenCalledTimes(replay ? 0 : 1);
  });

  // matching authority cannot release corrupted or mixed retained payload bytes
  it('does not relay a retained result when its payload no longer matches production', async () => {
    const source = await fixture();
    await expect(source.run(source.claim('queue_prompt'), 'queue_prompt', mutation)).resolves.toBe(true);
    source.epoch.revoke();
    const original = source.policy.claim.bind(source.policy);
    vi.spyOn(source.policy, 'claim').mockImplementation(async (...args) => {
      const result = await original(...args);
      // change only payload bytes, leaving the production digest and provenance untouched
      if (result.kind !== 'replay') return result;
      const stored = result.result as { payload: { data: { prompt_id: string } } };
      stored.payload.data.prompt_id = 'fixture-foreign-prompt';
      return result;
    });
    const selected = await fixture({ policy: source.policy });
    await expect(selected.run(selected.claim('queue_prompt'), 'queue_prompt', mutation)).resolves.toBe(true);
    expect(selected.results[0]).toMatchObject(unavailable);
    expect(selected.commands.queuePrompt).not.toHaveBeenCalled();
    expect(JSON.stringify(selected.results)).not.toContain('fixture-foreign-prompt');
  });
  // a returned uncertain effect cannot be durably mislabeled as a known failure
  it('persists an admitted unknown result as unknown rather than failed', async () => {
    const sample = await fixture();
    sample.commands.queuePrompt.mockResolvedValueOnce({ ok: false, error: { code: 'unknown_outcome', message: 'fixture unknown', retryable: true } } as never);
    await sample.run(sample.claim('queue_prompt'), 'queue_prompt', mutation);
    const stored = JSON.parse(await readFile(join(root, 'policy.json'), 'utf8'));
    expect(stored.idempotency[0].state).toBe('unknown_outcome');
    sample.epoch.revoke();
    expect(await sample.epoch.drain(10)).toBe('unknown');
  });

  // missing durable role storage cannot silently fall back to ordinary authorization
  it('refuses unindexed Codex effects without changing ordinary gateway behavior', async () => {
    const sample = await fixture({ omitIndex: true });
    await expect(sample.run(sample.claim('queue_prompt'), 'queue_prompt', mutation)).resolves.toBe(true);
    expect(sample.results[0]).toMatchObject(unavailable);
    expect(sample.commands.queuePrompt).not.toHaveBeenCalled();
    expect(sample.audit).not.toHaveBeenCalled();
    await expect(sample.gateway.call(principal, 'queue_prompt', mutation)).resolves.toMatchObject({ structuredContent: { ok: true } });
    expect(sample.commands.queuePrompt).toHaveBeenCalledTimes(1);
  });

  // a second gateway cannot reinterpret the same indexed native callback as a fresh effect
  it('denies an indexed duplicate even when a new gateway gets a different wire request id', async () => {
    const source = await fixture();
    await expect(source.run(source.claim('queue_prompt'), 'queue_prompt', mutation)).resolves.toBe(true);
    const other = await fixture({ intents: source.intents, policy: source.policy });
    const duplicate = other.claim('queue_prompt', { ...first, nativeRequestId: 99 });
    await expect(other.run(duplicate, 'queue_prompt', mutation)).resolves.toBe(true);
    expect(other.results[0]).toMatchObject(unavailable);
    expect(other.commands.queuePrompt).not.toHaveBeenCalled();
    expect(other.audit).not.toHaveBeenCalled();
    expect((await source.intents.index.inspect())?.records).toHaveLength(1);
  });

  // non-generic effects still have durable canonical intent and post-effect uncertainty
  it.each([['watch_command', 'domain_cursor'], ['restart_agent', 'lifecycle']] as const)('holds %s when final outcome audit is lost', async (name, mode) => {
    const sample = await fixture({ audit: async event => { if (event.phase === 'outcome') throw new Error('fixture audit unavailable'); } });
    const handler = vi.fn(async () => {
      expect((await sample.intents.index.inspect())?.records[0]?.record).toMatchObject({ state: 'dispatch-unknown', business: { kind: mode } });
      return developerSuccess({ token: 'private domain result' });
    });
    sample.tools.push(extension(name, mode, handler));
    await expect(sample.run(sample.claim(name), name, { request_id: mutation.request_id })).resolves.toBe(true);
    expect(sample.results[0]).toMatchObject({ structuredContent: { error: { code: 'unknown_outcome' } } });
    expect(JSON.stringify(sample.results)).not.toContain('private domain result');
    expect((await sample.intents.index.inspect())?.records[0]?.record).toMatchObject({ state: 'unknown', business: { kind: mode } });
    expect(handler).toHaveBeenCalledTimes(1);
    sample.epoch.revoke();
    expect(await sample.epoch.drain(0)).toBe('unknown');
    expect(await sample.intents.index.activate({ ...base, controllerEpoch: 2 }, sample.intents.proof)).toBeUndefined();
  });

  // the original domain result stays protected if the owning index could not settle
  it('holds an admitted effect when the intent settlement itself is unavailable', async () => {
    const sample = await fixture();
    vi.spyOn(sample.intents.index, 'finish').mockResolvedValue(false);
    await expect(sample.run(sample.claim('queue_prompt'), 'queue_prompt', mutation)).resolves.toBe(true);
    expect(sample.commands.queuePrompt).toHaveBeenCalledTimes(1);
    expect(sample.results[0]).toMatchObject({ structuredContent: { error: { code: 'unknown_outcome' } } });
    expect(JSON.stringify(sample.results)).not.toContain('fixture-completed-prompt');
    expect((await sample.intents.index.inspect())?.records[0]?.record).toMatchObject({ state: 'dispatch-unknown', business: { kind: 'generic' } });
    expect(sample.intents.index.matchesEpoch(sample.intents.epoch, base)).toBe(false);
    sample.epoch.revoke();
    expect(await sample.epoch.drain(0)).toBe('unknown');
  });

  // an already-indexed callback cannot acquire a fresh final permit after the shared epoch is held
  it('prevents a sibling gateway from dispatching after the same durable activation became uncertain', async () => {
    const wait = barrier();
    const waiting = await fixture({ audit: async event => { if (event.phase === 'intent') await wait.stop(); } });
    const doomed = await fixture({ intents: waiting.intents, audit: async event => { if (event.phase === 'outcome') throw new Error('fixture audit lost'); } });
    const handler = vi.fn(async () => developerSuccess({ token: 'must not dispatch' }));
    waiting.tools.push(extension('watch_command', 'domain_cursor', handler));
    doomed.tools.push(extension('restart_agent', 'lifecycle', async () => developerSuccess({ token: 'earlier admitted effect' })));
    const pending = waiting.run(waiting.claim('watch_command'), 'watch_command', { request_id: mutation.request_id });
    await wait.entered;
    const freshCall = { ...first, callId: 'separate-unknown-call', nativeRequestId: 10 };
    await expect(doomed.run(doomed.claim('restart_agent', freshCall), 'restart_agent', { request_id: 'other-request-id' })).resolves.toBe(true);
    expect(doomed.results[0]).toMatchObject({ structuredContent: { error: { code: 'unknown_outcome' } } });
    wait.leave();
    await expect(pending).resolves.toBe(true);
    expect(handler).not.toHaveBeenCalled();
    expect(waiting.results[0]).toMatchObject(unavailable);
    expect((await waiting.intents.index.inspect())?.records.map(entry => entry.record.state)).toEqual(['not-dispatched', 'unknown']);
  });

  // the indexed canonical argument snapshot cannot be replaced during an intent await
  it('uses detached bound argument bytes for the actual effect', async () => {
    const wait = barrier();
    const sample = await fixture({ audit: async event => { if (event.phase === 'intent') await wait.stop(); } });
    const input = { ...mutation };
    const pending = sample.run(sample.claim('queue_prompt'), 'queue_prompt', input);
    await wait.entered;
    input.prompt = 'foreign replacement';
    wait.leave();
    await expect(pending).resolves.toBe(true);
    expect(sample.commands.queuePrompt).toHaveBeenCalledWith({ agentId: mutation.agent_id, prompt: mutation.prompt });
  });

  // retain only an independently recognized domain receipt digest
  it('links a trusted domain receipt without storing its result payload', async () => {
    const receipt = digest('opaque domain record');
    const sample = await fixture({ domainReceipt: name => name === 'watch_command' ? receipt : undefined });
    sample.tools.push(extension('watch_command', 'domain_cursor', async () => developerSuccess({ token: 'private result body' })));
    await expect(sample.run(sample.claim('watch_command'), 'watch_command', { request_id: mutation.request_id })).resolves.toBe(true);
    const durable = await sample.intents.index.inspect();
    expect(durable?.records[0]?.record).toMatchObject({ state: 'settled', domainReceiptDigest: receipt, business: { kind: 'domain_cursor' } });
    expect(JSON.stringify(durable)).not.toContain('private result body');
  });

  // mutable enabled cells must not change the native conversation's stable data-only tool contract
  it('keeps the native role catalog stable across caller-matrix changes without granting disabled calls', async () => {
    const sample = await fixture();
    const initial = sample.gateway.codexConductorCatalog(principal);
    sample.cells.queue_prompt = { conductor: false };
    expect(sample.gateway.codexConductorCatalog(principal)).toEqual(initial);
    expect(initial).toHaveLength(1);
    expect(initial[0]!.tools.some(tool => tool.name === 'queue_prompt')).toBe(true);
    expect(initial[0]!.tools.some(tool => tool.name === 'answer_agent_question')).toBe(false);
    expect(sample.gateway.listTools(principal).some(tool => tool.name === 'queue_prompt')).toBe(false);
    await sample.run(sample.claim('queue_prompt'), 'queue_prompt', mutation);
    expect(sample.commands.queuePrompt).not.toHaveBeenCalled();
  });

  // native specs expose schema data only and cannot mutate the gateway's executable definitions
  it('returns an immutable native role catalog detached from executable and validator objects', async () => {
    const sample = await fixture();
    const catalog = sample.gateway.codexConductorCatalog(principal);
    const tool = catalog[0]!.tools.find(tool => tool.name === 'queue_prompt')!;
    expect(Object.keys(tool).sort()).toEqual(['deferLoading', 'description', 'inputSchema', 'name', 'outputSchema', 'type']);
    expect(Object.isFrozen(catalog)).toBe(true);
    expect(Object.isFrozen(catalog[0]!.tools)).toBe(true);
    expect(Object.isFrozen(tool.inputSchema)).toBe(true);
    expect(() => { (tool.inputSchema as Record<string, unknown>).type = 'null'; }).toThrow();
    expect(sample.gateway.codexConductorCatalog(principal)).toEqual(catalog);
    expect(Object.hasOwn(tool, 'execute')).toBe(false);
    expect(Object.hasOwn(tool, 'schema')).toBe(false);
    expect(codexConductorCatalogFingerprint(catalog)).toMatch(/^[a-f0-9]{64}$/u);
  });

  // removing unused definitions must preserve transitive references and recursive schema contracts
  it('keeps only the reachable output schema definitions in the native role catalog', async () => {
    const sample = await fixture();
    const tool = extension('watch_command', 'domain_cursor', async () => developerSuccess({ token: 'fixture' }));
    const leaf = { type: 'object', properties: { next: { $ref: '#/$defs/leaf' } }, additionalProperties: false };
    tool.outputSchema = { $ref: '#/$defs/first', $defs: { first: { $ref: '#/$defs/leaf' }, leaf, unused: { type: 'null' } } };
    sample.tools.push(tool);
    expect(sample.gateway.codexConductorCatalog(principal)[0]!.tools.find(item => item.name === tool.name)!.outputSchema)
      .toEqual({ $ref: '#/$defs/first', $defs: { first: { $ref: '#/$defs/leaf' }, leaf } });
    expect(tool.outputSchema.$defs).toHaveProperty('unused');
    tool.outputSchema = { $id: 'https://fixture.example/schema', ...tool.outputSchema };
    expect(sample.gateway.codexConductorCatalog(principal)[0]!.tools.find(item => item.name === tool.name)!.outputSchema).toEqual(tool.outputSchema);
  });

  // another caller cannot accidentally select the Conductor-only launch catalog
  it('refuses native role catalog selection for an ordinary Agent', async () => {
    const sample = await fixture();
    expect(() => sample.gateway.codexConductorCatalog({ ...principal, authentication: 'agent' })).toThrow('Codex Conductor catalog unavailable');
  });

});
