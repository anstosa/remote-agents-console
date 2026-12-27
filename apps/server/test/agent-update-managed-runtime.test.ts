import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentUpdateJob } from '../src/agent-updates/service.js';
import type { Agent } from '../src/domain/models.js';
import { AgentUpdateAutomation, type AutomationReservation, type AutomationReservationResult } from '../src/agent-updates/automation.js';
import { observedInstallationRoots, overlappingInstallations, resolveAutomationGroups } from '../src/agent-updates/automation-scope.js';
import { AgentUpdateManagedGate } from '../src/agent-updates/managed-gate.js';
import { reserveManagedAgentUpdate } from '../src/agent-updates/managed-runtime.js';

// build only identity and lifecycle state needed by the shared reservation
function fixture() {
  let agent: Agent = { id: 'agent-one', kind: 'codex', transport: 'structured', panel: 'transcript',
    home: '/fixture', title: '', attention: 'finished', conversationId: 'saved-one', recoveryProcessKey: 'old',
    structured: { lifecycle: 'live', revision: 1, switchable: false } };
  const gate = new AgentUpdateManagedGate();
  const unlock = vi.fn();
  const prompts = { mutating: () => false, acquireRestartLock: vi.fn(async () => unlock) };
  const restart = vi.fn(async () => { agent = { ...agent, recoveryProcessKey: 'new' }; return true; });
  const structured = { agent: vi.fn(async () => agent), restart, automationIdentity: vi.fn<Parameters<typeof reserveManagedAgentUpdate>[4]['automationIdentity']>(async () => ({ generation: agent.recoveryProcessKey!, recoveryProcessKey: agent.recoveryProcessKey, connected: true, versionKind: 'codex' as const, version: agent.recoveryProcessKey === 'new' ? '0.180.0' : '0.179.0', installationRoots: ['root-a'] })) };
  const group = { key: 'group-one', kind: 'codex' as const, kinds: ['codex' as const, 'omx' as const], preservesRunning: false, installationRoots: ['root-a'] };
  return { gate, prompts, structured, group, get: () => agent, set: (value: Agent) => { agent = value; }, inventory: async () => [agent], unlock };
}

const codexAdapter = { program: '/tools/bin/codex', args: [], env: {}, launchable: true,
  updates: { current: 'current', latest: 'latest', run: '/tools/bin/codex update' } };
const codexEntry = '/tools/lib/node_modules/@openai/codex/bin/codex.js';
const codexBinary = '/tools/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex';

// require an actual lease when testing activation or guarded inspection
function requireReservation(result: AutomationReservationResult | undefined): AutomationReservation {
  // fail explicitly if preflight rejected the fixture
  if (result === undefined || 'blocked' in result) throw new Error('Expected an update reservation');
  return result;
}

// verify exact conversation activation and fail-closed deferrals without native process effects
describe('managed update runtime', () => {
  // hold all alias input while replacement retains the source conversation
  it('reserves idle sources and confirms exact replacement before release', async () => {
    const f = fixture();
    const lease = requireReservation(await reserveManagedAgentUpdate(f.gate, f.group, f.inventory, f.prompts, f.structured));
    const [selected] = (await lease.inspect())!;
    expect(selected?.state).toBe('idle');
    expect(f.gate.enter('codex')).toBeUndefined();
    await expect(lease.activate(selected!, { kind: 'codex', minimumVersion: '0.180.0' })).resolves.toBe(true);
    expect(f.structured.restart).toHaveBeenCalledWith('agent-one', { requireConversation: true });
    lease.release();
    expect(f.unlock).toHaveBeenCalledOnce();
    f.gate.enter('codex')?.();
  });

  // open native questions remain answerable on their original holder
  it('never restarts a question or acquires its incompatible restart lock', async () => {
    const f = fixture();
    f.set({ ...f.get(), question: { id: 'pending-one' } as Agent['question'], attention: 'question' });
    const lease = requireReservation(await reserveManagedAgentUpdate(f.gate, f.group, f.inventory, f.prompts, f.structured, 'activation'));
    const [selected] = (await lease.inspect())!;
    expect(selected?.state).toBe('question');
    await expect(lease.activate(selected!, { kind: 'codex', minimumVersion: '0.180.0' })).resolves.toBe(false);
    expect(f.structured.restart).not.toHaveBeenCalled();
    expect(f.prompts.acquireRestartLock).not.toHaveBeenCalled();
    lease.release();
    expect(f.get().question?.id).toBe('pending-one');
  });

  // only an installer that preserves running holders may proceed past a native question
  it('defers a disruptive install without taking the question owner admission', async () => {
    const f = fixture();
    const reserve = vi.spyOn(f.gate, 'reserve');
    f.set({ ...f.get(), question: { id: 'pending-one' } as Agent['question'], attention: 'question' });
    expect(await reserveManagedAgentUpdate(f.gate, f.group, f.inventory, f.prompts, f.structured)).toEqual({ blocked: 'pending_question' });
    expect(reserve).not.toHaveBeenCalled();
    const lease = requireReservation(await reserveManagedAgentUpdate(f.gate, { ...f.group, preservesRunning: true }, f.inventory, f.prompts, f.structured));
    expect(await lease.inspect()).toMatchObject([{ state: 'question' }]);
    expect(f.prompts.acquireRestartLock).not.toHaveBeenCalled();
    lease.release();
  });

  // a stale process or conversation cannot inherit an activation intent
  it('refuses a changed source and failed successor admission without retirement', async () => {
    const f = fixture();
    const lease = requireReservation(await reserveManagedAgentUpdate(f.gate, f.group, f.inventory, f.prompts, f.structured));
    const [selected] = (await lease.inspect())!;
    f.set({ ...f.get(), conversationId: 'different' });
    await expect(lease.activate(selected!, { kind: 'codex', minimumVersion: '0.180.0' })).resolves.toBe(false);
    expect(f.structured.restart).not.toHaveBeenCalled();
    f.set({ ...f.get(), conversationId: 'saved-one' });
    f.structured.restart.mockResolvedValueOnce(false);
    await expect(lease.activate(selected!, { kind: 'codex', minimumVersion: '0.180.0' })).resolves.toBe(false);
    expect(f.get().recoveryProcessKey).toBe('old');
    lease.release();
  });

  // retain queue ownership uncertainty instead of installing in the send-to-working gap
  it('treats a refused prompt lock as working and missing inventory as unknown', async () => {
    const f = fixture();
    f.prompts.acquireRestartLock.mockResolvedValueOnce(undefined as never);
    const lease = requireReservation(await reserveManagedAgentUpdate(f.gate, f.group, f.inventory, f.prompts, f.structured));
    expect(await lease.inspect()).toMatchObject([{ state: 'working' }]);
    lease.release();
    expect(await reserveManagedAgentUpdate(f.gate, f.group, async () => undefined, f.prompts, f.structured)).toEqual({ blocked: 'inventory_unavailable' });
  });

  // staged native controls must not be cleared by a supposedly preserving restart
  it.each([
    { pendingModel: { model: 'next-model' } },
    { pendingServiceTier: 'priority' },
    { pendingCollaborationMode: 'plan' },
    { pendingReasoningSummary: 'auto' },
    { draft: { text: 'unsent', id: 1 } },
    { steers: ['queued input'] },
    { background: [{ id: 'task' }] }
  ])('defers staged controls %j', async staged => {
    const f = fixture();
    f.set({ ...f.get(), structured: { ...f.get().structured!, ...staged } as Agent['structured'] });
    const lease = requireReservation(await reserveManagedAgentUpdate(f.gate, f.group, f.inventory, f.prompts, f.structured, 'activation'));
    const [selected] = (await lease.inspect())!;
    expect(selected?.state).toBe('working');
    await expect(lease.activate(selected!, { kind: 'codex', minimumVersion: '0.180.0' })).resolves.toBe(false);
    expect(f.structured.restart).not.toHaveBeenCalled();
    lease.release();
  });

  // do not confuse absent physical evidence with a known idle holder that cannot resume
  it('blocks unknown identity but distinguishes a proved idle holder without a saved conversation', async () => {
    const f = fixture();
    f.structured.automationIdentity.mockResolvedValue(undefined);
    expect(await reserveManagedAgentUpdate(f.gate, f.group, f.inventory, f.prompts, f.structured)).toEqual({ blocked: 'unsupported_agent' });
    f.structured.automationIdentity.mockReset().mockResolvedValue({ generation: 'old', recoveryProcessKey: 'old', connected: true, versionKind: 'codex', installationRoots: ['root-a'] });
    f.set({ ...f.get(), conversationId: undefined });
    const idle = requireReservation(await reserveManagedAgentUpdate(f.gate, f.group, f.inventory, f.prompts, f.structured));
    expect(await idle.inspect()).toMatchObject([{ state: 'unrestartable' }]);
    idle.release();
  });

  // a same-kind holder at a different canonical installation remains usable
  it('only includes the matching installation and leaves disjoint active holders alone', async () => {
    const f = fixture();
    const unrelated = { ...f.get(), id: 'disjoint', recoveryProcessKey: 'birth-b', attention: 'working' as const };
    f.structured.automationIdentity.mockImplementation(async id => {
      const recoveryProcessKey = id === unrelated.id ? unrelated.recoveryProcessKey : f.get().recoveryProcessKey!;
      return { generation: recoveryProcessKey, recoveryProcessKey, connected: true, versionKind: 'codex',
        version: recoveryProcessKey === 'new' ? '0.180.0' : '0.179.0', installationRoots: [id === unrelated.id ? 'root-b' : 'root-a'] };
    });
    const input = async () => [f.get(), unrelated];
    const lease = requireReservation(await reserveManagedAgentUpdate(f.gate, f.group, input, f.prompts, f.structured));
    const selected = await lease.inspect();
    expect(selected).toMatchObject([{ id: f.get().id, state: 'idle' }]);
    const release = f.gate.enter(unrelated.id);
    expect(release).toBeDefined();
    release?.();
    expect(f.prompts.acquireRestartLock).not.toHaveBeenCalledWith(unrelated.id);
    await expect(lease.activate(selected![0]!, { kind: 'codex', minimumVersion: '0.180.0' })).resolves.toBe(true);
    expect(f.structured.restart).toHaveBeenCalledExactlyOnceWith(f.get().id, { requireConversation: true });
    lease.release();
  });

  // a private protected holder can be disjoint without becoming restartable
  it.each((['codex', 'omx'] as const).flatMap(kind => (['finished', 'working', 'question'] as const).map(attention => ({ kind, attention }))))('excludes only a proved private Conductor for $kind/$attention', async ({ kind, attention }) => {
    const f = fixture();
    const conductor = { ...f.get(), id: 'protected', recoveryProcessKey: 'protected-birth', attention,
      question: attention === 'question' ? { id: 'preserved-question' } as Agent['question'] : undefined, structured: { lifecycle: 'live' as const, role: 'conductor' as const } };
    f.structured.automationIdentity.mockImplementation(async id => id === conductor.id
      ? { generation: 'protected-generation', recoveryProcessKey: conductor.recoveryProcessKey, versionKind: 'codex', connected: true, disjointFrom: ['root-a'] }
      : { generation: f.get().recoveryProcessKey!, recoveryProcessKey: f.get().recoveryProcessKey, versionKind: 'codex', connected: true,
          version: f.get().recoveryProcessKey === 'new' ? '0.180.0' : '0.179.0', installationRoots: ['root-a'] });
    const group = { ...f.group, kind, packageRoots: ['/tools/lib/node_modules/@openai/codex'] };
    const inventory = async () => [f.get(), conductor];
    const lease = requireReservation(await reserveManagedAgentUpdate(f.gate, group, inventory, f.prompts, f.structured));
    const selected = await lease.inspect();
    expect(selected).toMatchObject([{ id: f.get().id, state: 'idle' }]);
    const release = f.gate.enter(conductor.id);
    expect(release).toBeDefined();
    release?.();
    expect(f.gate.enter('codex')).toBeUndefined();
    expect(f.prompts.acquireRestartLock).not.toHaveBeenCalledWith(conductor.id);
    expect(f.structured.restart).not.toHaveBeenCalled();
    expect(conductor.question?.id).toBe(attention === 'question' ? 'preserved-question' : undefined);
    f.structured.automationIdentity.mockResolvedValue(undefined);
    expect(await lease.inspect()).toMatchObject([{ state: 'unsupported' }, { id: conductor.id, state: 'unsupported' }]);
    expect(f.gate.enter(conductor.id)).toBeUndefined();
    lease.release();
  });

  // failed revalidation revokes same-birth cached installation evidence too
  it('clears stale roots when a fresh physical identity cannot be proved', async () => {
    const f = fixture();
    f.gate.bind(f.get(), ['other-root']);
    const lease = f.gate.reserve(['codex'], ['root-a'])!;
    f.structured.automationIdentity.mockResolvedValue(undefined);
    expect(await reserveManagedAgentUpdate(f.gate, f.group, f.inventory, f.prompts, f.structured)).toEqual({ blocked: 'unsupported_agent' });
    expect(f.gate.enter(f.get().id)).toBeUndefined();
    lease.release();
  });

  // the real coordinator excludes protected scope through install and worker activation
  it('updates once without touching a disjoint questioning Conductor', async () => {
    const f = fixture();
    const groups = await resolveAutomationGroups({ codex: codexAdapter }, async () => codexEntry);
    const group = groups.get('codex')!;
    const conductor = { ...f.get(), id: 'protected', recoveryProcessKey: 'private-birth', attention: 'question' as const,
      question: { id: 'unchanged-question' } as Agent['question'], structured: { lifecycle: 'live' as const, role: 'conductor' as const } };
    f.structured.automationIdentity.mockImplementation(async id => id === conductor.id
      ? { generation: 'private', recoveryProcessKey: conductor.recoveryProcessKey, connected: true, versionKind: 'codex', disjointFrom: group.affectedRoots }
      : { generation: f.get().recoveryProcessKey!, recoveryProcessKey: f.get().recoveryProcessKey, connected: true, versionKind: 'codex',
          version: f.get().recoveryProcessKey === 'new' ? '0.180.0' : '0.179.0', installationRoots: group.installationRoots });
    const checkout = await mkdtemp(join(tmpdir(), 'rac-disjoint-conductor-'));
    let job: AgentUpdateJob | undefined;
    let installed = false;
    const startAutomaticUpdate = vi.fn(async (kind: 'codex' | 'omx' | 'claude' | 'pi', id: string, check: () => Promise<boolean>, admit: () => Promise<boolean>) => {
      // both real admission callbacks must accept the fresh inventory before installation
      expect(await check()).toBe(true);
      expect(await admit()).toBe(true);
      job = { id, kind, state: 'running' };
      return { outcome: 'started' as const, job };
    });
    const automation = new AgentUpdateAutomation({ checkout, enabled: () => true, adapters: { codex: codexAdapter }, resolve: async () => groups,
      reserve: async (scope, phase) => await reserveManagedAgentUpdate(f.gate, scope, async () => [f.get(), conductor], f.prompts, f.structured, phase),
      updates: { scopedStatus: async kind => ({ kind, currentVersion: installed ? '0.180.0' : '0.179.0', latestVersion: '0.180.0', updateAvailable: !installed }),
        startAutomaticUpdate, updateStatus: () => job, cancelAutomaticPreparation: async () => false }
    });
    try {
      await automation.tick();
      expect(startAutomaticUpdate).toHaveBeenCalledOnce();
      expect(await readFile(join(checkout, '.data/agent-updates/automatic.json'), 'utf8')).not.toContain('packageRoots');
      installed = true;
      job = { id: job!.id, kind: 'codex', state: 'complete', agent: { kind: 'codex', currentVersion: '0.180.0', latestVersion: '0.180.0', updateAvailable: false } };
      await automation.tick();
      expect(startAutomaticUpdate).toHaveBeenCalledOnce();
      expect(f.structured.restart).toHaveBeenCalledExactlyOnceWith(f.get().id, { requireConversation: true });
      expect(f.prompts.acquireRestartLock).not.toHaveBeenCalledWith(conductor.id);
      expect(conductor.question?.id).toBe('unchanged-question');
      expect(automation.statuses()).toContainEqual({ kind: 'codex', state: 'complete' });
    } finally {
      await automation.close();
      await rm(checkout, { recursive: true, force: true });
    }
  });

  // prove the active scheduler reaches no installer boundary for missing or unsettled evidence
  it.each([
    ['unknown birth', undefined],
    ['protected Conductor', undefined],
    ['draft', { draft: { text: 'unsent', id: 1 } }],
    ['steer', { steers: ['queued input'] }],
    ['background', { background: [{ id: 'task' }] }],
    ['staged model', { pendingModel: { model: 'next-model' } }]
  ] as const)('does not dispatch an automatic installation for %s', async (fixtureCase, pending) => {
    const f = fixture();
    const reserve = vi.spyOn(f.gate, 'reserve');
    const adapters = { codex: codexAdapter };
    const groups = await resolveAutomationGroups(adapters, async () => codexEntry);
    const roots = observedInstallationRoots('codex', codexEntry, codexBinary);
    expect(roots).toEqual(groups.get('codex')?.installationRoots);
    // protected holders without ordinary install identity still block unresolved scope
    if (fixtureCase === 'protected Conductor') f.set({ ...f.get(), structured: { ...f.get().structured!, role: 'conductor' } });
    // publish an unknown identity or an exact identity with unsettled native state
    if (pending === undefined) f.structured.automationIdentity.mockResolvedValue(undefined);
    else {
      f.set({ ...f.get(), structured: { ...f.get().structured!, ...pending } as Agent['structured'] });
      f.structured.automationIdentity.mockResolvedValue({ generation: 'old', recoveryProcessKey: 'old', connected: true, versionKind: 'codex', installationRoots: roots });
    }
    const checkout = await mkdtemp(join(tmpdir(), 'rac-automation-members-'));
    const startAutomaticUpdate = vi.fn(async () => ({ outcome: 'unavailable' as const }));
    const automation = new AgentUpdateAutomation({ checkout, adapters, resolve: async () => groups, enabled: () => true,
      reserve: async (group, phase) => await reserveManagedAgentUpdate(f.gate, group, f.inventory, f.prompts, f.structured, phase),
      updates: {
        scopedStatus: async kind => ({ kind, currentVersion: '1.0.0', latestVersion: '2.0.0', updateAvailable: true }),
        updateStatus: () => undefined, startAutomaticUpdate, cancelAutomaticPreparation: async () => false
      }
    });
    try {
      await automation.tick();
      expect(startAutomaticUpdate).not.toHaveBeenCalled();
      expect(reserve).not.toHaveBeenCalled();
      expect(automation.statuses()).toContainEqual({ kind: 'codex', state: 'waiting', reason: pending === undefined ? 'unsupported_agent' : 'working' });
    } finally {
      await automation.close();
      await rm(checkout, { recursive: true, force: true });
    }
  });

  // an eligible first observation never authorizes an installer after membership changes
  it.each(['working', 'inventory_unavailable'] as const)('rechecks guarded inventory before dispatching (%s)', async blocked => {
    const f = fixture();
    const adapters = { codex: codexAdapter };
    const groups = await resolveAutomationGroups(adapters, async () => codexEntry);
    const roots = observedInstallationRoots('codex', codexEntry, codexBinary);
    f.structured.automationIdentity.mockResolvedValue({ generation: 'old', recoveryProcessKey: 'old', connected: true, versionKind: 'codex', installationRoots: roots });
    let guarded = false;
    // let only the read-only pass see an idle consumer
    const inventory = vi.fn<() => Promise<readonly Agent[] | undefined>>().mockResolvedValueOnce([f.get()]).mockImplementation(async () => {
      const release = f.gate.enter('codex');
      guarded = release === undefined;
      release?.();
      return blocked === 'working' ? [{ ...f.get(), attention: 'working' }] : undefined;
    });
    const checkout = await mkdtemp(join(tmpdir(), 'rac-automation-recheck-'));
    const startAutomaticUpdate = vi.fn(async () => ({ outcome: 'unavailable' as const }));
    const automation = new AgentUpdateAutomation({ checkout, adapters, resolve: async () => groups, enabled: () => true,
      reserve: async (group, phase) => await reserveManagedAgentUpdate(f.gate, group, inventory, f.prompts, f.structured, phase),
      updates: {
        scopedStatus: async kind => ({ kind, currentVersion: '1.0.0', latestVersion: '2.0.0', updateAvailable: true }),
        updateStatus: () => undefined, startAutomaticUpdate, cancelAutomaticPreparation: async () => false
      }
    });
    try {
      await automation.tick();
      expect(inventory).toHaveBeenCalledTimes(2);
      expect(guarded).toBe(true);
      expect(startAutomaticUpdate).not.toHaveBeenCalled();
      expect(automation.statuses()).toContainEqual({ kind: 'codex', state: 'waiting', reason: blocked });
      const release = f.gate.enter('codex');
      expect(release).toBeDefined();
      release?.();
    } finally {
      await automation.close();
      await rm(checkout, { recursive: true, force: true });
    }
  });

  // match the actual wrapper and dependency without guessing from configured kind alone
  it('binds native Codex and stock OMX to their observed package launchers', async () => {
    const omxAdapter = { ...codexAdapter, program: '/wrapper/bin/omx',
      updates: { ...codexAdapter.updates, run: '/wrapper/bin/omx update --stable' } };
    const omxEntry = '/wrapper/lib/node_modules/oh-my-codex/dist/cli/omx.js';
    const groups = await resolveAutomationGroups({ codex: codexAdapter, omx: omxAdapter },
      async program => program === codexAdapter.program ? codexEntry : omxEntry);
    expect(observedInstallationRoots('omx', omxEntry, codexBinary)).toEqual(groups.get('omx')?.installationRoots);
    expect(observedInstallationRoots('codex', codexEntry, codexBinary)).toHaveLength(1);
    const oldStockRoots = observedInstallationRoots('omx', omxEntry, codexBinary.replace('/tools/', '/elsewhere/'));
    const oldStock = { ...groups.get('omx')!, affectedRoots: oldStockRoots, installationRoots: oldStockRoots };
    expect(overlappingInstallations(groups.get('codex')!, oldStock)).toBe(false);
    expect(overlappingInstallations(groups.get('omx')!, oldStock)).toBe(true);
    expect(observedInstallationRoots('codex', codexEntry, codexBinary.replace('/tools/', '/elsewhere/'))).toBeUndefined();
    expect(observedInstallationRoots('omx', omxEntry, '/opaque/codex')).toBeUndefined();
  });

  // boot must reconstruct a possible install fence before waiting for live discovery
  it('recovers a durable scope with inventory unavailable', async () => {
    const f = fixture();
    const lease = requireReservation(await reserveManagedAgentUpdate(f.gate, f.group, async () => undefined, f.prompts, f.structured, 'recovery'));
    expect(f.gate.enter('codex')).toBeUndefined();
    expect(await lease.inspect()).toBeUndefined();
    lease.release();
    f.gate.enter('codex')?.();
  });

  // known external native panes cannot be treated as safely managed idle holders
  it('blocks an observed native consumer without managed input coordination', async () => {
    const f = fixture();
    f.set({ ...f.get(), manualInputOnly: true });
    expect(await reserveManagedAgentUpdate(f.gate, f.group, f.inventory, f.prompts, f.structured)).toEqual({ blocked: 'unsupported_agent' });
    expect(f.prompts.acquireRestartLock).not.toHaveBeenCalled();
  });

  // only known exited records lack active holders; uncertain replacements stay fenced
  it('ignores a confirmed exited agent but retains a possibly surviving one', async () => {
    const f = fixture();
    const agent = f.get();
    f.set({ ...agent, structured: { ...agent.structured!, lifecycle: 'exited' } });
    const lease = requireReservation(await reserveManagedAgentUpdate(f.gate, f.group, f.inventory, f.prompts, f.structured));
    expect(await lease.inspect()).toEqual([]);
    f.set({ ...agent, structured: { ...agent.structured!, lifecycle: 'exited', nativeHolderReconnect: true } });
    expect(await lease.inspect()).toMatchObject([{ id: agent.id, state: 'unsupported' }]);
    expect(f.prompts.acquireRestartLock).not.toHaveBeenCalled();
    lease.release();
  });
});
