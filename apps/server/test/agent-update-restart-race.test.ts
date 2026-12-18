import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { StructuredAgents, type StructuredProcesses } from '../src/transports/structured-agents.js';
import { structuredAdapterFor } from '../src/adapters/registry.js';
import type { StructuredConnection, StructuredEvent } from '../src/transports/structured.js';
import type { NativeQuestionProcessCompatibility } from '../src/agent-compatibility/contracts.js';
import { AgentUpdateManagedGate } from '../src/agent-updates/managed-gate.js';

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
