import { AgentUpdateManagedGate } from '../src/agent-updates/managed-gate.js';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { adhocScratchPlace } from '../src/places/places.js';
import { codexConductorHolderRef, CodexConductorProviderUnavailable, type CodexConductorHolderRef,
  type CodexConductorProviderStart, type CodexConductorRoleProvider } from '../src/transports/codex-conductor-provider-contract.js';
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
async function fixture() {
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
    recover: vi.fn<CodexConductorRoleProvider['recover']>(async scope => {
      steps.push(`recover:${scope.holder === undefined ? 'unbound' : scope.holder.generation}`);
      expect(scope.current()).toBe(true);
      const retained = (await saved()).find(row => row.id === scope.agentId);
      expect(retained?.codexConductorIntent?.attemptId).toBe(scope.intent?.attemptId);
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
      expect(await input.stageHolder(ref)).toBe(false);
      const binding = { holderId: ref.holderId, generation: ref.generation, allocationId: ref.allocation.id, descriptorSha256: ref.descriptorSha256 };
      expect(await input.bindIntent(binding)).toBe(true);
      expect((await saved()).find(row => row.id === ref.agentId)?.codexConductorIntent?.binding).toEqual(binding);
      expect(await input.bindIntent({ ...binding, generation: 'crossed' })).toBe(false);
      // an early startup observation must not publish live access before durable adoption
      emit({ type: 'report', report: { loaded: true, nonce: startMode === 'wrong-report' ? 'wrong' : input.nonce, sandbox: { engaged: true }, version: '1.2.3' } });
      expect(await input.stageHolder({ ...ref, placeId: 'other-place' })).toBe(false);
      // deliberately withhold or return the staged holder to exercise distinct crash boundaries
      if (startMode !== 'missing-stage') {
        expect(await input.stageHolder(ref)).toBe(true);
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
    prepareReconnectRestart: vi.fn(async () => false),
    // keep mode preflight independent of exact physical retirement
    prepareSandboxChange: vi.fn<NonNullable<CodexConductorRoleProvider['prepareSandboxChange']>>(async (ref, scope) => {
      expect(scope.current()).toBe(true);
      return sandboxChangeReady && ref !== undefined ? scope.intent?.binding : undefined;
    }),
    prepareRetirement: vi.fn<CodexConductorRoleProvider['prepareRetirement']>(async ref => ({ schema: 'rac-codex-conductor-retirement/v1',
      agentId: ref.agentId, placeId: ref.placeId, holderId: ref.holderId, generation: ref.generation,
      attemptId: ref.attemptId, descriptorSha256: ref.descriptorSha256, receiptSha256: 'd'.repeat(64) })),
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
      { file, reportTimeoutMs, allowedModels: () => [model] });
    controllers.push(agents);
    agents.usePlaces(async id => id === place.id ? place : undefined);
    agents.useConductor({ endpoint: 'http://invalid-fixture/mcp', model, scriptDeadlineMs: 60_000 });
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
    f.provider.prepareReconnectRestart.mockResolvedValue(true);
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
    expect((await f.saved())[0]).toMatchObject({ id, sandboxed: false, lifecycle: 'live', conversationId: 'thread-1', processGeneration: 2 });
    expect((await f.saved())[0]?.conductorSandboxTransition).toBeUndefined();
    for (const client of f.connections) expect(client.deliver).not.toHaveBeenCalled();
    noLegacy(f.processes);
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
    f.provider.prepareReconnectRestart.mockResolvedValue(mode !== 'unresolved');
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
