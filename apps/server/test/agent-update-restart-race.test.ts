import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { StructuredAgents, type ManagedOmxRestart, type StructuredProcesses } from '../src/transports/structured-agents.js';
import { structuredAdapterFor } from '../src/adapters/registry.js';
import type { StructuredConnection, StructuredEvent } from '../src/transports/structured.js';
import type { NativeQuestionProcessCompatibility } from '../src/agent-compatibility/contracts.js';
import { AgentUpdateManagedGate } from '../src/agent-updates/managed-gate.js';
import { adhocScratchPlace } from '../src/places/places.js';
import type { StockOmxHolderControl } from '../src/transports/stock-omx-provider-contract.js';

// exercise the asynchronous native-admission boundary without touching an operator holder
describe('automatic exact restart race', () => {
  // a pending callback that arrives during metadata io must remain on the original process
  it('rechecks native questions after admission before retiring the source', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-update-restart-race-'));
    const conversation = '11111111-1111-4111-8111-111111111111';
    let emit: (event: StructuredEvent) => void = () => undefined;
    let finish!: (proof: NativeQuestionProcessCompatibility) => void;
    const native = new Promise<NativeQuestionProcessCompatibility>(resolve => { finish = resolve; });
    const installationRoots = ['a'.repeat(64)];
    const proof = { kind: 'codex' as const, processProofId: 'proof', processLaunchGeneration: 'generation', contextClass: 'context', admittedAt: new Date().toISOString() };
    const closed = vi.fn();
    const connection = { close: closed, models: async () => [] } as unknown as StructuredConnection;
    const stop = vi.fn(async () => undefined);
    const admitNative = vi.fn(async () => await native);
    const processes: StructuredProcesses = {
      start: async (launch, events) => {
        emit = events;
        queueMicrotask(() => {
          events({ type: 'conversation', id: conversation });
          events({ type: 'report', report: { loaded: true, nonce: launch.nonce, sandbox: { engaged: false }, version: '0.179.0' } });
        });
        return { holder: { agentId: launch.id, socket: '/tmp/fixture-native.sock', pane: '%1', pid: 1234, startTime: '100', nativeProof: proof, installationRoots }, connection };
      },
      admitNative,
      attach: async () => undefined,
      stderr: async () => undefined,
      stop
    };
    const locate = vi.spyOn(structuredAdapterFor('codex')!.conversations!, 'locate').mockResolvedValue('/fixture/rollout.jsonl');
    try {
      const agents = new StructuredAgents(processes, { file: join(root, 'agents.json') });
      const place = { id: 'scratch:fixture', kind: 'scratch' as const, projectId: 'scratch', label: 'Fixture', home: root };
      agents.usePlaces(async () => place);
      const id = await agents.launch(place, 'codex');
      expect(id).toBeDefined();
      const stable = await agents.automationIdentity(id!);
      expect(stable?.installationRoots).toEqual(installationRoots);
      await agents.saved();
      const reopened = new StructuredAgents(processes, { file: join(root, 'agents.json') });
      expect(await reopened.automationIdentity(id!)).toMatchObject({ generation: stable?.generation, installationRoots });
      const gate = new AgentUpdateManagedGate();
      agents.useUpdateGate(gate);
      gate.bind((await agents.agent(id!))!, installationRoots);
      const disjoint = gate.reserve(['codex'], ['b'.repeat(64)])!;
      // input can use the old root but a replacement would use current launch configuration
      await expect(agents.restart(id!, { requireConversation: true })).resolves.toBe(false);
      expect(stop).not.toHaveBeenCalled();
      expect(admitNative).not.toHaveBeenCalled();
      disjoint.release();
      const restarting = agents.restart(id!, { requireConversation: true });
      await vi.waitFor(() => expect(admitNative).toHaveBeenCalledOnce());
      emit({ type: 'question', question: { id: 'waiting-one', text: 'Choose', field: { kind: 'choice', choices: ['yes', 'no'] } } });
      finish(proof);
      await expect(restarting).resolves.toBe(false);
      expect(stop).not.toHaveBeenCalled();
      expect(closed).not.toHaveBeenCalled();
      expect((await agents.agent(id!))?.question?.id).toBe('waiting-one');
      await agents.saved();
    } finally {
      locate.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });
});

const thread = '019b0053-f4c5-7e19-8000-000000000003';
const incumbent = { kind: 'omx' as const, processProofId: 'proof_123456789012345678901234', processLaunchGeneration: 'a'.repeat(64), contextClass: 'b'.repeat(64), admittedAt: new Date(0).toISOString() };
const target = { version: '0.32.0', generation: 'c'.repeat(64), contextClass: incumbent.contextClass };
const successor = { ...incumbent, processProofId: 'proof_432109876543210987654321', processLaunchGeneration: target.generation };

// publish real stock owner control around an inert native process fixture
async function stockRestartFixture(root: string) {
  const place = adhocScratchPlace(root);
  const closed = vi.fn();
  const stop = vi.fn(async () => undefined);
  let emit!: (event: StructuredEvent) => void;
  let finish!: (proof: NativeQuestionProcessCompatibility) => void;
  const freshProof = new Promise<NativeQuestionProcessCompatibility>(resolve => { finish = resolve; });
  const admitManagedOmx = vi.fn(async () => await freshProof);
  const admitNative = vi.fn(async () => incumbent);
  const preflightStockOmxResume = vi.fn(async () => undefined);
  const releaseNative = vi.fn();
  const resumes: (string | undefined)[] = [];
  const processes: StructuredProcesses = {
    stockOmxStartup: true, admitManagedOmx, admitNative, preflightStockOmxResume, releaseNative, stop,
    // use the stock history reader with the disposable profile
    conversationEnvironment: () => ({ CODEX_HOME: root }),
    // return provisional control and replay the selected thread through startup
    start: async (launch, events) => {
      const number = resumes.push(launch.resume);
      const rootId = `root-019b0053-f4c5-4e19-8000-00000000000${number}`;
      const stockOmx: StockOmxHolderControl = { schema: 'rac-stock-omx-holder/v1', rootId,
        rootPath: join(root, 'stock-omx-roots', rootId),
        reservationId: `reservation-019b0053-f4c5-4e19-8000-00000000000${number}`, generation: 1 };
      const conversation = launch.resume ?? thread;
      emit = events;
      // native startup reports after the provider returns its connection
      setImmediate(() => {
        events({ type: 'conversation', id: conversation });
        events({ type: 'history', conversationId: conversation, items: [] });
        events({ type: 'report', report: { loaded: true, nonce: launch.nonce, sandbox: { engaged: false }, version: '0.179.0' } });
      });
      return {
        connection: { close: number === 1 ? closed : vi.fn(), models: async () => [] } as unknown as StructuredConnection,
        toolingVersion: () => number === 1 ? '0.31.5' : target.version,
        holder: { agentId: launch.id, socket: join(root, `holder-${number}.sock`), pane: `%${number}`, host: true, pid: 100 + number, startTime: '10',
          nativeProof: launch.nativeAdmission ?? incumbent, stockOmx,
          stockOmxHolder: { schema: 'rac-stock-omx-holder-control/v1', socket: join(root, `control-${number}.sock`),
            stateRoot: join(stockOmx.rootPath, '.omx', 'state'), generation: `fixture-${number}` } }
      };
    },
    // commit the exact wrapper, child and thread returned by the stock owner
    stockOmxReady: async (holder, threadId) => {
      const wrapper = { pid: holder.pid!, startTime: holder.startTime!, bootId: '00000000-0000-0000-0000-000000000000', uid: 1000 };
      return { ...holder.stockOmx!, generation: 2, owner: { schema: 'rac-stock-omx-owner-evidence/v1', ownerId: `owner-${holder.pid}`,
        threadId, turnId: 'activation', wrapper, child: { ...wrapper, pid: wrapper.pid + 10, startTime: '11' },
        lineageToken: 'lineage-token', history: { startIndex: 0, reconciledIndex: 1 } } };
    },
    attach: async () => undefined,
    stderr: async () => undefined
  };
  const agents = new StructuredAgents(processes, { file: join(root, 'agents.json') });
  agents.usePlaces(async id => id === place.id ? place : undefined);
  const id = (await agents.launch(place, 'omx'))!;
  const source = await agents.automationIdentity(id, 'omx');
  expect(source).toMatchObject({ connected: true, stockLaunchGeneration: incumbent.processLaunchGeneration, stockContextClass: incumbent.contextClass });
  const rollout = join(root, 'sessions', '2026', '12', '21');
  await mkdir(rollout, { recursive: true });
  await writeFile(join(rollout, `rollout-2026-12-21T00-00-00-${thread}.jsonl`),
    JSON.stringify({ type: 'session_meta', payload: { id: thread, cwd: root, originator: 'codex-tui' } }));
  admitNative.mockClear();
  releaseNative.mockClear();
  let authorized = true;
  const selection: ManagedOmxRestart = { sourceGeneration: source!.generation, conversation: thread, target, authorize: () => authorized };
  return { agents, place, id, selection, closed, stop, admitManagedOmx, admitNative, preflightStockOmxResume, releaseNative, finish,
    // deliver events from the selected native source
    emit: (event: StructuredEvent) => emit(event),
    // revoke the live update policy while native proof is in flight
    revoke: () => { authorized = false; },
    resumes };
}

// managed replacement requires both the exact source and the current qualification
describe('managed stock OMX exact restart', () => {
  // keep the connected incumbent on every failed fresh proof or intervening callback
  it.each(['generation', 'context', 'turn', 'question', 'policy'] as const)('preserves the source when %s changes during admission', async scenario => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-managed-omx-restart-')));
    const f = await stockRestartFixture(root);
    try {
      const restarting = f.agents.restart(f.id, { requireConversation: true, managedOmx: f.selection });
      await vi.waitFor(() => expect(f.admitManagedOmx).toHaveBeenCalledExactlyOnceWith(f.place, undefined, undefined, target));
      // a complete turn can return to idle without restoring the earlier selection
      if (scenario === 'turn') {
        f.emit({ type: 'turn', turn: { type: 'started' } });
        f.emit({ type: 'turn', turn: { type: 'settled', message: 'done' } });
      }
      // a native question remains attached to the selected source
      if (scenario === 'question') f.emit({ type: 'question', question: { id: 'waiting-omx', text: 'Choose', field: { kind: 'choice', choices: ['yes', 'no'] } } });
      // a fresh proof cannot extend a revoked policy decision
      if (scenario === 'policy') f.revoke();
      const fresh = { ...successor,
        processLaunchGeneration: scenario === 'generation' ? incumbent.processLaunchGeneration : successor.processLaunchGeneration,
        contextClass: scenario === 'context' ? 'd'.repeat(64) : successor.contextClass };
      f.finish(fresh);
      await expect(restarting).resolves.toBe(false);
      expect(f.releaseNative).toHaveBeenCalledExactlyOnceWith(fresh);
      expect(f.stop).not.toHaveBeenCalled();
      expect(f.closed).not.toHaveBeenCalled();
      expect(f.admitNative).not.toHaveBeenCalled();
      expect(f.resumes).toEqual([undefined]);
      expect(await f.agents.automationIdentity(f.id, 'omx')).toMatchObject({
        generation: f.selection.sourceGeneration, stockLaunchGeneration: incumbent.processLaunchGeneration, connected: true, questionOpen: scenario === 'question'
      });
    } finally {
      await f.agents.saved();
      await rm(root, { recursive: true, force: true });
    }
  });

  // only the matching source and conversation can retire their exact holder
  it('replaces only the exact matching source and resumes its existing conversation', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'rac-managed-omx-restart-')));
    const f = await stockRestartFixture(root);
    try {
      await expect(f.agents.restart(f.id, { requireConversation: true, managedOmx: { ...f.selection, sourceGeneration: 'e'.repeat(64) } })).resolves.toBe(false);
      await expect(f.agents.restart(f.id, { requireConversation: true, managedOmx: { ...f.selection, conversation: '019b0053-f4c5-7e19-8000-000000000004' } })).resolves.toBe(false);
      expect(f.preflightStockOmxResume).not.toHaveBeenCalled();
      expect(f.admitManagedOmx).not.toHaveBeenCalled();
      expect(f.stop).not.toHaveBeenCalled();
      expect(f.closed).not.toHaveBeenCalled();
      f.finish(successor);
      await expect(f.agents.restart(f.id, { requireConversation: true, managedOmx: f.selection })).resolves.toBe(true);
      const original = expect.objectContaining({ agentId: f.id, pid: 101, stockOmx: expect.objectContaining({ owner: expect.objectContaining({ threadId: thread }) }) });
      expect(f.preflightStockOmxResume).toHaveBeenCalledExactlyOnceWith(thread, original);
      expect(f.stop).toHaveBeenCalledExactlyOnceWith(original, expect.objectContaining({ id: f.id, conversationId: thread }));
      expect(f.closed).toHaveBeenCalledOnce();
      expect(f.admitNative).not.toHaveBeenCalled();
      expect(f.resumes).toEqual([undefined, thread]);
      const after = await f.agents.automationIdentity(f.id, 'omx');
      expect(after).toMatchObject({ connected: true, stockLaunchGeneration: target.generation, stockContextClass: target.contextClass, version: target.version });
      expect(after?.generation).not.toBe(f.selection.sourceGeneration);
    } finally {
      await f.agents.saved();
      await rm(root, { recursive: true, force: true });
    }
  });
});
