import { AgentUpdateManagedGate } from '../src/agent-updates/managed-gate.js';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Conductor } from '../src/conductor/service.js';
import { digest, IntegrationPolicyService } from '../src/integrations/policy/service.js';
import { AgentNotificationCoordinator } from '../src/notifications.js';
import * as privateFiles from '../src/settings/files.js';
import { adhocScratchPlace } from '../src/places/places.js';
import { codexConductorHolderRef, CodexConductorProviderUnavailable, type CodexConductorHolderRef,
  type CodexConductorProviderStart, type CodexConductorRetirement, type CodexConductorRoleProvider } from '../src/transports/codex-conductor-provider-contract.js';
import { holderProcesses, StructuredAgents, type ConductorHolderRetirement, type HolderWindows, type StructuredProcesses, type StructuredRecord } from '../src/transports/structured-agents.js';
import type { StructuredConnection, StructuredEvent } from '../src/transports/structured.js';

const cleanup: Array<() => Promise<void>> = [];
const model = { model: 'fixture-model', effort: 'medium' };
const protectedLaunch = { sandboxed: true, role: 'conductor' as const };
const bootId = '11111111-1111-1111-1111-111111111111';

// remove only directories created by the individual fixture
afterEach(async () => { for (const remove of cleanup.splice(0).reverse()) await remove(); });

// apply the actual strict role selector to a synthetic, intentionally non-authoritative native identity
function holder(input: CodexConductorProviderStart, number: number): CodexConductorHolderRef {
  const id = number.toString(16).padStart(32, '0');
  const base = `/tmp/rac-provider-fixture/${id}`;
  return { schema: 'rac-codex-conductor-holder-ref/v1', agentId: input.scope.agentId, placeId: input.scope.placeId,
    attemptId: input.scope.intent.attemptId, holderId: `holder-${number}`, generation: `generation-${number}`,
    allocation: { id, path: base, device: '1', inode: String(200 + number), uid: 1000 },
    endpoint: { path: `${base}/holder/controller.sock`, device: '1', inode: String(300 + number) },
    host: { pid: 10_000 + number, startTime: '2000', bootId }, native: { pid: 20_000 + number, startTime: '3000', bootId },
    descriptorSha256: 'a'.repeat(64), evidenceSha256: 'b'.repeat(64), selectionSha256: 'c'.repeat(64), read: 0 };
}

// model a trusted provider selector without borrowing production authority
function retirement(ref: CodexConductorHolderRef, idle = false): CodexConductorRetirement {
  return { schema: 'rac-codex-conductor-retirement/v1', agentId: ref.agentId, placeId: ref.placeId,
    holderId: ref.holderId, generation: ref.generation, attemptId: ref.attemptId,
    descriptorSha256: ref.descriptorSha256, receiptSha256: 'd'.repeat(64),
    ...(idle ? { idle: { headRevision: 7, frontier: 23 } } : {}) };
}

// emit only the selected role conversation, bounded synthetic history and model
function selection(emit: (event: StructuredEvent) => void, conversation: string): void {
  emit({ type: 'conversation', id: conversation });
  emit({ type: 'history', conversationId: conversation, items: [] });
  emit({ type: 'model', current: model });
}

// stub the downstream native protocol without replacing protected record persistence
function connection(access = true): StructuredConnection {
  return { deliver: vi.fn(async () => 'started' as const), newConversation: vi.fn(async () => false), renameConversation: async () => true,
    compact: async () => undefined, models: async () => [], setModel: async () => false, steer: async () => false,
    cancel: async () => [], answer: async () => false, close: vi.fn(), consoleAccess: vi.fn(async () => access) };
}

// model one trusted-provider interface, with all authority paths artifact-free and local
async function fixture(nativeDefault = false) {
  const root = await mkdtemp('/tmp/rac-protected-provider-test-');
  const controllers: StructuredAgents[] = [];
  // drain deferred cursor checkpoints and record writes before removing their directory
  cleanup.push(async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
    // each simulated console owns its own pending persistence queue
    for (const agents of controllers) await agents.saved();
    await rm(root, { recursive: true, force: true });
  });
  const place = adhocScratchPlace(root);
  const configuredModel = nativeDefault ? { model: model.model } : model;
  const file = join(root, 'owners.json');
  const thread = new Map<string, string>();
  const cursors = new Map<string, number>();
  const cursorReads = new Map<string, ReturnType<typeof vi.fn<() => number>>>();
  const steps: string[] = [];
  const connections: StructuredConnection[] = [];
  let receive: ((event: StructuredEvent) => void) | undefined;
  let startMode: 'ready' | 'unknown-return' | 'missing-stage' | 'changed-holder' | 'no-access' | 'wrong-report' = 'ready';
  let recoveryMode: 'same-live' | 'unknown' | 'retired' = 'same-live';
  let mayRetire = true;
  let sandboxChangeReady = true;
  let attachMismatch = false;
  let attachActive: boolean | undefined;
  let round = 0;

  // read the real fsynced structured-agent record rather than staged memory
  async function saved(): Promise<StructuredRecord[]> { return JSON.parse(await readFile(file, 'utf8')) as StructuredRecord[]; }

  const provider = {
    // first contact for a new attempt requires a persisted selector even though no native process exists
    recover: vi.fn<CodexConductorRoleProvider['recover']>(async (scope, retirement) => {
      steps.push(`recover:${scope.holder === undefined ? 'unbound' : scope.holder.generation}`);
      expect(scope.current()).toBe(true);
      const retained = (await saved()).find(row => row.id === scope.agentId);
      expect(retained?.codexConductorIntent?.attemptId).toBe(scope.intent?.attemptId);
      // terminal recovery must receive the same selector that reached durable storage
      if (retirement !== undefined) expect(retained?.conductorRetirement).toEqual(retirement);
      // uncertainty is never inferred away from an absent holder parameter
      if (recoveryMode === 'unknown') return { state: 'unknown' };
      if (scope.holder === undefined && scope.intent !== undefined && scope.intent.binding === undefined) return { state: 'no-effect', attemptId: scope.intent.attemptId };
      if (scope.holder === undefined) return { state: 'unknown' };
      const conversation = thread.get(scope.holder.generation)!;
      return recoveryMode === 'retired' ? { state: 'retired', holder: scope.holder, conversation } : { state: 'same-live', holder: scope.holder, conversation };
    }),
    // test both durable callbacks and early report delivery before starting a fake protocol
    start: vi.fn<CodexConductorRoleProvider['start']>(async (input, emit) => {
      const ref = holder(input, ++round);
      steps.push(`start:${ref.generation}`);
      expect((await saved()).find(row => row.id === ref.agentId)?.codexConductorIntent).toEqual(input.scope.intent);
      expect(await input.stageHolder(ref, model)).toBe(false);
      const binding = { holderId: ref.holderId, generation: ref.generation, allocationId: ref.allocation.id, descriptorSha256: ref.descriptorSha256 };
      expect(await input.bindIntent(binding)).toBe(true);
      expect((await saved()).find(row => row.id === ref.agentId)?.codexConductorIntent?.binding).toEqual(binding);
      expect(await input.bindIntent({ ...binding, generation: 'crossed' })).toBe(false);
      // qualified model defaults cannot cross the requested model or an explicit effort
      expect(await input.stageHolder(ref, { ...model, model: 'other-model' })).toBe(false);
      if (input.model.effort !== undefined) expect(await input.stageHolder(ref, { ...model, effort: 'high' })).toBe(false);
      // an early startup observation must not publish live access before durable adoption
      emit({ type: 'report', report: { loaded: true, nonce: startMode === 'wrong-report' ? 'wrong' : input.nonce, sandbox: { engaged: true }, version: '1.2.3' } });
      expect(await input.stageHolder({ ...ref, placeId: 'other-place' }, model)).toBe(false);
      // deliberately withhold or return the staged holder to exercise distinct crash boundaries
      if (startMode !== 'missing-stage') {
        expect(await input.stageHolder(ref, model)).toBe(true);
        expect((await saved()).find(row => row.id === ref.agentId)?.holder).toEqual(ref);
      }
      if (startMode === 'unknown-return') return undefined;
      receive = emit;
      const selected = input.scope.intent.selection;
      const conversation = selected.kind === 'resume' ? selected.threadId : `thread-${round}`;
      thread.set(ref.generation, conversation);
      selection(emit, conversation);
      const client = connection(startMode !== 'no-access');
      connections.push(client);
      cursors.set(ref.generation, 7);
      const cursor = vi.fn(() => cursors.get(ref.generation)!);
      cursorReads.set(ref.generation, cursor);
      return { holder: startMode === 'changed-holder' ? { ...ref, native: { ...ref.native, pid: 21654 } } : ref, connection: client, cursor };
    }),
    // recover the exact pending question without giving it an answer or opening a new writer
    attach: vi.fn<CodexConductorRoleProvider['attach']>(async (input, emit) => {
      const ref = input.scope.holder;
      receive = emit;
      selection(emit, input.scope.conversation);
      // explicit history restores activity without inventing a new turn or question
      if (attachActive !== undefined) emit({ type: 'history', conversationId: input.scope.conversation, activePrompt: attachActive,
        items: [{ id: 'restored-prompt', kind: 'message', role: 'user', text: 'synthetic retained prompt' },
          ...(attachActive ? [] : [{ id: 'restored-settled', kind: 'settled' as const, outcome: 'done' as const }])] });
      else emit({ type: 'question', question: { id: 'native-question', text: 'Synthetic open question', field: { kind: 'text', multiline: false } } });
      const client = connection();
      connections.push(client);
      return { connection: client, holder: attachMismatch ? { ...ref, native: { ...ref.native, startTime: '4000' } } : ref };
    }),
    // scope inspection has no lifecycle authority and defaults to unknown
    inspectUpdateScope: vi.fn<NonNullable<CodexConductorRoleProvider['inspectUpdateScope']>>(async () => 'unknown'),
    status: vi.fn<CodexConductorRoleProvider['status']>(async () => recoveryMode === 'same-live' ? 'active' : recoveryMode),
    // explicit live restart qualification is distinct from detached reconnect
    prepareLiveRestart: vi.fn<NonNullable<CodexConductorRoleProvider['prepareLiveRestart']>>(async () => true),
    prepareHeldRestart: vi.fn<NonNullable<CodexConductorRoleProvider['prepareHeldRestart']>>(async () => false),
    prepareReconnectRestart: vi.fn<NonNullable<CodexConductorRoleProvider['prepareReconnectRestart']>>(async () => false),
    refreshReconnectRetirement: vi.fn<NonNullable<CodexConductorRoleProvider['refreshReconnectRetirement']>>(async () => false),
    // keep mode preflight independent of exact physical retirement
    prepareSandboxChange: vi.fn<NonNullable<CodexConductorRoleProvider['prepareSandboxChange']>>(async (ref, scope) => {
      expect(scope.current()).toBe(true);
      return sandboxChangeReady && ref !== undefined ? scope.intent?.binding : undefined;
    }),
    prepareRetirement: vi.fn<CodexConductorRoleProvider['prepareRetirement']>(async ref => retirement(ref)),
    settleClosedHolder: vi.fn<NonNullable<CodexConductorRoleProvider['settleClosedHolder']>>(async () => false),
    // verify revocation and retry identity reached durable storage before acknowledging physical retirement
    retire: vi.fn<CodexConductorRoleProvider['retire']>(async (ref, proof, scope) => {
      steps.push(`retire:${ref.generation}`);
      expect(scope.current()).toBe(true);
      expect((await saved()).find(row => row.id === ref.agentId)).toMatchObject({ lifecycle: 'failed', conductorRetirement: proof });
      return mayRetire;
    }),
    locateConversation: vi.fn<CodexConductorRoleProvider['locateConversation']>(async (scope, conversation) => scope.current()
      && [...thread.values()].includes(conversation)),
  } satisfies CodexConductorRoleProvider;
  const processes: StructuredProcesses = {
    codexConductor: provider,
    start: vi.fn(async (input, events) => {
      events({ type: 'report', report: { loaded: true, nonce: input.nonce, sandbox: { engaged: input.sandboxed }, version: '1.2.3' } });
      return { connection: connection(), holder: { agentId: input.id, pane: '%1', socket: '/tmp/ordinary-fixture' } };
    }),
    attach: vi.fn(async () => undefined), stop: vi.fn(async () => undefined), stderr: vi.fn(async () => undefined),
    holderRunning: vi.fn(async () => false), admitNative: vi.fn(async () => undefined), conversationEnvironment: vi.fn(() => ({})),
  };

  // simulate RAC restart without invoking any external tmux session or real credentials
  function console(withProvider = true) {
    // allow real fsyncs under parallel test load without slowing the intentional report timeout
    const reportTimeoutMs = startMode === 'wrong-report' ? 30 : 1000;
    const agents = new StructuredAgents({ ...processes, ...(withProvider ? {} : { codexConductor: undefined }) },
      { file, reportTimeoutMs, allowedModels: () => [configuredModel] });
    controllers.push(agents);
    agents.usePlaces(async id => id === place.id ? place : undefined);
    agents.useConductor({ endpoint: 'http://invalid-fixture/mcp', model: configuredModel, scriptDeadlineMs: 60_000 });
    return agents;
  }
  return { file, place, provider, processes, steps, connections, thread, saved, console, cursors, cursorReads,
    signal: (event: StructuredEvent) => receive!(event),
    startMode: (mode: typeof startMode) => { startMode = mode; },
    recoveryMode: (mode: typeof recoveryMode) => { recoveryMode = mode; },
    allowRetire: (value: boolean) => { mayRetire = value; },
    allowSandboxChange: (value: boolean) => { sandboxChangeReady = value; },
    attachMismatch: () => { attachMismatch = true; },
    // vary only the independently recovered native history baseline
    attachActivity: (active: boolean) => { attachActive = active; } };
}

// verify protected requests never queued a legacy process, admission or profile action
function noLegacy(processes: StructuredProcesses): void {
  expect(processes.start).not.toHaveBeenCalled();
  expect(processes.attach).not.toHaveBeenCalled();
  expect(processes.stop).not.toHaveBeenCalled();
  expect(processes.admitNative).not.toHaveBeenCalled();
  expect(processes.conversationEnvironment).not.toHaveBeenCalled();
  expect(processes.holderRunning).not.toHaveBeenCalled();
}

// share the exact held owner setup without merging distinct recovery scenarios
async function disconnectedConductor() {
  const f = await fixture();
  const agents = f.console();
  const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
  const connected = (await agents.agent(id))!;
  f.recoveryMode('unknown');
  f.signal({ type: 'exited' });
  await vi.waitFor(async () => expect(await agents.agent(id)).toMatchObject({ structured: { nativeHolderReconnect: true } }));
  return { f, agents, id, connected };
}

describe('protected codex conductor provider routing', () => {
  // only current provider evidence can exclude a protected private holder
  it.each([true, false])('observes disjoint update scope without role lifecycle effects (sandbox=%s)', async sandboxed => {
    const f = await fixture();
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', { ...protectedLaunch, sandboxed }))!;
    const packageRoots = ['/tools/lib/node_modules/@openai/codex'];
    const roots = packageRoots.map(path => createHash('sha256').update(path).digest('hex'));
    const footprint = { roots, packageRoots };
    const before = { start: f.provider.start.mock.calls.length, recover: f.provider.recover.mock.calls.length };
    f.provider.inspectUpdateScope.mockResolvedValue('disjoint');
    expect(await agents.automationIdentity(id, 'codex', footprint)).toMatchObject({
      versionKind: 'codex', connected: true, disjointFrom: roots, recoveryProcessKey: (await agents.agent(id))?.recoveryProcessKey
    });
    expect(f.provider.inspectUpdateScope).toHaveBeenCalledWith(expect.objectContaining({ agentId: id }), expect.objectContaining({
      current: expect.any(Function), sandboxed
    }), packageRoots);
    expect(f.provider.start).toHaveBeenCalledTimes(before.start);
    expect(f.provider.recover).toHaveBeenCalledTimes(before.recover);
    expect(f.provider.attach).not.toHaveBeenCalled();
    expect(f.provider.retire).not.toHaveBeenCalled();
    expect(f.provider.prepareRetirement).not.toHaveBeenCalled();
    f.provider.inspectUpdateScope.mockResolvedValue('overlapping');
    expect(await agents.automationIdentity(id, 'codex', footprint)).toBeUndefined();
    f.provider.inspectUpdateScope.mockResolvedValue('unknown');
    expect(await agents.automationIdentity(id, 'codex', footprint)).toBeUndefined();
    f.provider.inspectUpdateScope.mockRejectedValue(new Error('unavailable'));
    expect(await agents.automationIdentity(id, 'codex', footprint)).toBeUndefined();
    f.provider.inspectUpdateScope.mockClear();
    expect(await agents.automationIdentity(id, 'codex', { ...footprint, roots: ['unbound'] })).toBeUndefined();
    expect(f.provider.inspectUpdateScope).not.toHaveBeenCalled();
    noLegacy(f.processes);
  });

  // the old private scope cannot authorize a prospective replacement
  it('fences sandbox cutover and restart before protected retirement during a host update', async () => {
    const f = await fixture();
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
    const gate = new AgentUpdateManagedGate();
    const current = (await agents.agent(id))!;
    gate.exclude(current, ['host-codex']);
    agents.useUpdateGate(gate);
    const reservation = gate.reserve(['codex', 'omx'], ['host-codex'])!;
    expect(await agents.setConductorSandbox(id, false)).toBe(false);
    expect(await agents.restart(id, { requireConversation: true })).toBe(false);
    const recoveries = f.provider.recover.mock.calls.length;
    expect(await agents.reconnectHolder(id, current.recoveryProcessKey!)).toBe(false);
    expect(f.provider.recover).toHaveBeenCalledTimes(recoveries);
    expect(f.provider.prepareSandboxChange).not.toHaveBeenCalled();
    expect(f.provider.prepareRetirement).not.toHaveBeenCalled();
    expect(f.provider.retire).not.toHaveBeenCalled();
    expect((await agents.agent(id))?.structured?.lifecycle).toBe('live');
    reservation.release();
  });

  // inspection deadlines and late replies cannot grant an exclusion
  it('bounds unavailable inspection and rejects evidence after holder exit', async () => {
    const f = await fixture();
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
    const packageRoots = ['/tools/lib/node_modules/@openai/codex'];
    const footprint = { packageRoots, roots: packageRoots.map(path => createHash('sha256').update(path).digest('hex')) };
    let finish!: (value: 'disjoint') => void;
    f.provider.inspectUpdateScope.mockImplementation(async () => await new Promise(resolve => { finish = resolve; }));
    vi.useFakeTimers();
    try {
      const pending = agents.automationIdentity(id, 'codex', footprint);
      await vi.advanceTimersByTimeAsync(3_001);
      expect(await pending).toBeUndefined();
      finish('disjoint');
    } finally { vi.useRealTimers(); }
    const changed = agents.automationIdentity(id, 'codex', footprint);
    await vi.waitFor(() => expect(f.provider.inspectUpdateScope).toHaveBeenCalledTimes(2));
    f.signal({ type: 'exited' });
    finish('disjoint');
    expect(await changed).toBeUndefined();
    expect(f.provider.retire).not.toHaveBeenCalled();
  });

  // a replay checkpoint changes only the cursor and cannot revoke physical scope
  it('keeps exact holder evidence current across an idle cursor checkpoint', async () => {
    const f = await fixture();
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
    const packageRoots = ['/tools/lib/node_modules/@openai/codex'];
    const footprint = { packageRoots, roots: packageRoots.map(path => createHash('sha256').update(path).digest('hex')) };
    f.provider.inspectUpdateScope.mockImplementation(async (_holder, scope) => {
      f.cursors.set('generation-1', 19);
      f.signal({ type: 'turn', turn: { type: 'started' } });
      f.signal({ type: 'turn', turn: { type: 'settled', message: 'done' } });
      await agents.saved();
      expect(scope.current()).toBe(true);
      return 'disjoint';
    });
    expect(await agents.automationIdentity(id, 'codex', footprint)).toMatchObject({ disjointFrom: footprint.roots });
    expect((await f.saved())[0]?.holder?.read).toBe(19);
  });

  // a disconnected owner cannot reuse a prior update exclusion
  it('requires fresh provider proof after console reattachment', async () => {
    const f = await fixture();
    const first = f.console();
    const id = (await first.launch(f.place, 'codex', protectedLaunch))!;
    const packageRoots = ['/tools/lib/node_modules/@openai/codex'];
    const footprint = { packageRoots, roots: packageRoots.map(path => createHash('sha256').update(path).digest('hex')) };
    f.provider.inspectUpdateScope.mockResolvedValue('disjoint');
    expect(await first.automationIdentity(id, 'codex', footprint)).toMatchObject({ disjointFrom: footprint.roots });
    const restored = f.console();
    f.provider.inspectUpdateScope.mockClear();
    expect(await restored.automationIdentity(id, 'codex', footprint)).toBeUndefined();
    expect(f.provider.inspectUpdateScope).not.toHaveBeenCalled();
    await restored.reattach();
    expect(await restored.automationIdentity(id, 'codex', footprint)).toMatchObject({ disjointFrom: footprint.roots });
    expect(f.provider.inspectUpdateScope).toHaveBeenCalledOnce();
    expect((await restored.agent(id))?.question?.id).toBe('native-question');
  });

  // failed candidate qualification must leave the attached predecessor unchanged
  it('preflights a live replacement before taking away the original writer', async () => {
    const f = await fixture();
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
    f.provider.prepareLiveRestart.mockResolvedValue(false);
    expect(await agents.restart(id, { requireConversation: true })).toBe(false);
    expect(f.provider.prepareLiveRestart).toHaveBeenCalledWith(expect.objectContaining({ agentId: id }), expect.objectContaining({ conversation: 'thread-1' }));
    expect(f.provider.prepareRetirement).not.toHaveBeenCalled();
    expect(f.provider.retire).not.toHaveBeenCalled();
    expect(f.provider.start).toHaveBeenCalledOnce();
    expect(f.connections[0]?.close).not.toHaveBeenCalled();
    expect((await agents.agent(id))?.structured?.lifecycle).toBe('live');
    // even a settled intervening turn invalidates the earlier quiet source cut
    f.provider.prepareLiveRestart.mockImplementation(async (_holder, scope) => {
      f.signal({ type: 'turn', turn: { type: 'started' } });
      f.signal({ type: 'turn', turn: { type: 'settled', message: 'new completed turn' } });
      expect(scope.current()).toBe(false);
      return true;
    });
    expect(await agents.restart(id, { requireConversation: true })).toBe(false);
    expect(f.provider.retire).not.toHaveBeenCalled();
    f.provider.prepareLiveRestart.mockImplementation(async (_holder, scope) => {
      f.signal({ type: 'question', question: { id: 'during-preflight', text: 'choose', field: { kind: 'text', multiline: false } } });
      expect(scope.current()).toBe(false);
      return true;
    });
    expect(await agents.restart(id, { requireConversation: true })).toBe(false);
    expect(f.provider.retire).not.toHaveBeenCalled();
    expect((await agents.agent(id))?.question?.id).toBe('during-preflight');
    noLegacy(f.processes);
  });

  // retirement qualification has its own asynchronous question race after preflight
  it('keeps a question that arrives while preparing exact live retirement', async () => {
    const f = await fixture();
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
    const prepare = f.provider.prepareRetirement.getMockImplementation()!;
    f.provider.prepareRetirement.mockImplementation(async (...args) => {
      const proof = await prepare(...args);
      f.signal({ type: 'question', question: { id: 'during-retirement', text: 'choose', field: { kind: 'text', multiline: false } } });
      return proof;
    });
    expect(await agents.restart(id, { requireConversation: true })).toBe(false);
    expect(f.provider.prepareLiveRestart).toHaveBeenCalledOnce();
    expect(f.provider.retire).not.toHaveBeenCalled();
    expect((await agents.agent(id))?.question?.id).toBe('during-retirement');
    expect((await f.saved())[0]?.conductorRetirement).toBeUndefined();
  });

  // the saved mode operation resumes on its original source after a positively unadmitted candidate retires
  it('retries an unadmitted mode boot across a console restart without changing its original handoff', async () => {
    const f = await fixture();
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
    const [original] = await f.saved();
    f.startMode('unknown-return');
    expect(await agents.setConductorSandbox(id, false)).toBe(false);
    const [pending] = await f.saved();
    expect(pending).toMatchObject({ id, sandboxed: false, conversationId: 'thread-1', lifecycle: 'failed',
      conductorSandboxTransition: { conversation: 'thread-1', source: original?.codexConductorIntent?.binding } });
    f.startMode('ready');
    f.recoveryMode('unknown');
    const restarted = f.console();
    await restarted.reattach();
    expect(await restarted.restart(id)).toBe(false);
    expect(f.provider.start).toHaveBeenCalledTimes(2);
    expect(f.provider.retire).toHaveBeenCalledOnce();

    // a positive provider gate alone is insufficient if the exact candidate has not proved terminal
    f.provider.prepareReconnectRestart.mockImplementation(async (ref, scope) => retirement(ref, scope.sandboxTransition === undefined));
    f.allowRetire(false);
    expect(await restarted.restart(id)).toBe(false);
    const [terminalPending] = await f.saved();
    expect(terminalPending).toMatchObject({ holder: pending?.holder, conductorRetirement: expect.any(Object),
      conductorSandboxTransition: pending?.conductorSandboxTransition });
    expect(f.provider.start).toHaveBeenCalledTimes(2);

    // the following console proves the same terminal operation before allocating a new holder
    const retry = f.console();
    await retry.reattach();
    expect((await f.saved())[0]?.conductorRetirement).toEqual(terminalPending?.conductorRetirement);
    f.allowRetire(true);
    const retire = f.provider.retire.getMockImplementation()!;
    f.provider.retire.mockImplementationOnce(async (...args) => {
      const proved = await retire(...args);
      if (proved) f.recoveryMode('same-live');
      return proved;
    });
    expect(await retry.restart(id)).toBe(true);
    expect(f.provider.retire.mock.calls.at(-1)?.slice(0, 2)).toEqual([pending?.holder, terminalPending?.conductorRetirement]);
    expect(f.provider.start.mock.calls[2]?.[0].scope).toMatchObject({ agentId: id, sandboxed: false,
      intent: { selection: { kind: 'resume', threadId: 'thread-1' } }, sandboxTransition: pending?.conductorSandboxTransition });
    expect((await f.saved())[0]).toMatchObject({ id, sandboxed: false, lifecycle: 'live', conversationId: 'thread-1', processGeneration: (pending?.processGeneration ?? 0) + 1 });
    expect((await f.saved())[0]?.conductorSandboxTransition).toBeUndefined();
    for (const client of f.connections) expect(client.deliver).not.toHaveBeenCalled();
    noLegacy(f.processes);
  });

  // automatic recovery keeps the authorized transition retry reachable across deploys
  it.each([false, true])('automatically completes the retained mode handoff (terminal=%s)', async terminal => {
    const f = await fixture();
    const first = f.console();
    const id = (await first.launch(f.place, 'codex', protectedLaunch))!;
    f.startMode('unknown-return');
    expect(await first.setConductorSandbox(id, false)).toBe(false);
    const pending = (await f.saved())[0]!;
    f.startMode('ready');
    f.recoveryMode('unknown');
    // retain an already requested terminal operation as a separate retry boundary
    if (terminal) {
      f.provider.prepareReconnectRestart.mockImplementation(async (ref, scope) => retirement(ref, scope.sandboxTransition === undefined));
      f.allowRetire(false);
      expect(await first.restart(id)).toBe(false);
    }
    const agents = f.console();
    await agents.reattach();
    const conductor = new Conductor({ kind: 'codex', projectId: f.place.projectId, sandbox: false } as never,
      agents, f.place.id, async () => f.place, vi.fn(), async () => '');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await conductor.start();
      expect(f.provider.start).toHaveBeenCalledTimes(2);
      expect((await f.saved())[0]?.conductorSandboxTransition).toEqual(pending.conductorSandboxTransition);
      f.provider.prepareReconnectRestart.mockImplementation(async (ref, scope) => retirement(ref, scope.sandboxTransition === undefined));
      f.allowRetire(true);
      const retire = f.provider.retire.getMockImplementation()!;
      // only positive retirement permits the retained source to start another candidate
      f.provider.retire.mockImplementation(async (...args) => {
        const retired = await retire(...args);
        if (retired) f.recoveryMode('same-live');
        return retired;
      });
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(async () => expect(await agents.agent(id)).toMatchObject({
        conversationId: 'thread-1', structured: { lifecycle: 'live' }
      }));
      await agents.saved();
      expect(f.provider.start).toHaveBeenCalledTimes(3);
      expect((await f.saved())[0]?.conductorSandboxTransition).toBeUndefined();
      // mode recovery never delivers the interrupted prompt again
      for (const client of f.connections) expect(client.deliver).not.toHaveBeenCalled();
      noLegacy(f.processes);
    } finally {
      await conductor.stop();
      vi.useRealTimers();
    }
  });

  // withdrawal never needs a second write to preserve the original mode handoff
  it('retains the mode handoff when withdrawal and storage failure prevent adoption', async () => {
    const f = await fixture();
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
    f.startMode('no-access');
    expect(await agents.setConductorSandbox(id, false)).toBe(false);
    await agents.saved();
    const before = (await f.saved())[0]!;
    f.startMode('ready');
    f.recoveryMode('same-live');
    f.attachActivity(true);
    f.provider.retire.mockClear();
    const write = privateFiles.writePrivate;
    let lost = false;
    // lose the transport after the held adoption record reaches disk
    const persist = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, value) => {
      // subsequent storage failures must not erase the retained handoff
      if (lost) throw new Error('fixture storage unavailable');
      await write(path, value);
      const row = path === f.file ? (JSON.parse(value) as StructuredRecord[]).find(candidate => candidate.id === id) : undefined;
      if (row !== undefined && f.provider.attach.mock.calls.length > 0 && vi.mocked(f.connections.at(-1)!.consoleAccess!).mock.calls.length > 0) {
        lost = true;
        f.signal({ type: 'exited' });
      }
    });
    const conductor = new Conductor({ kind: 'codex', projectId: f.place.projectId, sandbox: false } as never,
      agents, f.place.id, async () => f.place, vi.fn(), async () => '');
    try {
      await conductor.start();
      expect(lost).toBe(true);
      expect((await f.saved())[0]).toEqual(before);
      expect((await agents.agent(id))?.structured?.nativeHolderReconnect).toBe(true);
      expect(f.provider.retire).not.toHaveBeenCalled();
      expect(f.provider.start).toHaveBeenCalledTimes(2);
      const reloaded = f.console();
      expect((await reloaded.agent(id))?.structured?.lifecycle).toBe('failed');
    } finally {
      await conductor.stop();
      persist.mockRestore();
    }
  });

  // shutdown retains the exact unadopted successor instead of publishing a closed client
  it.each([false, true])('cancels a mode successor during its final custody write (native default=%s)', async nativeDefault => {
    const f = await fixture(nativeDefault);
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
    f.startMode('unknown-return');
    expect(await agents.setConductorSandbox(id, false)).toBe(false);
    const pending = (await f.saved())[0]!;
    f.startMode('ready');
    f.recoveryMode('unknown');
    f.provider.prepareReconnectRestart.mockImplementation(async (ref, scope) => retirement(ref, scope.sandboxTransition === undefined));
    const retire = f.provider.retire.getMockImplementation()!;
    // exact retirement makes one new successor eligible
    f.provider.retire.mockImplementation(async (...args) => {
      const retired = await retire(...args);
      if (retired) f.recoveryMode('same-live');
      return retired;
    });
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    let paused = false;
    const write = privateFiles.writePrivate;
    const connectionsBefore = f.connections.length;
    // block the new successor only after its console access was confirmed
    const persist = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, value) => {
      const row = path === f.file ? (JSON.parse(value) as StructuredRecord[]).find(candidate => candidate.id === id) : undefined;
      if (!paused && row !== undefined && f.connections.length > connectionsBefore && f.provider.start.mock.calls.length === 3
          && vi.mocked(f.connections.at(-1)!.consoleAccess!).mock.calls.length > 0) {
        paused = true;
        await barrier;
      }
      await write(path, value);
    });
    const conductor = new Conductor({ kind: 'codex', projectId: f.place.projectId, sandbox: false } as never,
      agents, f.place.id, async () => f.place, vi.fn(), async () => '');
    const startup = conductor.start();
    try {
      await vi.waitFor(() => expect(paused).toBe(true));
      const staged = (await f.saved())[0]!;
      expect(staged.holder).not.toEqual(pending.holder);
      const stopped = conductor.stop();
      release();
      await startup;
      await stopped;
      const retained = (await f.saved())[0]!;
      expect(retained).toMatchObject({ lifecycle: 'failed', holder: staged.holder, codexConductorIntent: staged.codexConductorIntent,
        conductorSandboxTransition: pending.conductorSandboxTransition, processGeneration: (pending.processGeneration ?? 0) + 1, model });
      expect(retained.holder?.read).toBe(0);
      expect(f.connections.at(-1)?.close).toHaveBeenCalledOnce();
      expect((await agents.agent(id))?.structured?.nativeHolderReconnect).toBe(true);
      expect(f.provider.start).toHaveBeenCalledTimes(3);
      persist.mockRestore();
      const restarted = f.console();
      await restarted.reattach();
      expect(await restarted.agent(id)).toMatchObject({ conversationId: 'thread-1', structured: { lifecycle: 'live' } });
      expect((await f.saved())[0]).toMatchObject({ holder: retained.holder, processGeneration: retained.processGeneration, model });
      expect(f.provider.attach).toHaveBeenLastCalledWith(expect.objectContaining({ model }), expect.any(Function));
      expect(await restarted.restartAtGeneration(id, pending.processGeneration ?? 0)).toBe('target_changed');
      expect(f.provider.start).toHaveBeenCalledTimes(3);
    } finally {
      release();
      await startup;
      await conductor.stop();
      persist.mockRestore();
    }
  });

  // policy claims remain uncertain at staging and settle only after exact adoption
  it('reconciles an interrupted restart claim once after same-holder recovery', async () => {
    const f = await fixture();
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
    const policyFile = join(f.place.home, 'policy.json');
    let policy = new IntegrationPolicyService(policyFile);
    const claim = await policy.claimLifecycleCommand('owner', 'restart_agent', 'request-recover', digest('restart'),
      { targetAgentId: id, operation: 'restart', expectedGeneration: 1 });
    if (claim.command === undefined) throw new Error('fixture claim unavailable');
    const commandId = claim.command.id;
    await policy.beginLifecycleCommand(commandId, 1);
    const start = f.provider.start.getMockImplementation()!;
    f.startMode('no-access');
    // inspect the production reconciliation path before the successor initializes
    f.provider.start.mockImplementationOnce(async (input, emit) => await start({ ...input,
      stageHolder: async (holder, qualified) => {
        const staged = await input.stageHolder(holder, qualified);
        if (staged) {
          expect(await agents.lifecycleCommandMarker(id)).toMatchObject({ commandId, expectedGeneration: 1, startupAttemptId: input.scope.intent.attemptId });
          expect((await agents.lifecycleCommandMarker(id))?.effectGeneration).toBeUndefined();
          policy = new IntegrationPolicyService(policyFile);
          await policy.recoverUnknownOutcomes();
          await policy.reconcileLifecycleCommands(target => agents.processGeneration(target), target => agents.lifecycleCommandMarker(target));
          expect(await policy.lifecycleCommand('owner', commandId)).toMatchObject({ state: 'unknown' });
        }
        return staged;
      }
    }, emit));
    expect(await agents.restartAtGeneration(id, 1, commandId)).toBe('unknown');
    expect(await policy.claimLifecycleCommand('owner', 'restart_agent', 'request-recover', digest('restart'),
      { targetAgentId: id, operation: 'restart', expectedGeneration: 1 })).toMatchObject({ kind: 'replay', state: 'unknown_outcome' });
    expect((await policy.beginLifecycleCommand(commandId, 1))?.state).toBe('unknown');
    const second = f.console();
    second.useLifecycleCommandRecovery(async () => await policy.reconcileLifecycleCommands(
      target => second.processGeneration(target), target => second.lifecycleCommandMarker(target), true));
    f.startMode('ready');
    await second.reattach();
    expect(await second.agent(id)).toMatchObject({ structured: { lifecycle: 'live' } });
    expect((await f.saved())[0]).toMatchObject({ processGeneration: 2, lifecycleCommand: { commandId, expectedGeneration: 1, effectGeneration: 2 } });
    const completed = await policy.lifecycleCommand('owner', commandId);
    expect(completed).toMatchObject({ state: 'succeeded', currentGeneration: 2 });
    await policy.reconcileLifecycleCommands(target => second.processGeneration(target), target => second.lifecycleCommandMarker(target), true);
    expect(await policy.lifecycleCommand('owner', commandId)).toEqual(completed);
    expect(await policy.claimLifecycleCommand('owner', 'restart_agent', 'request-recover', digest('restart'),
      { targetAgentId: id, operation: 'restart', expectedGeneration: 1 })).toMatchObject({ kind: 'replay', state: 'completed' });
    expect(f.provider.start).toHaveBeenCalledTimes(2);
    expect(f.connections.at(-1)?.deliver).not.toHaveBeenCalled();
  });

  // neither initial adoption nor recovery may settle an unsynced completion receipt
  it('retries exact command completion after initial and recovered receipt writes fail', async () => {
    const f = await fixture();
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
    const policy = new IntegrationPolicyService(join(f.place.home, 'policy.json'));
    const claim = await policy.claimLifecycleCommand('owner', 'restart_agent', 'receipt-retry', digest('restart'),
      { targetAgentId: id, operation: 'restart', expectedGeneration: 1 });
    if (claim.command === undefined) throw new Error('fixture claim unavailable');
    const commandId = claim.command.id;
    await policy.beginLifecycleCommand(commandId, 1);
    const write = privateFiles.writePrivate;
    // custody and policy writes remain available while exact completion cannot reach disk
    const persist = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, value) => {
      const rows = path === f.file ? JSON.parse(value) as StructuredRecord[] : [];
      if (rows.some(row => row.lifecycleCommand?.commandId === commandId && row.lifecycleCommand.effectGeneration !== undefined)) {
        throw new Error('fixture completion checkpoint unavailable');
      }
      await write(path, value);
    });
    try {
      expect(await agents.restartAtGeneration(id, 1, commandId)).toBe('unknown');
      await policy.finishLifecycleCommand(commandId, 'unknown', 2);
      const staged = (await f.saved())[0]!;
      expect(staged.lifecycleCommand).toMatchObject({ commandId, expectedGeneration: 1 });
      expect(staged.lifecycleCommand?.effectGeneration).toBeUndefined();
      expect((await agents.lifecycleCommandMarker(id))?.effectGeneration).toBeUndefined();
      const second = f.console();
      const reconcile = vi.fn(async () => await policy.reconcileLifecycleCommands(
        target => second.processGeneration(target), target => second.lifecycleCommandMarker(target), true));
      second.useLifecycleCommandRecovery(reconcile);
      await second.reattach();
      expect(await second.agent(id)).toMatchObject({ structured: { lifecycle: 'failed', nativeHolderReconnect: true } });
      expect((await second.lifecycleCommandMarker(id))?.effectGeneration).toBeUndefined();
      expect((await f.saved())[0]?.lifecycleCommand?.effectGeneration).toBeUndefined();
      expect(await policy.lifecycleCommand('owner', commandId)).toMatchObject({ state: 'unknown' });
      expect(reconcile).not.toHaveBeenCalled();
      f.provider.prepareReconnectRestart.mockImplementation(async (ref, scope) => retirement(ref, scope.sandboxTransition === undefined));
      f.provider.prepareReconnectRestart.mockClear();
      f.provider.retire.mockClear();
      // a receipt failure must stop the browser reconnect before replacement qualification
      expect(await second.reconnectHolder(id, (await second.agent(id))!.recoveryProcessKey!)).toBe(false);
      expect(f.provider.prepareReconnectRestart).not.toHaveBeenCalled();
      expect(f.provider.retire).not.toHaveBeenCalled();
      persist.mockRestore();
      expect(await second.reconnectHolder(id, (await second.agent(id))!.recoveryProcessKey!)).toBe(true);
      expect(await second.agent(id)).toMatchObject({ structured: { lifecycle: 'live' } });
      expect((await f.saved())[0]).toMatchObject({ holder: staged.holder, processGeneration: 2,
        lifecycleCommand: { commandId, expectedGeneration: 1, effectGeneration: 2 } });
      expect(await policy.lifecycleCommand('owner', commandId)).toMatchObject({ state: 'succeeded' });
      expect(await policy.claimLifecycleCommand('owner', 'restart_agent', 'receipt-retry', digest('restart'),
        { targetAgentId: id, operation: 'restart', expectedGeneration: 1 })).toMatchObject({ kind: 'replay', state: 'completed' });
      expect(f.provider.start).toHaveBeenCalledTimes(2);
    } finally {
      persist.mockRestore();
    }
  });

  // a renamed receipt cannot become policy evidence until a later write confirms its sync
  it('confirms a reloaded completion receipt after a post-rename sync failure', async () => {
    const f = await fixture();
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
    const policy = new IntegrationPolicyService(join(f.place.home, 'policy.json'));
    const claim = await policy.claimLifecycleCommand('owner', 'restart_agent', 'rename-retry', digest('restart'),
      { targetAgentId: id, operation: 'restart', expectedGeneration: 1 });
    if (claim.command === undefined) throw new Error('fixture claim unavailable');
    const commandId = claim.command.id;
    await policy.beginLifecycleCommand(commandId, 1);
    const write = privateFiles.writePrivate;
    let renamed = false;
    // retain the published receipt while refusing its sync and every corrective owner write
    const persist = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, value) => {
      const rows = path === f.file ? JSON.parse(value) as StructuredRecord[] : [];
      if (!renamed && rows.some(row => row.lifecycleCommand?.commandId === commandId && row.lifecycleCommand.effectGeneration !== undefined)) {
        await write(path, value);
        renamed = true;
        throw new Error('fixture completion directory sync failed');
      }
      if (path === f.file && renamed) throw new Error('fixture owner sync unavailable');
      await write(path, value);
    });
    try {
      expect(await agents.restartAtGeneration(id, 1, commandId)).toBe('unknown');
      await policy.finishLifecycleCommand(commandId, 'unknown', 2);
      expect((await f.saved())[0]?.lifecycleCommand?.effectGeneration).toBe(2);
      const boot = f.console();
      await policy.reconcileLifecycleCommands(target => boot.processGeneration(target), target => boot.lifecycleCommandMarker(target));
      expect(await boot.lifecycleCommandMarker(id)).toMatchObject({ commandId, expectedGeneration: 1 });
      expect((await boot.lifecycleCommandMarker(id))?.effectGeneration).toBeUndefined();
      expect(await policy.lifecycleCommand('owner', commandId)).toMatchObject({ state: 'unknown' });
      // boot creates the held view while the verified custody write still cannot sync
      await boot.reattach();
      f.provider.prepareReconnectRestart.mockImplementation(async (ref, scope) => retirement(ref, scope.sandboxTransition === undefined));
      f.provider.prepareReconnectRestart.mockClear();
      f.provider.retire.mockClear();
      expect(await boot.reconnectHolder(id, (await boot.agent(id))!.recoveryProcessKey!)).toBe(false);
      expect(f.provider.prepareReconnectRestart).not.toHaveBeenCalled();
      expect(f.provider.retire).not.toHaveBeenCalled();
      expect((await boot.lifecycleCommandMarker(id))?.effectGeneration).toBeUndefined();
      expect((await f.saved())[0]?.conductorRetirement).toBeUndefined();
      persist.mockRestore();
      boot.useLifecycleCommandRecovery(async () => await policy.reconcileLifecycleCommands(
        target => boot.processGeneration(target), target => boot.lifecycleCommandMarker(target), true));
      expect(await boot.reconnectHolder(id, (await boot.agent(id))!.recoveryProcessKey!)).toBe(true);
      expect(await boot.agent(id)).toMatchObject({ structured: { lifecycle: 'live' } });
      expect(await boot.lifecycleCommandMarker(id)).toMatchObject({ commandId, effectGeneration: 2 });
      expect(await policy.lifecycleCommand('owner', commandId)).toMatchObject({ state: 'succeeded' });
      expect(f.provider.start).toHaveBeenCalledTimes(2);
    } finally {
      persist.mockRestore();
    }
  });

  // completed command evidence survives exact retirement even if policy settlement was interrupted
  it('confirms an ownerless retired completion without reconnecting or launching', async () => {
    const f = await fixture();
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
    const policy = new IntegrationPolicyService(join(f.place.home, 'policy.json'));
    const claim = await policy.claimLifecycleCommand('owner', 'restart_agent', 'retired-receipt', digest('restart'),
      { targetAgentId: id, operation: 'restart', expectedGeneration: 1 });
    if (claim.command === undefined) throw new Error('fixture claim unavailable');
    const commandId = claim.command.id;
    await policy.beginLifecycleCommand(commandId, 1);
    expect(await agents.restartAtGeneration(id, 1, commandId)).toBe('ok');
    expect(await agents.stop(id, 'fixture exact retirement')).toBe(true);
    await agents.saved();
    expect((await f.saved())[0]).toMatchObject({ processGeneration: 2, lifecycle: 'exited', lifecycleCommand: { effectGeneration: 2 } });
    expect((await f.saved())[0]?.codexConductorIntent).toBeUndefined();
    const boot = f.console();
    const persist = vi.spyOn(privateFiles, 'writePrivate').mockRejectedValue(new Error('fixture confirmation sync unavailable'));
    try {
      await policy.recoverUnknownOutcomes();
      await policy.reconcileLifecycleCommands(target => boot.processGeneration(target), target => boot.lifecycleCommandMarker(target));
      expect(await policy.lifecycleCommand('owner', commandId)).toMatchObject({ state: 'unknown' });
      persist.mockRestore();
      await policy.reconcileLifecycleCommands(target => boot.processGeneration(target), target => boot.lifecycleCommandMarker(target), true);
      expect(await policy.lifecycleCommand('owner', commandId)).toMatchObject({ state: 'succeeded' });
      expect(f.provider.attach).not.toHaveBeenCalled();
      expect(f.provider.start).toHaveBeenCalledTimes(2);
    } finally {
      persist.mockRestore();
    }
  });

  // every service-owned codex startup receives the shutdown lifetime
  it.each(['missing', 'exited', 'sandbox-change'] as const)('cancels a pending automatic startup (%s)', async scenario => {
    const f = await fixture();
    const agents = f.console();
    // provide a retained source for restart and mode-change paths
    if (scenario !== 'missing') {
      const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
      // a positively retired source permits ordinary same-thread restart
      if (scenario === 'exited') {
        f.recoveryMode('retired');
        f.signal({ type: 'exited' });
        await vi.waitFor(async () => expect((await agents.agent(id))?.structured?.lifecycle).toBe('exited'));
      }
    }
    let selectedSignal: AbortSignal | undefined;
    // the role-session regressions separately exercise an actual stalled native rpc
    f.provider.start.mockImplementationOnce(async input => {
      selectedSignal = input.signal;
      await new Promise<void>(resolve => input.signal?.addEventListener('abort', () => resolve(), { once: true }));
      return undefined;
    });
    const conductor = new Conductor({ kind: 'codex', projectId: f.place.projectId, sandbox: scenario !== 'sandbox-change' } as never,
      agents, f.place.id, async () => f.place, vi.fn(), async () => '', undefined, undefined, async () => true);
    const starting = conductor.start();
    try {
      await vi.waitFor(() => expect(selectedSignal).toBeInstanceOf(AbortSignal));
      await conductor.stop();
      await starting;
      expect(selectedSignal?.aborted).toBe(true);
      expect(f.processes.stop).not.toHaveBeenCalled();
    } finally {
      await conductor.stop();
      await starting;
    }
  });

  // a discarded startup claim cannot block a later independently created holder
  it('allows a new command on a later generation without crediting the retired startup', async () => {
    const f = await fixture();
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
    f.startMode('no-access');
    expect(await agents.restartAtGeneration(id, 1, 'old-command')).toBe('unknown');
    expect((await agents.lifecycleCommandMarker(id))?.effectGeneration).toBeUndefined();
    f.startMode('ready');
    f.recoveryMode('retired');
    const next = f.console();
    await next.reattach();
    expect(await next.restart(id)).toBe(true);
    expect(await next.processGeneration(id)).toBe(3);
    expect((await next.lifecycleCommandMarker(id))?.effectGeneration).toBeUndefined();
    f.recoveryMode('same-live');
    expect(await next.restartAtGeneration(id, 3, 'new-command')).toBe('ok');
    expect(await next.lifecycleCommandMarker(id)).toMatchObject({ commandId: 'new-command', expectedGeneration: 3, effectGeneration: 4 });
    expect(f.provider.start).toHaveBeenCalledTimes(4);
  });

  // the custody checkpoint suffices when every post-adoption write fails
  it('recovers the staged model and generation after all live checkpoints fail', async () => {
    const f = await fixture();
    const agents = f.console();
    const write = privateFiles.writePrivate;
    let custodyWritten = false;
    // retain only the last starting checkpoint while rejecting every later save
    const persist = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, value) => {
      if (custodyWritten) throw new Error('fixture live checkpoint unavailable');
      await write(path, value);
      const [row] = path === f.file ? JSON.parse(value) as StructuredRecord[] : [];
      if (row?.lifecycle === 'starting' && f.connections.length > 0
          && vi.mocked(f.connections.at(-1)!.consoleAccess!).mock.calls.length > 0) custodyWritten = true;
    });
    let id: string;
    try {
      id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
      expect(custodyWritten).toBe(true);
      await agents.saved();
      expect((await f.saved())[0]).toMatchObject({ lifecycle: 'starting', processGeneration: 1, model, holder: expect.any(Object) });
    } finally { persist.mockRestore(); }
    const second = f.console();
    await second.reattach();
    expect(await second.agent(id)).toMatchObject({ structured: { lifecycle: 'live' } });
    expect((await f.saved())[0]).toMatchObject({ lifecycle: 'live', processGeneration: 1, model });
    expect(f.provider.start).toHaveBeenCalledOnce();
  });

  // changing mode never falls through to ordinary Codex or changes the actor's history
  it.each([true, false])('changes sandbox mode on the exact retained thread (%s to the opposite mode)', async from => {
    const f = await fixture();
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', { ...protectedLaunch, sandboxed: from }))!;
    // settle the replay cursor before taking the unchanged-holder assertion baseline
    await agents.saved();
    const [initial] = await f.saved();
    f.allowSandboxChange(false);
    expect(await agents.setConductorSandbox(id, !from)).toBe(false);
    expect(f.provider.retire).not.toHaveBeenCalled();
    expect(f.connections[0]?.close).not.toHaveBeenCalled();
    expect((await f.saved())[0]).toMatchObject({ id, sandboxed: from, holder: initial?.holder === undefined ? undefined : { ...initial.holder, read: expect.any(Number) }, conversationId: 'thread-1' });

    // exact terminal proof must precede a second startup and cannot be inferred from its pending marker
    f.allowSandboxChange(true);
    f.allowRetire(false);
    expect(await agents.setConductorSandbox(id, !from)).toBe(false);
    expect(f.provider.start).toHaveBeenCalledOnce();
    expect((await f.saved())[0]).toMatchObject({ id, sandboxed: from, conductorRetirement: expect.any(Object) });

    // a new console can resume the exact persisted terminal attempt and policy handoff
    f.allowRetire(true);
    const restarted = f.console();
    await restarted.reattach();
    expect(await restarted.setConductorSandbox(id, !from)).toBe(true);
    expect(f.steps).toEqual(['recover:unbound', 'start:generation-1', 'retire:generation-1', 'retire:generation-1', 'recover:unbound', 'start:generation-2']);
    expect(f.provider.start.mock.calls[1]?.[0].scope).toMatchObject({ agentId: id, sandboxed: !from,
      intent: { selection: { kind: 'resume', threadId: 'thread-1' } },
      sandboxTransition: { from, to: !from, conversation: 'thread-1', source: initial?.codexConductorIntent?.binding } });
    expect((await f.saved())[0]).toMatchObject({ id, sandboxed: !from, lifecycle: 'live', conversationId: 'thread-1', processGeneration: 2 });
    expect((await f.saved())[0]?.conductorSandboxTransition).toBeUndefined();
    noLegacy(f.processes);
  });
  // ordinary codex and other conductors keep the existing adapter path
  it('refuses missing provider before legacy intent, history or admission and preserves ordinary launches', async () => {
    const f = await fixture();
    const agents = f.console(false);
    await expect(agents.launch(f.place, 'codex', protectedLaunch)).rejects.toBeInstanceOf(CodexConductorProviderUnavailable);
    noLegacy(f.processes);
    expect(await agents.agents()).toEqual([]);
    expect(await agents.launch(f.place, 'codex', { model })).toEqual(expect.any(String));
    expect(await agents.launch(f.place, 'pi', protectedLaunch)).toEqual(expect.any(String));
    expect(f.processes.start).toHaveBeenCalledTimes(2);
    expect(f.provider.start).not.toHaveBeenCalled();
    await agents.saved();
  });

  // direct legacy entry points cannot reinterpret either protected flag or holder marker
  it('blocks protected starts and attaches at the holderProcesses boundary itself', async () => {
    const f = await fixture();
    const windows = { openHolderWindow: vi.fn(), captureHolder: vi.fn(), holderRunning: vi.fn(), closeHolder: vi.fn() } satisfies HolderWindows;
    const processes = holderProcesses(windows, {}, undefined, undefined, undefined, undefined, f.provider);
    expect(processes.codexConductor).toBe(f.provider);
    await expect(processes.start({ id: 'fixture', kind: 'codex', place: f.place, nonce: 'n', ...protectedLaunch }, vi.fn())).rejects.toBeInstanceOf(CodexConductorProviderUnavailable);
    expect(await processes.attach({ agentId: 'fixture', pane: '%1', socket: '/tmp/foreign' }, 'codex', vi.fn(), { cwd: f.place.home, role: 'conductor' })).toBeUndefined();
    expect(windows.openHolderWindow).not.toHaveBeenCalled();
    expect(windows.holderRunning).not.toHaveBeenCalled();
  });

  // observe the exact staged generation and keep operator-only console access tokenless
  it('persists intent, physical receipt and selected generation before projecting a live role', async () => {
    const f = await fixture();
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
    await agents.saved();
    expect(f.steps).toEqual(['recover:unbound', 'start:generation-1']);
    expect((await f.saved())[0]).toMatchObject({ id, lifecycle: 'live', role: 'conductor', processGeneration: 1, conversationId: 'thread-1',
      holder: { schema: 'rac-codex-conductor-holder-ref/v1', read: 7 } });
    expect((await f.saved())[0]?.access).toBeUndefined();
    expect(f.connections[0]?.consoleAccess).toHaveBeenCalledWith();
    expect(await agents.holderWindow(id)).toBeUndefined();
    expect(await agents.workspaceIdentity(id)).toBeUndefined();
    noLegacy(f.processes);
  });

  // no live status or token is published from a missing or crossed physical generation
  it.each(['unknown-return', 'missing-stage', 'changed-holder', 'no-access'] as const)('holds protected startup on %s', async mode => {
    const f = await fixture();
    f.startMode(mode);
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
    const [record] = await f.saved();
    expect(record).toMatchObject({ id, lifecycle: 'failed', codexConductorIntent: { binding: { holderId: 'holder-1' } } });
    expect(record?.access).toBeUndefined();
    expect(await agents.deliver(id, 'do not dispatch')).toBe('busy');
    expect(await agents.launch(f.place, 'codex', protectedLaunch)).toBeUndefined();
    f.recoveryMode('unknown');
    expect(await agents.restart(id)).toBe(false);
    expect(f.provider.start).toHaveBeenCalledTimes(1);
    noLegacy(f.processes);
  });

  // ordinary worker reports supply neither protected readiness nor agent version evidence
  it('ignores ordinary reports while the protected provider proves readiness independently', async () => {
    const f = await fixture();
    f.startMode('wrong-report');
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
    expect((await f.saved())[0]).toMatchObject({ id, lifecycle: 'live' });
    expect((await f.saved())[0]?.version).toBeUndefined();
    expect(f.connections[0]?.consoleAccess).toHaveBeenCalledWith();
    noLegacy(f.processes);
  });

  // independent same-live proof restores pending operator questions without dispatch or replacement
  it('reattaches to the same persisted holder with its old turn frontier and pending question', async () => {
    const f = await fixture();
    const first = f.console();
    const id = (await first.launch(f.place, 'codex', protectedLaunch))!;
    await first.saved();
    const second = f.console();
    await second.reattach();
    expect(await second.agent(id)).toMatchObject({ conversationId: 'thread-1', structured: { role: 'conductor', lifecycle: 'live' }, question: { id: 'native-question' } });
    expect((await f.saved())[0]?.processGeneration).toBe(1);
    expect(f.provider.start).toHaveBeenCalledTimes(1);
    expect(f.provider.attach).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ scope: expect.objectContaining({ holder: expect.objectContaining({ read: 7 }) }) }), expect.any(Function));
    noLegacy(f.processes);
  });

  // replayed activity restores indicators without dispatching another prompt
  it.each([true, false])('restores protected working indicators from retained history (active=%s)', async active => {
    const f = await fixture();
    const first = f.console();
    const id = (await first.launch(f.place, 'codex', protectedLaunch))!;
    await first.saved();
    f.attachActivity(active);
    const second = f.console();
    await second.reattach();
    expect(await second.agent(id)).toMatchObject({ attention: active ? 'working' : 'finished',
      structured: { lifecycle: 'live', role: 'conductor' } });
    expect((await f.saved())[0]?.turnState).toBe(active ? 'working' : 'idle');
    expect((await f.saved())[0]?.processGeneration).toBe(1);
    expect(f.provider.start).toHaveBeenCalledTimes(1);
    expect(f.provider.attach).toHaveBeenCalledTimes(1);
    noLegacy(f.processes);
  });

  // drive the same terminal then microtask ordering as the protected role client
  it('persists the provider cursor after its terminal microtask and reattaches from it', async () => {
    const f = await fixture();
    const first = f.console();
    const id = (await first.launch(f.place, 'codex', protectedLaunch))!;
    f.signal({ type: 'turn', turn: { type: 'started' } });
    f.signal({ type: 'turn', turn: { type: 'settled', message: 'synthetic answer' } });
    expect(f.cursorReads.get('generation-1')?.mock.results.at(-1)?.value).toBe(7);
    queueMicrotask(() => f.cursors.set('generation-1', 9));
    await vi.waitFor(async () => expect((await f.saved())[0]).toMatchObject({ id, holder: { generation: 'generation-1', read: 9 } }));
    const restarted = f.console();
    await restarted.reattach();
    await restarted.saved();
    expect(f.provider.attach).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ scope: expect.objectContaining({
      holder: expect.objectContaining({ generation: 'generation-1', read: 9 }),
    }) }), expect.any(Function));
    noLegacy(f.processes);
  });

  // hold only the deferred tick to deterministically exercise a running successor or replaced holder
  it.each(['new-turn', 'replacement'] as const)('rejects the old terminal cursor after %s', async change => {
    const f = await fixture();
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
    vi.useFakeTimers({ toFake: ['setImmediate', 'clearImmediate'] });
    try {
      f.signal({ type: 'turn', turn: { type: 'started' } });
      f.signal({ type: 'turn', turn: { type: 'settled', message: 'synthetic answer' } });
      queueMicrotask(() => f.cursors.set('generation-1', 9));
      // change the exact recipient before releasing its stale callback
      if (change === 'replacement') {
        expect(await agents.newConversation(id)).toBe('ok');
        f.cursors.set('generation-2', 12);
      } else f.signal({ type: 'turn', turn: { type: 'started' } });
      const generation = change === 'replacement' ? 'generation-2' : 'generation-1';
      const reads = [...f.cursorReads.values()].map(cursor => cursor.mock.calls.length);
      await vi.advanceTimersByTimeAsync(0);
      expect([...f.cursorReads.values()].map(cursor => cursor.mock.calls.length)).toEqual(reads);
      await agents.saved();
      expect((await f.saved())[0]).toMatchObject({ holder: { generation, read: 7 } });
    } finally { vi.useRealTimers(); }
    noLegacy(f.processes);
  });

  // hard mismatch or absent proof preserves the old writer identity without reinterpreting it
  it('holds a changed reattach birth and a fresh intent with an unknown independent reservation', async () => {
    const f = await fixture();
    const first = f.console();
    const id = (await first.launch(f.place, 'codex', protectedLaunch))!;
    // drain the launch cursor before comparing immutable reattach identity
    await first.saved();
    const before = (await f.saved())[0]?.holder;
    f.attachMismatch();
    const second = f.console();
    await second.reattach();
    expect(await second.agent(id)).toMatchObject({ structured: { lifecycle: 'failed', nativeHolderReconnect: true } });
    expect((await f.saved())[0]?.holder).toEqual(before);
    f.recoveryMode('unknown');
    expect(await second.restart(id)).toBe(false);
    expect(f.provider.start).toHaveBeenCalledTimes(1);
    noLegacy(f.processes);

    const fresh = await fixture();
    fresh.recoveryMode('unknown');
    const third = fresh.console();
    const pending = await third.launch(fresh.place, 'codex', protectedLaunch);
    expect(await third.agent(pending!)).toMatchObject({ structured: { lifecycle: 'failed' } });
    expect(fresh.provider.start).not.toHaveBeenCalled();
    noLegacy(fresh.processes);
  });

  // an uncertain disconnect retains its physical writer; positive retirement permits scoped cold history only
  it('observes a tri-state disconnect before allowing a cold resume of its exact private thread', async () => {
    const f = await fixture();
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
    f.recoveryMode('unknown');
    f.signal({ type: 'exited' });
    await vi.waitFor(async () => expect(await agents.agent(id)).toMatchObject({ structured: { lifecycle: 'failed', nativeHolderReconnect: true } }));
    expect(f.provider.status).toHaveBeenCalledTimes(1);
    expect(await agents.restart(id)).toBe(false);
    expect(f.provider.start).toHaveBeenCalledTimes(1);
    f.recoveryMode('retired');
    expect(await agents.restart(id)).toBe(true);
    expect(await agents.agent(id)).toMatchObject({ conversationId: 'thread-1', structured: { lifecycle: 'live' } });
    expect(f.provider.locateConversation).toHaveBeenCalledWith(expect.objectContaining({ agentId: id }), 'thread-1');
    expect((await f.saved())[0]).toMatchObject({ processGeneration: 2, holder: { generation: 'generation-2' } });
    noLegacy(f.processes);
  });

  // reconnect success preserves the exact native birth and never allocates a replacement
  it('reattaches through Reconnect before considering restart', async () => {
    const f = await fixture();
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
    f.recoveryMode('unknown');
    f.signal({ type: 'exited' });
    await vi.waitFor(async () => expect(await agents.agent(id)).toMatchObject({ structured: { nativeHolderReconnect: true } }));
    const key = (await agents.agent(id))!.recoveryProcessKey!;
    f.recoveryMode('same-live');
    expect(await agents.reconnectHolder(id, key)).toBe(true);
    expect(f.provider.start).toHaveBeenCalledTimes(1);
    expect(f.provider.prepareReconnectRestart).not.toHaveBeenCalled();
    expect(f.provider.retire).not.toHaveBeenCalled();
    noLegacy(f.processes);
    await agents.saved();
  });

  // automatic recovery only attaches and never invokes forced restart qualification
  it('retries an exact conductor connection without replacing its writer', async () => {
    const { f, agents, id } = await disconnectedConductor();
    const retained = (await f.saved())[0]!;
    expect(await agents.recoverConductorConnection(id)).toBe(false);
    expect(await agents.agent(id)).toMatchObject({ structured: { lifecycle: 'failed', nativeHolderReconnect: true } });
    expect((await f.saved())[0]).toMatchObject({ reason: retained.reason, turnEventRevision: retained.turnEventRevision });
    f.recoveryMode('same-live');
    expect(await agents.recoverConductorConnection(id)).toBe(true);
    expect(await agents.recoverConductorConnection(id)).toBe(false);
    expect(await agents.agent(id)).toMatchObject({ conversationId: 'thread-1', structured: { lifecycle: 'live' } });
    expect(f.provider.start).toHaveBeenCalledOnce();
    expect(f.provider.prepareReconnectRestart).not.toHaveBeenCalled();
    expect(f.provider.prepareRetirement).not.toHaveBeenCalled();
    expect(f.provider.retire).not.toHaveBeenCalled();
    noLegacy(f.processes);
  });

  // one recovery reservation excludes simultaneous automatic and operator attempts
  it('serializes conductor connection recovery before awaiting provider evidence', async () => {
    const { f, agents, id } = await disconnectedConductor();
    let release!: () => void;
    const evidence = new Promise<void>(resolve => { release = resolve; });
    const recover = f.provider.recover.mock.calls.length;
    f.provider.recover.mockImplementationOnce(async () => {
      await evidence;
      return { state: 'unknown' };
    });
    const first = agents.recoverConductorConnection(id);
    try {
      await vi.waitFor(() => expect(f.provider.recover).toHaveBeenCalledTimes(recover + 1));
      expect(await agents.recoverConductorConnection(id)).toBe(false);
      expect(await agents.reconnectHolder(id, (await agents.agent(id))!.recoveryProcessKey!)).toBe(false);
      expect(f.provider.recover).toHaveBeenCalledTimes(recover + 1);
    } finally { release(); }
    expect(await first).toBe(false);
    expect(await agents.agent(id)).toMatchObject({ structured: { lifecycle: 'failed', nativeHolderReconnect: true } });
    expect(f.provider.start).toHaveBeenCalledOnce();
    expect(f.provider.retire).not.toHaveBeenCalled();
  });

  // candidate replay stays private until the actual durable adoption succeeds
  it.each(['committed', 'write-failed', 'transport-lost', 'shutdown'] as const)('guards conductor replay at the persistence boundary (%s)', async outcome => {
    const { f, agents, id, connected } = await disconnectedConductor();
    await agents.saved();
    const before = (await f.saved())[0]!;
    f.recoveryMode('same-live');
    f.attachActivity(true);
    const attach = f.provider.attach.getMockImplementation()!;
    // recover an active native prompt and a retained operator question together
    f.provider.attach.mockImplementationOnce(async (input, emit) => {
      const candidate = await attach(input, emit);
      emit({ type: 'question', question: { id: 'retained-question', text: 'Fixture choice', field: { kind: 'text', multiline: false } } });
      return candidate;
    });
    const deliver = vi.fn();
    const coordinator = new AgentNotificationCoordinator(deliver);
    const context = { projectName: 'Fixture', worktreeName: 'Fixture', multipleWorktrees: false };
    coordinator.observe(connected, false, context);
    let release!: () => void;
    const publication = new Promise<void>(resolve => { release = resolve; });
    let paused = false;
    const write = privateFiles.writePrivate;
    // pause the real store rather than a lifecycle method
    const save = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, value) => {
      const row = path === f.file ? (JSON.parse(value) as StructuredRecord[]).find(candidate => candidate.id === id) : undefined;
      // intercept only the final candidate publication and allow rollback writes through
      if (!paused && row !== undefined && f.provider.attach.mock.calls.length > 0
          && vi.mocked(f.connections.at(-1)!.consoleAccess!).mock.calls.length > 0) {
        paused = true;
        await publication;
        await write(path, value);
        // a renamed file still requires a successful sync and current transport
        if (outcome === 'write-failed') throw new Error('fixture sync failed');
        // exercise loss after the file landed but before the write returned
        if (outcome === 'transport-lost') f.signal({ type: 'exited' });
        return;
      }
      await write(path, value);
    });
    const conductor = new Conductor({ kind: 'codex', projectId: f.place.projectId, sandbox: true } as never,
      agents, f.place.id, async () => f.place, vi.fn(), async () => '');
    const reconnect = conductor.start();
    let shutdown: Promise<void> | undefined;
    try {
      await vi.waitFor(() => expect(paused).toBe(true));
      const provisional = (await agents.agent(id))!;
      coordinator.observe(provisional, false, context);
      expect(provisional).toMatchObject({ structured: { lifecycle: 'failed', nativeHolderReconnect: true } });
      expect(provisional.structured?.questions).toBeUndefined();
      expect(deliver).not.toHaveBeenCalled();
      expect((await f.saved())[0]).toEqual(before);
      // shutdown must wait for the exact cancelled write before provider teardown
      if (outcome === 'shutdown') {
        let drained = false;
        shutdown = conductor.stop().then(() => { drained = true; });
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(drained).toBe(false);
      }
      release();
      await reconnect;
      await shutdown;
      const observed = (await agents.agent(id))!;
      coordinator.observe(observed, false, context);
      const committed = outcome === 'committed';
      expect(observed.structured?.nativeHolderReconnect).toBe(committed ? undefined : true);
      expect(observed.structured?.lifecycle).toBe(committed ? 'live' : 'failed');
      expect(deliver).toHaveBeenCalledTimes(committed ? 1 : 0);
      // failed adoption retains the complete original record and fences late callbacks
      if (!committed) {
        expect(observed.structured?.questions).toBeUndefined();
        expect((await f.saved())[0]).toEqual(before);
        f.signal({ type: 'question', question: { id: 'late-question', text: 'Late fixture question', field: { kind: 'text', multiline: false } } });
        expect((await agents.agent(id))?.question).toBeUndefined();
        expect(f.connections.at(-1)?.close).toHaveBeenCalledOnce();
      }
      expect(f.provider.start).toHaveBeenCalledOnce();
      expect(f.provider.retire).not.toHaveBeenCalled();
    } finally {
      release();
      await reconnect;
      await conductor.stop();
      save.mockRestore();
      coordinator.stop();
    }
  });

  // only exact retirement makes a disconnected holder's context unavailable
  it.each(['unknown', 'retired'] as const)('scopes disconnected context to confirmed ownership (%s)', async status => {
    const f = await fixture();
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
    f.signal({ type: 'usage', usage: { cost: 1, contextTokens: 80_000, contextPercent: 80 } });
    f.provider.status.mockResolvedValueOnce(status);
    f.signal({ type: 'exited' });
    await vi.waitFor(async () => expect(await agents.agent(id)).toMatchObject({ structured: { lifecycle: status === 'retired' ? 'exited' : 'failed' } }));
    const tokens = status === 'retired' ? undefined : 80_000;
    expect(agents.contextTokens(id)).toBe(tokens);
    expect((await agents.transcript(id, 100))?.status.contextTokens).toBe(tokens);
    expect(f.provider.start).toHaveBeenCalledOnce();
    await agents.saved();
  });

  // explicit recovery must preserve its exact selected thread and durable terminal request
  it.each(['approved', 'unqualified', 'stale', 'retry', 'revoked-during-preflight', 'revoked-after-marker'] as const)('bounds explicit held recovery (%s)', async mode => {
    const { f, agents: original, id, connected } = await disconnectedConductor();
    let agents = original;
    let control = true;
    const before = (await f.saved())[0]!;
    f.provider.prepareHeldRestart.mockImplementation(async (ref, scope, prior) => {
      expect(scope.current()).toBe(true);
      expect(scope.conversation).toBe(connected.conversationId);
      // a stale qualification response cannot restore browser control
      if (mode === 'revoked-during-preflight') control = false;
      return mode === 'unqualified' ? false : prior ?? { ...retirement(ref), heldRevision: 12 };
    });
    // ordinary restart and reconnect lack explicit authority to select a held stop
    expect(await agents.restart(id)).toBe(false);
    expect(await agents.reconnectHolder(id, (await agents.agent(id))!.recoveryProcessKey!)).toBe(false);
    expect(f.provider.prepareHeldRestart).not.toHaveBeenCalled();
    expect(f.provider.retire).not.toHaveBeenCalled();
    const selected = async () => (await agents.agent(id))!.recoveryProcessKey!;
    const recover = async (key: string) => agents.restart(id, { recoverHeldConductor: true, recoveryProcessKey: key, heldRecoveryCurrent: () => control });
    const retire = f.provider.retire.getMockImplementation()!;
    // only proved retirement makes the fixture's successor allocation available
    f.provider.retire.mockImplementation(async (...args) => {
      const proved = await retire(...args);
      if (proved) f.recoveryMode('same-live');
      return proved;
    });
    f.allowRetire(mode !== 'retry');
    const write = privateFiles.writePrivate;
    const persist = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, value) => {
      await write(path, value);
      // lose control only after the exact pending marker reaches durable storage
      if (mode === 'revoked-after-marker' && path === f.file && String(value).includes('"heldRevision":12')) control = false;
    });
    try { expect(await recover(mode === 'stale' ? 'x'.repeat(43) : await selected())).toBe(mode === 'approved'); }
    finally { persist.mockRestore(); }
    // the saved marker fences a later explicit retry after authority was lost
    if (mode === 'revoked-after-marker') expect((await f.saved())[0]!.conductorRetirement).toMatchObject({ heldRevision: 12 });
    // an interrupted request can only be dispatched again by an explicit matching retry
    if (mode === 'retry') {
      const prior = (await f.saved())[0]!.conductorRetirement;
      expect(prior).toMatchObject({ generation: 'generation-1', heldRevision: 12 });
      agents = f.console();
      await agents.reattach();
      f.allowSandboxChange(true);
      expect(await agents.restart(id)).toBe(false);
      expect(await agents.setConductorSandbox(id, false)).toBe(false);
      expect(f.provider.prepareSandboxChange).toHaveBeenCalledOnce();
      expect(f.provider.retire).toHaveBeenCalledOnce();
      f.allowRetire(true);
      expect(await recover(await selected())).toBe(true);
      expect(f.provider.prepareHeldRestart.mock.lastCall?.[2]).toEqual(prior);
    }
    const resumed = mode === 'approved' || mode === 'retry';
    expect((await f.saved())[0]).toMatchObject({ id, conversationId: before.conversationId, processGeneration: resumed ? 2 : 1 });
    expect(f.provider.start).toHaveBeenCalledTimes(resumed ? 2 : 1);
    expect(f.provider.retire).toHaveBeenCalledTimes(mode === 'retry' ? 2 : mode === 'approved' ? 1 : 0);
    // stale keys cannot even qualify the current holder
    if (mode === 'stale') expect(f.provider.prepareHeldRestart).not.toHaveBeenCalled();
    // neither path may replay the interrupted prompt
    for (const client of f.connections) expect(client.deliver).not.toHaveBeenCalled();
    noLegacy(f.processes);
  });

  // explicit held recovery cannot take away a live writer
  it('rejects explicit held recovery of a live Conductor', async () => {
    const f = await fixture();
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
    expect(await agents.restart(id, { recoverHeldConductor: true, recoveryProcessKey: (await agents.agent(id))!.recoveryProcessKey!,
      heldRecoveryCurrent: () => true })).toBe(false);
    expect(f.provider.prepareHeldRestart).not.toHaveBeenCalled();
    expect(f.provider.retire).not.toHaveBeenCalled();
  });

  // failed attachment may replace only the exact positively restartable retained writer
  it.each(['safe', 'unresolved', 'stale', 'retirement-unknown'] as const)('bounds Reconnect restart and resume (%s)', async mode => {
    const f = await fixture();
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
    f.recoveryMode('unknown');
    f.signal({ type: 'exited' });
    await vi.waitFor(async () => expect(await agents.agent(id)).toMatchObject({ structured: { nativeHolderReconnect: true } }));
    const before = (await f.saved())[0]!;
    const key = (await agents.agent(id))!.recoveryProcessKey!;
    f.provider.prepareReconnectRestart.mockImplementation(async (ref, scope) => mode === 'unresolved' ? false : retirement(ref, scope.sandboxTransition === undefined));
    const retire = f.provider.retire.getMockImplementation()!;
    // a proved retirement permits the independently admitted successor, never an uncertain stop
    f.provider.retire.mockImplementation(async (...args) => {
      const proved = await retire(...args);
      if (proved) f.recoveryMode('same-live');
      return proved;
    });
    f.allowRetire(mode !== 'retirement-unknown');
    expect(await agents.reconnectHolder(id, mode === 'stale' ? 'x'.repeat(43) : key)).toBe(mode === 'safe');
    expect(f.provider.start).toHaveBeenCalledTimes(mode === 'safe' ? 2 : 1);
    // the same conversation and agent survive every outcome without replaying a prompt
    expect((await f.saved())[0]).toMatchObject({ id, conversationId: before.conversationId,
      processGeneration: mode === 'safe' ? 2 : 1 });
    // no recovery branch resubmits the interrupted prompt
    for (const client of f.connections) expect(client.deliver).not.toHaveBeenCalled();
    if (mode === 'safe') {
      expect(f.steps.indexOf('retire:generation-1')).toBeLessThan(f.steps.indexOf('start:generation-2'));
      expect(f.provider.start.mock.calls[1]?.[0].scope.intent.selection).toEqual({ kind: 'resume', threadId: 'thread-1' });
      expect(await agents.reconnectHolder(id, key)).toBe(false);
      expect(f.provider.start).toHaveBeenCalledTimes(2);
    } else if (mode !== 'retirement-unknown') expect(f.provider.retire).not.toHaveBeenCalled();
    // an uncertain stop keeps its exact durable marker until a fresh explicit retry proves terminal
    if (mode === 'retirement-unknown') {
      const proof = (await f.saved())[0]!.conductorRetirement;
      const retry = f.console();
      const calls = f.provider.recover.mock.calls.length;
      await retry.reattach();
      expect(f.provider.recover).toHaveBeenCalledTimes(calls);
      expect(await retry.agent(id)).toMatchObject({ structured: { nativeHolderReconnect: true } });
      expect((await f.saved())[0]!.conductorRetirement).toEqual(proof);
      f.allowRetire(true);
      expect(await retry.reconnectHolder(id, (await retry.agent(id))!.recoveryProcessKey!)).toBe(true);
      expect(f.provider.retire.mock.calls.map(call => call[1])).toEqual([proof, proof]);
      await retry.saved();
      expect(f.provider.start).toHaveBeenCalledTimes(2);
      expect((await f.saved())[0]).toMatchObject({ id, conversationId: 'thread-1', processGeneration: 2 });
    }
    noLegacy(f.processes);
    await agents.saved();
  });

  // exercise the crash boundary after the console checkpoint and before the host request
  it.each(['unpublished-new-cut', 'uncertain-new-cut', 'unrequested-exit', 'prior-boot'] as const)('reconciles a saved idle retirement after restart (%s)', async mode => {
    const { f, agents, id } = await disconnectedConductor();
    f.provider.prepareReconnectRestart.mockImplementation(async ref => retirement(ref, true));
    const write = privateFiles.writePrivate;
    const persist = vi.spyOn(privateFiles, 'writePrivate').mockImplementation(async (path, value) => {
      await write(path, value);
      // lose the console after publishing its marker without attempting any host terminal cas
      if (path === f.file && (JSON.parse(value) as StructuredRecord[]).some(row => row.conductorRetirement !== undefined)) {
        throw new Error('fixture interrupted after the retirement checkpoint');
      }
    });
    try {
      expect(await agents.reconnectHolder(id, (await agents.agent(id))!.recoveryProcessKey!)).toBe(false);
    } finally { persist.mockRestore(); }
    expect(f.provider.retire).not.toHaveBeenCalled();
    const previous = (await f.saved())[0]!;
    const retained = previous.conductorRetirement as CodexConductorRetirement;
    expect(retained.idle).toEqual({ headRevision: 7, frontier: 23 });
    const restarted = f.console();
    await restarted.reattach();
    expect(await restarted.agent(id)).toMatchObject({ structured: { nativeHolderReconnect: true } });
    const next = { ...retained, receiptSha256: 'e'.repeat(64), idle: { headRevision: 10, frontier: 27 } };
    f.provider.prepareReconnectRestart.mockClear();
    f.provider.prepareReconnectRestart.mockResolvedValue(mode === 'unrequested-exit' ? false : next);
    // the exact prior boot can settle custody without sending another terminal request
    if (mode === 'prior-boot') f.recoveryMode('retired');
    f.provider.refreshReconnectRetirement.mockImplementation(async (holder, before, after, scope) => {
      expect(scope.current()).toBe(true);
      expect(holder).toEqual(previous.holder);
      expect(before).toEqual(retained);
      expect(after).toEqual(next);
      expect((await f.saved())[0]?.conductorRetirement).toEqual(retained);
      return mode === 'unpublished-new-cut';
    });
    const retire = f.provider.retire.getMockImplementation()!;
    f.provider.retire.mockImplementation(async (...args) => {
      const stopped = await retire(...args);
      if (stopped) f.recoveryMode('same-live');
      return stopped;
    });
    const resumed = mode === 'unpublished-new-cut' || mode === 'prior-boot';
    expect(await restarted.reconnectHolder(id, (await restarted.agent(id))!.recoveryProcessKey!)).toBe(resumed);
    expect(f.provider.recover.mock.calls.some(([scope, proof]) => scope.holder?.generation === 'generation-1'
      && proof?.receiptSha256 === retained.receiptSha256)).toBe(true);
    expect(f.provider.attach).not.toHaveBeenCalled();
    // the new cut can only dispatch after the updated checkpoint is durable
    if (mode === 'unpublished-new-cut') {
      expect(f.provider.refreshReconnectRetirement).toHaveBeenCalledOnce();
      expect(f.provider.retire.mock.calls.map(([, proof]) => proof)).toEqual([next]);
    } else expect(f.provider.retire).not.toHaveBeenCalled();
    // retain ownership if the terminal publication or cold custody is missing
    if (!resumed) {
      expect(f.provider.refreshReconnectRetirement).toHaveBeenCalledTimes(mode === 'uncertain-new-cut' ? 1 : 0);
      expect(f.provider.start).toHaveBeenCalledOnce();
      expect((await f.saved())[0]).toMatchObject({ holder: previous.holder, conductorRetirement: retained, conversationId: previous.conversationId });
    } else {
      if (mode === 'prior-boot') {
        expect(f.provider.prepareReconnectRestart).not.toHaveBeenCalled();
        expect(f.provider.refreshReconnectRetirement).not.toHaveBeenCalled();
      }
      expect(f.provider.start).toHaveBeenCalledTimes(2);
      expect(f.provider.start.mock.calls[1]?.[0].scope.intent.selection).toEqual({ kind: 'resume', threadId: previous.conversationId });
      expect((await f.saved())[0]).toMatchObject({ id, conversationId: previous.conversationId, processGeneration: 2 });
      expect((await f.saved())[0]?.conductorRetirement).toBeUndefined();
    }
    // only an admitted close can remove a physically retired holder with no cold predecessor
    if (mode === 'unrequested-exit') {
      expect(await restarted.close(id)).toBe(false);
      expect(f.provider.settleClosedHolder).not.toHaveBeenCalled();
      const options = { retired: true, requireConductorRetirement: true as const };
      f.allowRetire(false);
      expect(await restarted.close(id, options)).toBe(false);
      expect(f.provider.retire.mock.calls.map(([, proof]) => proof)).toEqual([retained]);
      expect((await f.saved())[0]).toMatchObject({ holder: previous.holder, conductorRetirement: retained });
      f.provider.settleClosedHolder.mockImplementation(async (ref, proof, scope) => {
        expect(ref).toEqual(previous.holder);
        expect(proof).toEqual(retained);
        expect(scope.current()).toBe(true);
        expect((await f.saved())[0]?.conductorRetirement).toEqual(retained);
        return true;
      });
      expect(await restarted.close(id, options)).toBe(true);
      expect(f.provider.retire).toHaveBeenCalledOnce();
      expect(f.provider.start).toHaveBeenCalledOnce();
      expect(await f.saved()).toEqual([]);
      expect(await restarted.agent(id)).toBeUndefined();
    }
    for (const connection of f.connections) expect(connection.deliver).not.toHaveBeenCalled();
    noLegacy(f.processes);
  });

  // New is a same-agent exact replacement and preserves the predecessor's storage identity externally
  it('retires the exact previous owner before New and retains a failed retirement without retrying startup', async () => {
    const f = await fixture();
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
    const receipt = vi.fn();
    expect(await agents.newConversation(id, undefined, receipt)).toBe('ok');
    // explicit new-thread intent still qualifies the source before retiring its writer
    expect(f.provider.prepareLiveRestart).toHaveBeenCalledWith(expect.objectContaining({ generation: 'generation-1' }), expect.objectContaining({ conversation: 'thread-1' }));
    expect(f.provider.start.mock.calls[1]?.[0].scope.intent.selection).toEqual({ kind: 'new' });
    expect(f.steps).toEqual(['recover:unbound', 'start:generation-1', 'retire:generation-1', 'recover:unbound', 'start:generation-2']);
    expect(f.thread.get('generation-1')).toBe('thread-1');
    expect(receipt).toHaveBeenCalledWith(expect.objectContaining({ agentId: id, mode: 'codex-conductor-owner-replacement',
      before: expect.objectContaining({ conversationId: 'thread-1' }), after: expect.objectContaining({ conversationId: 'thread-2' }) }));
    expect(f.connections[0]?.newConversation).not.toHaveBeenCalled();
    f.allowRetire(false);
    expect(await agents.close(id, { retired: true, requireConductorRetirement: true })).toBe(false);
    expect((await f.saved())[0]).toMatchObject({ lifecycle: 'failed', holder: { generation: 'generation-2' },
      conductorRetirement: { generation: 'generation-2' } });
    f.allowRetire(true);
    expect(await agents.close(id, { retired: true, requireConductorRetirement: true })).toBe(true);
    expect(await agents.agents()).toEqual([]);
    expect(f.provider.start).toHaveBeenCalledTimes(2);
    expect(f.provider.prepareRetirement).toHaveBeenCalledTimes(2);
    noLegacy(f.processes);
  });

  // context survives refused admission but cannot outlive its retired writer
  it('clears context before a replacement starts even when startup fails', async () => {
    const f = await fixture();
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
    f.signal({ type: 'usage', usage: { cost: 1, contextTokens: 80_000, contextPercent: 80 } });
    f.provider.prepareLiveRestart.mockResolvedValueOnce(false);
    expect(await agents.newConversation(id)).toBe('refused');
    expect(agents.contextTokens(id)).toBe(80_000);
    expect((await agents.transcript(id, 100))?.status).toMatchObject({ contextTokens: 80_000, contextPercent: 80 });
    // inspect the ownerless interval before refusing the successor allocation
    f.provider.start.mockImplementationOnce(async () => {
      expect(agents.contextTokens(id)).toBeUndefined();
      expect((await agents.transcript(id, 100))?.status).toEqual({ extension: [] });
      return undefined;
    });
    expect(await agents.newConversation(id)).toBe('refused');
    expect(agents.contextTokens(id)).toBeUndefined();
    expect((await agents.transcript(id, 100))?.status).toEqual({ extension: [] });
    noLegacy(f.processes);
  });

  // confirmed retirement invalidates context even if durable settlement cannot finish
  it.each(['direct', 'recovered'] as const)('does not restore retired context with protected settlement recovery selectors (%s)', async retirement => {
    const f = await fixture();
    const agents = f.console();
    const id = (await agents.launch(f.place, 'codex', protectedLaunch))!;
    f.signal({ type: 'usage', usage: { cost: 1, contextTokens: 80_000, contextPercent: 80 } });
    let retiredRevision = 0;
    // inject the same settlement failure after either exact retirement proof
    if (retirement === 'direct') {
      // fail persistence only after the provider confirms physical retirement
      f.provider.retire.mockImplementationOnce(async () => {
        retiredRevision = (await agents.agent(id))?.structured?.revision ?? 0;
        expect((await agents.transcript(id, 100))?.status).toMatchObject({ contextTokens: 80_000 });
        await chmod(f.place.home, 0o500);
        return true;
      });
    } else {
      f.recoveryMode('unknown');
      f.signal({ type: 'exited' });
      await vi.waitFor(async () => expect(await agents.agent(id)).toMatchObject({ structured: { nativeHolderReconnect: true } }));
      // drain disconnect persistence and its following revision before measuring settlement
      await agents.saved();
      await new Promise<void>(resolve => setImmediate(resolve));
      f.recoveryMode('retired');
      const recover = f.provider.recover.getMockImplementation()!;
      // fail settlement only after recovery supplies exact retired ownership
      f.provider.recover.mockImplementationOnce(async scope => {
        const retired = await recover(scope);
        retiredRevision = (await agents.agent(id))?.structured?.revision ?? 0;
        expect((await agents.transcript(id, 100))?.status).toMatchObject({ contextTokens: 80_000 });
        await chmod(f.place.home, 0o500);
        return retired;
      });
    }
    // suppress the expected failed durable settlement diagnostic
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // both operations must retain their recovery selectors on failed settlement
      if (retirement === 'direct') expect(await agents.newConversation(id)).toBe('refused');
      else expect(await agents.restart(id)).toBe(false);
      expect((await f.saved())[0]).toMatchObject({ conversationId: 'thread-1', holder: { generation: 'generation-1' } });
      // direct retirement also preserves its durable terminal marker
      if (retirement === 'direct') expect((await f.saved())[0]).toMatchObject({ conductorRetirement: { generation: 'generation-1' } });
      expect(f.provider.start).toHaveBeenCalledOnce();
      expect(agents.contextTokens(id)).toBeUndefined();
      expect((await agents.transcript(id, 100))?.status).toEqual({ extension: [] });
      expect((await agents.agent(id))?.structured?.revision).toBeGreaterThan(retiredRevision);
      await agents.saved();
    } finally { errors.mockRestore(); await chmod(f.place.home, 0o700); }
  });

  // corrupt discriminator and extra fields are retained as evidence, not normalized into an ordinary launch
  it('preserves malformed protected selectors across ordinary record saves and blocks new protected allocation', async () => {
    const f = await fixture();
    const raw = { id: 'retained-invalid', kind: 'codex', role: 'conductor', placeId: f.place.id, home: f.place.home,
      sandboxed: true, lifecycle: 'live', origin: 'operator', launchedAt: 1, holder: { schema: 'rac-codex-conductor-holder-ref/v1',
        agentId: 'retained-invalid', pane: '%2', socket: '/tmp/foreign-fixture' } };
    expect(codexConductorHolderRef(raw.holder)).toBeUndefined();
    await writeFile(f.file, JSON.stringify([raw]), { mode: 0o600 });
    const agents = f.console();
    await agents.reattach();
    await expect(agents.launch(f.place, 'codex', protectedLaunch)).rejects.toBeInstanceOf(CodexConductorProviderUnavailable);
    noLegacy(f.processes);
    expect(f.provider.recover).not.toHaveBeenCalled();
    expect(await agents.launch(f.place, 'codex', { model })).toEqual(expect.any(String));
    await agents.saved();
    expect(await f.saved()).toContainEqual(raw);
  });
});

describe('legacy conductor mode changes', () => {
  // both adapters use their own history store and the same exact predecessor retirement
  it.each(['pi', 'claude'] as const)('preserves the actor and selected %s session', async kind => {
    const f = await fixture();
    const root = join(f.place.home, 'state');
    const conversation = '11111111-2222-4333-8444-555555555555';
    const project = kind === 'pi' ? join(root, 'sessions', `--${f.place.home.slice(1).replaceAll('/', '-')}--`)
      : join(root, 'projects', f.place.home.replace(/[^a-zA-Z0-9]/gu, '-'));
    const name = kind === 'pi' ? `2026-10-29T10-00-00-000Z_${conversation}.jsonl` : `${conversation}.jsonl`;
    const session = join(project, name);
    await mkdir(project, { recursive: true });
    const old = connection();
    const replacement = connection();
    let reportedConversation = 'wrong';
    const start = vi.fn<StructuredProcesses['start']>(async (input, emit) => {
      const fresh = input.resume === undefined;
      emit({ type: 'conversation', id: fresh ? conversation : reportedConversation });
      emit({ type: 'report', report: { loaded: true, nonce: input.nonce, sandbox: { engaged: input.sandboxed }, version: '1.2.3' } });
      return { holder: { agentId: input.id, pane: '%1', socket: '/tmp/legacy-control', tmuxSocket: '/tmp/legacy-tmux',
        pid: fresh ? 11 : 21, startTime: '1' }, connection: fresh ? old : replacement };
    });
    const prepareConductorRetirement = vi.fn<NonNullable<StructuredProcesses['prepareConductorRetirement']>>(async holder => ({
      bootId, pidNamespace: 'pid:[42]', socket: holder.tmuxSocket!, device: '1', inode: '2',
      server: { pid: 30, startTime: '1' }, ancestry: [{ pid: holder.pid!, startTime: holder.startTime! }, { pid: 31, startTime: '1' }],
    } satisfies ConductorHolderRetirement));
    const retireConductor = vi.fn<NonNullable<StructuredProcesses['retireConductor']>>(async (_, proof) => {
      expect((await f.saved())[0]).toMatchObject({ conductorRetirement: proof });
      return true;
    });
    const processes = { ...f.processes, start, prepareConductorRetirement, retireConductor,
      conversationEnvironment: () => ({ PI_CODING_AGENT_DIR: root, RAC_CLAUDE_CONFIG_DIR: root }) };
    const agents = new StructuredAgents(processes, { file: f.file, allowedModels: () => [model] });
    agents.usePlaces(async () => f.place);
    agents.useConductor({ endpoint: 'http://invalid-fixture/mcp', model, scriptDeadlineMs: 60_000 });
    const id = (await agents.launch(f.place, kind, protectedLaunch))!;
    // missing history refuses before contacting the old holder
    expect(await agents.setConductorSandbox(id, false)).toBe(false);
    expect(prepareConductorRetirement).not.toHaveBeenCalled();
    expect(old.close).not.toHaveBeenCalled();
    await writeFile(session, `${JSON.stringify({ type: 'session', id: conversation })}\n`);
    expect(await agents.setConductorSandbox(id, false)).toBe(false);
    expect(start.mock.calls[1]?.[0]).toMatchObject({ id, kind, sandboxed: false, role: 'conductor', resume: conversation });
    expect(replacement.consoleAccess).not.toHaveBeenCalled();
    expect(f.processes.stop).not.toHaveBeenCalled();
    expect((await f.saved())[0]).toMatchObject({ id, sandboxed: false, conversationId: conversation,
      conductorSandboxTransition: { from: true, to: false, conversation } });
    // a wrong native session neither replaces history nor drops the exact retry constraint
    reportedConversation = conversation;
    expect(await agents.restart(id)).toBe(true);
    expect(retireConductor).toHaveBeenCalledTimes(2);
    expect((await f.saved())[0]).toMatchObject({ id, sandboxed: false, conversationId: conversation, lifecycle: 'live' });
    expect((await f.saved())[0]?.conductorSandboxTransition).toBeUndefined();
  });
});
