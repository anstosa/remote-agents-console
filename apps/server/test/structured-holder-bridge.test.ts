import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StructuredAgents, holderProcesses, type HolderRef, type HolderWindows, type StructuredProcesses } from '../src/transports/structured-agents.js';
import { NativeQuestionAdmissionError } from '../src/agent-compatibility/service.js';
import { launchTmuxAgent } from '../src/transports/tmux.js';
import type { StructuredEvent } from '../src/transports/structured.js';
import * as privateFiles from '../src/settings/files.js';

const hostTmuxDirectory = process.env.RAC_HOST_TMUX_DIR;
const roots: string[] = [];
// restore the process-wide bridge marker after path-boundary tests
afterEach(async () => {
  if (hostTmuxDirectory === undefined) delete process.env.RAC_HOST_TMUX_DIR; else process.env.RAC_HOST_TMUX_DIR = hostTmuxDirectory;
  // remove only persistence fixtures this suite made
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

// bridged child pids belong to the host namespace and must never be signalled from the container
describe('a bridged structured holder', () => {
  // a missing compatibility runtime must never create a managed native child
  it.each(['codex', 'omx'] as const)('refuses unproved %s before opening any holder', async kind => {
    const openHolderWindow = vi.fn(async () => undefined);
    const windows: HolderWindows = { openHolderWindow, captureHolder: async () => undefined, holderRunning: async () => false, closeHolder: async () => {} };
    const configured = { program: '/host/codex', args: [], env: {}, launchable: true };
    const place = { id: 'proj:/work', kind: 'directory' as const, projectId: 'proj', label: 'Work', home: '/work' };
    await expect(holderProcesses(windows, { codex: configured, omx: configured }).start({ id: 'unproved', kind, place, sandboxed: false, nonce: 'nonce' }, () => {})).rejects.toMatchObject({ reason: 'native_runtime_unavailable' });
    expect(openHolderWindow).not.toHaveBeenCalled();
  });

  // expose exact bounded creation failure after cleaning the provisional record
  it('reports a native creation-stage refusal without waiting or retaining a provisional Agent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-stage-launch-'));
    roots.push(root);
    const { NativeStructuredLaunchError } = await import('../src/transports/native-launch-error.js');
    const processes: StructuredProcesses = { start: async () => { throw new NativeStructuredLaunchError('native_holder_open_failed'); }, attach: async () => undefined, stderr: async () => undefined, stop: async () => {} };
    const agents = new StructuredAgents(processes, { file: join(root, 'agents.json') });
    const place = { id: 'proj:/work', kind: 'directory' as const, projectId: 'proj', label: 'Work', home: '/work' };
    const wait = vi.fn(async () => undefined);
    const result = await launchTmuxAgent(wait, new Set(), () => true, async () => await agents.launch(place, 'codex') !== undefined);
    expect(result).toEqual({ failure: 'refused', error: 'native_holder_open_failed' });
    expect(wait).not.toHaveBeenCalled();
    expect(await agents.agents()).toEqual([]);
  });

  // the ordinary launch outcome must retain the reviewed trust action without creating a child
  it('reports an automatic OMX trust refusal through the launch boundary', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-trust-launch-'));
    roots.push(root);
    const openHolderWindow = vi.fn(async () => undefined);
    const windows: HolderWindows = { openHolderWindow, captureHolder: async () => undefined, holderRunning: async () => false, closeHolder: async () => {} };
    const configured = { program: '/host/codex', args: [], env: {}, launchable: true };
    const place = { id: 'proj:/work', kind: 'directory' as const, projectId: 'proj', label: 'Work', home: '/work' };
    const prepareLaunch = vi.fn(async () => ({ state: 'refused', readiness: { state: 'unavailable', reason: 'omx_hook_trust_required' } }));
    const agents = new StructuredAgents(holderProcesses(windows, { codex: configured, omx: configured }, undefined, undefined, undefined, { compatibility: { prepareLaunch } } as never), { file: join(root, 'agents.json') });
    const wait = vi.fn(async () => undefined);
    await expect(launchTmuxAgent(wait, new Set(), () => true, async () => await agents.launch(place, 'omx') !== undefined)).resolves.toEqual({ failure: 'refused', error: 'omx_hook_trust_required' });
    expect(openHolderWindow).not.toHaveBeenCalled();
    expect(prepareLaunch).toHaveBeenCalledOnce();
    expect(wait).not.toHaveBeenCalled();
    expect(await agents.agents()).toEqual([]);
  });

  // trusted hook metadata must still refuse a new OMX launch without its native workflow contract
  it('reports unproved OMX workflow ownership before opening a holder', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-omx-workflow-launch-'));
    roots.push(root);
    const openHolderWindow = vi.fn(async () => undefined);
    const windows: HolderWindows = { openHolderWindow, captureHolder: async () => undefined, holderRunning: async () => false, closeHolder: async () => {} };
    const configured = { program: '/host/codex', args: [], env: {}, launchable: true };
    const place = { id: 'proj:/work', kind: 'directory' as const, projectId: 'proj', label: 'Work', home: '/work' };
    const prepareLaunch = vi.fn(async () => ({ state: 'refused', readiness: { state: 'unavailable', reason: 'omx_workflow_launch_unproved' } }));
    const agents = new StructuredAgents(holderProcesses(windows, { codex: configured, omx: configured }, undefined, undefined, undefined, { compatibility: { prepareLaunch } } as never), { file: join(root, 'agents.json') });
    expect(await launchTmuxAgent(async () => undefined, new Set(), () => true, async () => await agents.launch(place, 'omx') !== undefined)).toEqual({ failure: 'refused', error: 'omx_workflow_launch_unproved' });
    expect(openHolderWindow).not.toHaveBeenCalled();
    expect(await agents.agents()).toEqual([]);
  });

  // a trust change during restart preflight must leave the current holder intact
  it('retains the existing OMX process on an actionable restart refusal', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-trust-restart-'));
    roots.push(root);
    const file = join(root, 'agents.json');
    const place = { id: 'proj:/host', kind: 'directory' as const, projectId: 'proj', label: 'Host', home: '/host' };
    const holder: HolderRef = { agentId: 'native', socket: '/shared/native.sock', pane: '%9', tmuxSocket: '/host-tmux/default', host: true, pid: 4242, startTime: '111', nativeProof: { kind: 'omx', processLaunchGeneration: 'a'.repeat(64), processProofId: 'proof_123456789012345678901234', contextClass: 'b'.repeat(64), admittedAt: new Date().toISOString() } };
    const record = { id: 'native', kind: 'omx', placeId: place.id, home: place.home, sandboxed: false, holder, lifecycle: 'live', origin: 'operator', launchedAt: 1 };
    await writeFile(file, JSON.stringify([record]), { mode: 0o600 });
    const close = vi.fn();
    const stop = vi.fn(async () => {});
    const start = vi.fn(async () => undefined);
    const processes: StructuredProcesses = { start, stop, stderr: async () => undefined, attach: async () => ({ holder, connection: { close } as never }), admitNative: async () => { throw new NativeQuestionAdmissionError('omx_hook_trust_required'); } };
    const agents = new StructuredAgents(processes, { file });
    agents.usePlaces(async () => place);
    await agents.reattach();
    await expect(agents.restart('native')).rejects.toMatchObject({ reason: 'omx_hook_trust_required' });
    expect(start).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect((await agents.agent('native'))?.structured?.lifecycle).toBe('live');
    expect(JSON.parse(await readFile(file, 'utf8'))[0].holder).toEqual(holder);
  });

  // a failed exact-holder stop must not erase the authority or pending native question
  it('retains native close authority when the host refuses to retire a waiting child', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-close-'));
    roots.push(root);
    const file = join(root, 'structured-agents.json');
    const holder: HolderRef = { agentId: 'native', socket: '/shared/native.sock', pane: '%9', tmuxSocket: '/host-tmux/default', host: true, pid: 4242, startTime: '111', nativeProof: { kind: 'codex', processLaunchGeneration: 'a'.repeat(64), processProofId: 'proof_123456789012345678901234', contextClass: 'b'.repeat(64), admittedAt: new Date().toISOString() } };
    const record = { id: 'native', kind: 'codex', placeId: 'proj:/host', home: '/host', sandboxed: false, holder, lifecycle: 'live', origin: 'operator', launchedAt: 1, conversationId: 'thread' };
    await writeFile(file, JSON.stringify([record]), { mode: 0o600 });
    const close = vi.fn();
    const stop = vi.fn(async () => { throw new Error('stop refused'); });
    const processes: StructuredProcesses = { start: async () => undefined, stderr: async () => undefined, stop, attach: async (_holder, _kind, emit) => {
      emit({ type: 'conversation', id: 'thread' });
      emit({ type: 'question', question: { id: 'pending-native', text: 'Choose', field: { kind: 'choice', choices: ['Blue', 'Green'] }, nativeFields: [{ id: 'colour', header: 'Colour', question: 'Choose', options: [{ label: 'Blue', description: '' }, { label: 'Green', description: '' }], isOther: false, isSecret: false }] } });
      return { holder, connection: { close } as never };
    } };
    const agents = new StructuredAgents(processes, { file });
    await agents.reattach();
    expect((await agents.agent('native'))?.question?.id).toBe('pending-native');
    await expect(agents.close('native')).rejects.toThrow('stop refused');
    expect(close).not.toHaveBeenCalled();
    expect(await agents.has('native')).toBe(true);
    expect((await agents.agent('native'))?.question?.id).toBe('pending-native');
    expect(JSON.parse(await readFile(file, 'utf8'))[0].holder.nativeProof).toEqual(holder.nativeProof);
    const restarted = new StructuredAgents(processes, { file });
    await restarted.reattach();
    expect((await restarted.agent('native'))?.question?.id).toBe('pending-native');
  });

  // only a proved absent holder may settle a lost native connection
  it.each([true, false, undefined])('classifies refused native reattachment with holder liveness %s', async running => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-reattach-loss-'));
    roots.push(root);
    const file = join(root, 'agents.json');
    const holder: HolderRef = { agentId: 'native', socket: '/shared/native.sock', pane: '%9', tmuxSocket: '/host-tmux/default', host: true, pid: 4242, startTime: '111', nativeProof: { kind: 'omx', processLaunchGeneration: 'a'.repeat(64), processProofId: 'proof_123456789012345678901234', contextClass: 'b'.repeat(64), admittedAt: new Date().toISOString() } };
    const record = { id: 'native', kind: 'omx', placeId: 'proj:/host', home: '/host', sandboxed: false, holder, lifecycle: 'live', origin: 'operator', launchedAt: 1, conversationId: 'thread', processGeneration: 2, turnRevision: 3, turnEventRevision: 4, turnNativeId: 'turn', turnNativeRevision: 3, turnConversationId: 'thread', turnState: 'working' };
    await writeFile(file, JSON.stringify([record]), { mode: 0o600 });
    const start = vi.fn(async () => undefined);
    const stop = vi.fn(async () => {});
    // a failed liveness check proves neither exit nor continued running
    const holderRunning = vi.fn(async () => {
      if (running === undefined) throw new Error('host unavailable');
      return running;
    });
    const agents = new StructuredAgents({ start, stop, holderRunning, stderr: async () => undefined, attach: async () => undefined }, { file });
    await agents.reattach();
    const view = await agents.agent('native');
    expect(view?.structured?.lifecycle).toBe(running === false ? 'exited' : 'failed');
    expect(holderRunning).toHaveBeenCalledExactlyOnceWith(holder);
    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    const saved = JSON.parse(await readFile(file, 'utf8'))[0];
    expect(saved).toMatchObject({ holder, conversationId: 'thread', processGeneration: 2, turnRevision: 3, turnNativeId: 'turn', turnNativeRevision: 3, turnConversationId: 'thread', turnEventRevision: 5, turnState: running === false ? 'idle' : 'unknown' });
    // unresolved work stays held rather than being treated as a completed turn
    if (running !== false) {
      expect(saved.turnUncertain).toBe(true);
      expect(view?.attention).toBe('working');
      expect(await agents.turns.externalReset?.('native')).toBe(false);
      expect(await agents.turns.latestAnswer?.('native')).toBeUndefined();
    }
  });

  // a pre-adoption protocol loss must fence late events and the returned connection
  it('cannot adopt a native connection that died during replay', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-reattach-race-'));
    roots.push(root);
    const file = join(root, 'agents.json');
    const holder: HolderRef = { agentId: 'native', socket: '/shared/native.sock', pane: '%9', tmuxSocket: '/host-tmux/default', host: true, pid: 4242, startTime: '111', nativeProof: { kind: 'codex', processLaunchGeneration: 'a'.repeat(64), processProofId: 'proof_123456789012345678901234', contextClass: 'b'.repeat(64), admittedAt: new Date().toISOString() } };
    const record = { id: 'native', kind: 'codex', placeId: 'proj:/host', home: '/host', sandboxed: false, holder, lifecycle: 'live', origin: 'operator', launchedAt: 1, conversationId: 'thread', processGeneration: 2, turnState: 'working' };
    await writeFile(file, JSON.stringify([record]), { mode: 0o600 });
    const close = vi.fn();
    const stop = vi.fn(async () => {});
    const start = vi.fn(async () => undefined);
    let emit: (event: StructuredEvent) => void = () => {};
    let verify!: (running: boolean) => void;
    const running = new Promise<boolean>(resolve => { verify = resolve; });
    const processes: StructuredProcesses = {
      start, stop, stderr: async () => undefined, holderRunning: async () => running,
      attach: async (_holder, _kind, events) => {
        emit = events;
        emit({ type: 'exited' });
        return { holder, connection: { close } as never };
      }
    };
    const agents = new StructuredAgents(processes, { file });
    await agents.reattach();
    expect(close).toHaveBeenCalledOnce();
    // a late notification cannot change the selected thread or settle work
    emit({ type: 'conversation', id: 'wrong-thread' });
    emit({ type: 'turn', turn: { type: 'aborted' } });
    verify(true);
    await vi.waitFor(async () => {
      expect((await agents.agent('native'))?.structured?.lifecycle).toBe('failed');
      expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({ holder, conversationId: 'thread', processGeneration: 2, turnState: 'unknown', turnUncertain: true });
    });
    expect(await agents.workspaceIdentity('native')).toBeUndefined();
    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });

  // an already adopted native channel can also disappear while its holder survives
  it('keeps the exact holder after an established native connection is lost', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-channel-loss-'));
    roots.push(root);
    const file = join(root, 'agents.json');
    const holder: HolderRef = { agentId: 'native', socket: '/shared/native.sock', pane: '%9', tmuxSocket: '/host-tmux/default', host: true, pid: 4242, startTime: '111', nativeProof: { kind: 'codex', processLaunchGeneration: 'a'.repeat(64), processProofId: 'proof_123456789012345678901234', contextClass: 'b'.repeat(64), admittedAt: new Date().toISOString() } };
    await writeFile(file, JSON.stringify([{ id: 'native', kind: 'codex', placeId: 'proj:/host', home: '/host', sandboxed: false, holder, lifecycle: 'live', origin: 'operator', launchedAt: 1, conversationId: 'thread', processGeneration: 2, turnState: 'working', turnNativeId: 'turn' }]), { mode: 0o600 });
    const close = vi.fn();
    const stop = vi.fn(async () => {});
    const start = vi.fn(async () => undefined);
    let emit: (event: StructuredEvent) => void = () => {};
    const agents = new StructuredAgents({
      start, stop, stderr: async () => undefined, holderRunning: async () => true,
      attach: async (_holder, _kind, events) => {
        emit = events;
        emit({ type: 'conversation', id: 'thread' });
        return { holder, connection: { close } as never };
      },
    }, { file });
    await agents.reattach();
    expect((await agents.agent('native'))?.structured?.lifecycle).toBe('live');
    emit({ type: 'exited' });
    await vi.waitFor(async () => {
      expect((await agents.agent('native'))?.structured?.lifecycle).toBe('failed');
      expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({ holder, conversationId: 'thread', processGeneration: 2, turnState: 'unknown', turnNativeId: 'turn', turnUncertain: true });
    });
    expect(close).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect((await agents.transcript('native', 50))?.items.some(item => item.kind === 'settled')).toBe(false);
  });

  // a surviving legacy holder is offered for recovery without automatic protocol contact
  it.each([
    { lifecycle: 'exited', running: true },
    { lifecycle: 'exited', running: undefined },
    { lifecycle: 'failed', running: true },
    { lifecycle: 'failed', running: undefined }
  ])('projects a disconnected $lifecycle native holder when liveness is $running', async ({ lifecycle, running }) => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-reconnect-offer-'));
    roots.push(root);
    const file = join(root, 'agents.json');
    const holder: HolderRef = { agentId: 'native', socket: '/shared/native.sock', pane: '%9', tmuxSocket: '/host-tmux/default', host: true, pid: 4242, startTime: '111', nativeProof: { kind: 'codex', processLaunchGeneration: 'a'.repeat(64), processProofId: 'proof_123456789012345678901234', contextClass: 'b'.repeat(64), admittedAt: new Date().toISOString() } };
    const record = { id: 'native', kind: 'codex', placeId: 'proj:/host', home: '/host', sandboxed: false, holder, lifecycle, origin: 'operator', launchedAt: 1, conversationId: 'thread', processGeneration: 2, turnState: 'unknown', turnUncertain: true };
    await writeFile(file, JSON.stringify([record]), { mode: 0o600 });
    const start = vi.fn(async () => undefined);
    const stop = vi.fn(async () => {});
    const attach = vi.fn(async () => undefined);
    const holderRunning = vi.fn(async () => {
      // an unavailable check proves neither holder death nor permission to relaunch
      if (running === undefined) throw new Error('host unavailable');
      return running;
    });
    const agents = new StructuredAgents({ start, stop, attach, holderRunning, stderr: async () => undefined }, { file });
    await agents.reattach();

    expect(await agents.agent('native')).toMatchObject({ attention: 'working', structured: { lifecycle: 'failed', nativeHolderReconnect: true } });
    await expect(agents.resume('native')).resolves.toBe(false);
    expect(attach).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({ lifecycle, holder, conversationId: 'thread', processGeneration: 2, turnState: 'unknown', turnUncertain: true });

    // a disconnected close requires the exact displayed holder generation
    const key = (await agents.agent('native'))!.recoveryProcessKey!;
    await expect(agents.turns.closeOperator?.('native')).resolves.toBe(false);
    await expect(agents.turns.closeOperator?.('native', 'stale-key')).resolves.toBe(false);
    // explicit close retires only the retained holder even when its last turn is uncertain
    await expect(agents.turns.closeOperator?.('native', key)).resolves.toBe(true);
    await expect(agents.reconnectHolder('native', key)).resolves.toBe(false);
    expect(stop).toHaveBeenCalledExactlyOnceWith(holder, expect.objectContaining({ id: 'native', holder }));
    expect(attach).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(await agents.has('native')).toBe(false);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual([]);
  });

  // recovery requires the opaque identity projected for this exact disconnected process
  it('refuses a stale native holder recovery key without contacting its process', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-reconnect-stale-'));
    roots.push(root);
    const file = join(root, 'agents.json');
    const holder: HolderRef = { agentId: 'native', socket: '/shared/native.sock', pane: '%9', tmuxSocket: '/host-tmux/default', host: true, pid: 4242, startTime: '111', nativeProof: { kind: 'codex', processLaunchGeneration: 'a'.repeat(64), processProofId: 'proof_123456789012345678901234', contextClass: 'b'.repeat(64), admittedAt: new Date().toISOString() } };
    await writeFile(file, JSON.stringify([{ id: 'native', kind: 'codex', placeId: 'proj:/host', home: '/host', sandboxed: false, holder, lifecycle: 'failed', origin: 'operator', launchedAt: 1, conversationId: 'thread', processGeneration: 2, turnState: 'unknown', turnUncertain: true }]), { mode: 0o600 });
    const start = vi.fn(async () => undefined);
    const stop = vi.fn(async () => {});
    const attach = vi.fn(async () => undefined);
    const agents = new StructuredAgents({ start, stop, attach, holderRunning: async () => true, stderr: async () => undefined }, { file });
    await agents.reattach();

    await expect(agents.reconnectHolder('native', 'stale-key')).resolves.toBe(false);
    expect(attach).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect((await agents.agent('native'))?.structured?.nativeHolderReconnect).toBe(true);
  });

  // exact replay reconciliation restores the existing holder and its pending native question
  it('reconnects the exact native holder without replacing its process', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-reconnect-success-'));
    roots.push(root);
    const file = join(root, 'agents.json');
    const holder: HolderRef = { agentId: 'native', socket: '/shared/native.sock', pane: '%9', tmuxSocket: '/host-tmux/default', host: true, pid: 4242, startTime: '111', nativeProof: { kind: 'codex', processLaunchGeneration: 'a'.repeat(64), processProofId: 'proof_123456789012345678901234', contextClass: 'b'.repeat(64), admittedAt: new Date().toISOString() } };
    await writeFile(file, JSON.stringify([{ id: 'native', kind: 'codex', placeId: 'proj:/host', home: '/host', sandboxed: false, holder, lifecycle: 'failed', reason: 'disconnected', origin: 'operator', launchedAt: 1, conversationId: 'thread', processGeneration: 2, turnRevision: 3, turnEventRevision: 4, turnState: 'working', turnUncertain: true, turnNativeId: 'turn', turnNativeRevision: 3, turnConversationId: 'thread' }]), { mode: 0o600 });
    const close = vi.fn();
    const reconcileNative = vi.fn(async () => true);
    const start = vi.fn(async () => undefined);
    const stop = vi.fn(async () => {});
    const attach = vi.fn(async (_holder: HolderRef, _kind: string, emit: (event: StructuredEvent) => void) => {
      emit({ type: 'conversation', id: 'thread' });
      emit({ type: 'history', conversationId: 'thread', activePrompt: true, items: [{ id: 'turn', kind: 'message', role: 'user', text: 'Choose' }] });
      emit({ type: 'question', question: { id: 'pending-native', text: 'Choose', field: { kind: 'choice', choices: ['Blue', 'Green'] }, nativeFields: [{ id: 'colour', header: 'Colour', question: 'Choose', options: [{ label: 'Blue', description: '' }, { label: 'Green', description: '' }], isOther: false, isSecret: false }] } });
      return { holder, connection: { close, reconcileNative } as never };
    });
    const agents = new StructuredAgents({ start, stop, attach, holderRunning: async () => true, stderr: async () => undefined }, { file });
    await agents.reattach();
    const key = (await agents.agent('native'))!.recoveryProcessKey!;

    await expect(agents.reconnectHolder('native', key)).resolves.toBe(true);
    expect(reconcileNative).toHaveBeenCalledExactlyOnceWith('thread');
    expect(close).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(await agents.agent('native')).toMatchObject({ attention: 'question', question: { id: 'pending-native' }, structured: { lifecycle: 'live' } });
    // a stale disconnected close cannot stop a holder after reconnect wins
    await expect(agents.turns.closeOperator?.('native', key)).resolves.toBe(false);
    await expect(agents.turns.closeOperator?.('native')).resolves.toBe(false);
    expect(stop).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect((await agents.agent('native'))?.structured?.nativeHolderReconnect).toBeUndefined();
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({ lifecycle: 'live', holder, conversationId: 'thread', processGeneration: 2, turnNativeId: 'turn', turnNativeRevision: 3, turnConversationId: 'thread' });
  });

  // exact OMX occupancy neither adopts an old terminal row nor fabricates a new one
  it.each([
    { history: 'completed and uncertain', settled: true, uncertain: true, previewAnswer: undefined },
    { history: 'unfinished and uncertain', settled: false, uncertain: true, previewAnswer: undefined },
    { history: 'unfinished and previously known', settled: false, uncertain: false, previewAnswer: undefined },
    { history: 'unfinished after a completed answer', settled: false, uncertain: false, previewAnswer: 'Earlier completed answer' }
  ])('restores active OMX occupancy across $history display history and an exact idle notice', async ({ settled, uncertain, previewAnswer }) => {
    const root = await mkdtemp(join(tmpdir(), 'rac-omx-reconnect-occupancy-'));
    roots.push(root);
    const file = join(root, 'agents.json');
    const holder: HolderRef = { agentId: 'native', socket: '/shared/native.sock', pane: '%9', tmuxSocket: '/host-tmux/default', host: true, pid: 4242, startTime: '111', nativeProof: { kind: 'omx', processLaunchGeneration: 'a'.repeat(64), processProofId: 'proof_123456789012345678901234', contextClass: 'b'.repeat(64), admittedAt: new Date().toISOString() } };
    const frontier = { turnRevision: 3, turnEventRevision: 4, turnState: 'working', turnUncertain: uncertain, turnNativeId: 'old-prompt', turnNativeRevision: 3, turnConversationId: 'thread' };
    const calendarActivity = previewAnswer === undefined ? undefined : { activityId: 'calendar-b', clientUserMessageId: 'client-b', conversationId: 'thread', processGeneration: 2, turnId: 'B' };
    await writeFile(file, JSON.stringify([{ id: 'native', kind: 'omx', placeId: 'proj:/host', home: '/host', sandboxed: false, holder, lifecycle: 'failed', reason: 'disconnected', origin: 'operator', launchedAt: 1, conversationId: 'thread', processGeneration: 2, calendarActivity, ...frontier }]), { mode: 0o600 });
    const priorCompletion = { id: 'earlier-turn:settled', kind: 'settled', outcome: 'done' } as const;
    const terminalRows = settled ? [{ id: 'old-turn:settled', kind: 'settled', outcome: 'done' } as const] : [];
    let notify!: (event: StructuredEvent) => void;
    const deliver = vi.fn(async () => 'started' as const);
    const cursor = vi.fn(() => 91);
    const attach = vi.fn(async (_holder: HolderRef, _kind: string, emit: (event: StructuredEvent) => void) => {
      notify = emit;
      emit({ type: 'conversation', id: 'thread' });
      emit({ type: 'native-thread-status', conversationId: 'thread', working: true });
      emit({ type: 'history', conversationId: 'thread', nativeDisplayOnly: true, activePrompt: true, previewAnswer, items: [
        ...(previewAnswer === undefined ? [] : [{ id: 'earlier-answer', kind: 'message', role: 'assistant', text: previewAnswer } as const, priorCompletion]),
        { id: 'old-prompt', kind: 'message', role: 'user', text: 'Earlier prompt' },
        ...terminalRows,
        { id: 'live-goal-text', kind: 'message', role: 'assistant', text: 'Goal in progress' }
      ] });
      return { holder, cursor, connection: { close: vi.fn(), deliver, reconcileNative: async () => true } as never };
    });
    const agents = new StructuredAgents({ start: async () => undefined, stop: async () => {}, attach, holderRunning: async () => true, stderr: async () => undefined }, { file });
    const receivedCalendar: string[] = [];
    const calendarResolution = Promise.withResolvers<void>();
    const invalidateCalendar = vi.fn(async () => {});
    // hold calendar resolution until the test has observed the delivery fence
    agents.useCalendarLifecycle(async event => {
      receivedCalendar.push(event.type);
      // preserve terminal ordering while question resolution is pending
      if (event.type === 'question-resolved') await calendarResolution.promise;
    }, invalidateCalendar);
    await agents.reattach();
    const key = (await agents.agent('native'))!.recoveryProcessKey!;
    await expect(agents.reconnectHolder('native', key)).resolves.toBe(true);
    expect((await agents.holderProofSnapshot()).holders[0]).toMatchObject({ conversationId: 'thread', lifecycle: 'live', turnState: 'working', turnUncertain: uncertain, observed: { connected: true, working: true } });
    notify({ type: 'native-thread-status', conversationId: 'other-thread', working: false });
    expect((await agents.holderProofSnapshot()).holders[0]?.observed).toMatchObject({ working: true });
    await expect(agents.deliver('native', 'Queue this', { queued: true })).resolves.toBe('busy');

    notify({ type: 'native-thread-status', conversationId: 'thread', working: false });
    expect((await agents.holderProofSnapshot()).holders[0]).toMatchObject({ turnState: 'working', turnUncertain: uncertain, observed: { working: false, resyncing: uncertain } });
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject(frontier);
    expect((await agents.transcript('native', 50))?.items.filter(item => item.kind === 'settled')).toEqual(previewAnswer === undefined ? terminalRows : [priorCompletion]);
    expect(await agents.turns.observe((await agents.agent('native'))!, {})).toBeUndefined();
    expect(await agents.turns.externalReset('native', () => true)).toBe(!uncertain);
    // keep uncertain queue recovery pending even after exact idle
    if (uncertain) expect(await agents.turns.recoverAnswer('native', [], true)).toBe('pending');
    expect(await agents.turns.latestAnswer?.('native')).toBe(previewAnswer);
    expect(agents.hasMessageResponse('native', 'thread')).toBe(false);
    expect(deliver).not.toHaveBeenCalled();

    // a fresh goal turn cannot settle an uncertain earlier user turn
    if (uncertain) {
      const entries = [{ id: 'queue-a', text: 'Earlier prompt', createdAt: '2026-12-08T20:00:00.000Z' }];
      const terminalA = { type: 'turn', nativeTurnId: 'A', turn: { type: 'settled', message: 'Earlier answer' }, previewAnswer: 'Earlier answer', previewAnswerItemId: 'answer-a' } as const;
      notify({ type: 'turn', nativeTurnId: 'A', turn: { type: 'started' } });
      notify({ type: 'transcript', nativeTurnId: 'A', item: { id: 'old-prompt', kind: 'message', role: 'user', text: 'Earlier prompt' } });
      expect((await agents.holderProofSnapshot()).holders[0]?.turnUncertain).toBe(true);
      // compare an accepted A terminal with one held until B starts
      if (settled) notify(terminalA);
      notify({ type: 'turn', nativeTurnId: 'B', turn: { type: 'started' } });
      // a late receipt for A cannot settle the current B or release the queue
      notify({ type: 'native-lifecycle', lifecycle: { type: 'settled', conversationId: 'thread', turnId: 'A', outcome: 'done', at: 1 } });
      // a displaced public terminal is never treated as B's completion
      if (!settled) notify(terminalA);
      notify({ type: 'transcript', nativeTurnId: 'B', item: { id: 'goal-answer', kind: 'message', role: 'assistant', text: 'Goal answer' } });
      notify({ type: 'turn', nativeTurnId: 'B', turn: { type: 'settled', message: 'Goal answer' }, previewAnswer: 'Goal answer', previewAnswerItemId: 'goal-answer' });
      await agents.saved();
      const stored = JSON.parse(await readFile(file, 'utf8'))[0];
      // preserve either A's exact answer or its unresolved queue entry
      if (settled) {
        expect(stored).toMatchObject({ ...frontier, turnState: 'idle', turnUncertain: false, turnEventRevision: frontier.turnEventRevision + 1 });
        expect(await agents.turns.recoverAnswer('native', entries, true)).toEqual({ entryId: 'queue-a', text: 'Earlier answer', correlation: 'exact' });
        expect(await agents.turns.observe((await agents.agent('native'))!, {})).toEqual(terminalA.turn);
        expect(cursor).not.toHaveBeenCalled();
      } else {
        expect((await agents.holderProofSnapshot()).holders[0]).toMatchObject({ turnState: 'working', turnUncertain: true, observed: { working: false, resyncing: true } });
        expect(stored).toMatchObject(frontier);
        expect(await agents.turns.observe((await agents.agent('native'))!, {})).toBeUndefined();
        expect(await agents.turns.externalReset('native', () => true)).toBe(false);
        expect(await agents.turns.recoverAnswer('native', entries, true)).toBe('pending');
        expect(await agents.turns.latestAnswer?.('native')).toBeUndefined();
        await expect(agents.deliver('native', 'Queue this', { queued: true })).resolves.toBe('busy');
        expect(deliver).not.toHaveBeenCalled();
        expect(cursor).not.toHaveBeenCalled();
      }
    }

    // live completion selects only its own output and settles calendar before another delivery
    if (calendarActivity !== undefined) {
      notify({ type: 'turn', nativeTurnId: 'B', turn: { type: 'started' } });
      notify({ type: 'transcript', nativeTurnId: 'B', item: { id: 'prompt-b', kind: 'message', role: 'user', text: 'Fresh prompt' } });
      notify({ type: 'transcript', nativeTurnId: 'A', item: { id: 'live-goal-text', kind: 'message', role: 'assistant', text: 'Late A snapshot' } });
      notify({ type: 'transcript', nativeTurnId: 'B', item: { id: 'answer-b', kind: 'message', role: 'assistant', text: 'Fresh answer B' } });
      notify({ type: 'transcript', nativeTurnId: 'A', item: { id: 'live-goal-text', kind: 'message', role: 'assistant', text: 'Late A snapshot plus delta' } });
      expect(await agents.turns.previewOutput?.('native', 10)).toMatchObject({ text: 'Fresh answer B' });
      expect(await agents.transcriptItem('native', 'live-goal-text')).toMatchObject({ text: 'Late A snapshot plus delta' });
      expect(agents.hasMessageResponse('native', 'thread')).toBe(false);
      await expect(agents.deliver('native', 'Next prompt')).resolves.toBe('busy');
      expect(cursor).not.toHaveBeenCalled();

      notify({ type: 'native-lifecycle', lifecycle: { type: 'question-resolved', conversationId: 'thread', turnId: 'B', requestId: 'q-b', itemId: 'question-b', at: 1 } });
      notify({ type: 'native-lifecycle', lifecycle: { type: 'settled', conversationId: 'thread', turnId: 'B', outcome: 'done', at: 2 } });
      expect(cursor).not.toHaveBeenCalled();
      notify({ type: 'turn', nativeTurnId: 'B', turn: { type: 'settled', message: 'Fresh answer B' }, previewAnswer: 'Fresh answer B', previewAnswerItemId: 'answer-b' });
      expect(cursor).not.toHaveBeenCalled();
      expect(agents.hasMessageResponse('native', 'thread')).toBe(true);
      expect(await agents.turns.latestAnswer?.('native')).toBe('Fresh answer B');
      expect(await agents.turns.previewAnswer?.('native')).toBe('Fresh answer B');
      // missing or invalid tags cannot inherit the proved answer item's identity
      for (const nativeTurnId of [undefined, '\n']) {
        notify({ type: 'transcript', nativeTurnId, item: { id: 'answer-b', kind: 'message', role: 'assistant', text: 'Unattributed replacement' } });
        expect(agents.hasMessageResponse('native', 'thread')).toBe(false);
        notify({ type: 'transcript', nativeTurnId: 'B', item: { id: 'answer-b', kind: 'message', role: 'assistant', text: 'Fresh answer B' } });
        expect(agents.hasMessageResponse('native', 'thread')).toBe(false);
        expect(await agents.turns.previewAnswer?.('native')).toBe('Fresh answer B');
      }
      const next = agents.deliver('native', 'Next prompt');
      try {
        await vi.waitFor(() => expect(receivedCalendar).toEqual(['question-resolved']));
        expect(deliver).not.toHaveBeenCalled();
        expect(invalidateCalendar).not.toHaveBeenCalled();
      } finally {
        calendarResolution.resolve();
      }
      await expect(next).resolves.toBe('started');
      expect(receivedCalendar).toEqual(['question-resolved', 'settled']);
      expect(deliver).toHaveBeenCalledOnce();
      expect(invalidateCalendar).not.toHaveBeenCalled();
    }
    await agents.saved();
  });

  // later buffered frames cannot widen an earlier retained terminal's checkpoint
  it('preserves the replay cursor for a successor read before the prior terminal was applied', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-omx-reconnect-cursor-'));
    roots.push(root);
    const file = join(root, 'agents.json');
    const initialRead = 20;
    const holder: HolderRef = { agentId: 'native', socket: '/shared/native.sock', pane: '%9', tmuxSocket: '/host-tmux/default', host: true, pid: 4242, startTime: '111', read: initialRead, nativeProof: { kind: 'omx', processLaunchGeneration: 'a'.repeat(64), processProofId: 'proof_123456789012345678901234', contextClass: 'b'.repeat(64), admittedAt: new Date().toISOString() } };
    const activity = { activityId: 'calendar-a', clientUserMessageId: 'client-a', conversationId: 'thread', processGeneration: 2, turnId: 'A' };
    await writeFile(file, JSON.stringify([{ id: 'native', kind: 'omx', placeId: 'proj:/host', home: '/host', sandboxed: false, holder, lifecycle: 'failed', origin: 'operator', launchedAt: 1, conversationId: 'thread', processGeneration: 2, turnRevision: 3, turnEventRevision: 4, turnState: 'working', turnUncertain: true, turnNativeId: 'prompt-a', turnNativeRevision: 3, turnConversationId: 'thread', calendarActivity: activity }]), { mode: 0o600 });
    const frames: Extract<StructuredEvent, { type: 'turn' | 'transcript' }>[] = [
      { type: 'turn', nativeTurnId: 'A', turn: { type: 'started' } },
      { type: 'transcript', nativeTurnId: 'A', item: { id: 'prompt-a', kind: 'message', role: 'user', text: 'Prompt A' } },
      { type: 'turn', nativeTurnId: 'A', turn: { type: 'settled', message: 'Answer A' }, previewAnswer: 'Answer A' },
      { type: 'turn', nativeTurnId: 'B', turn: { type: 'started' } }
    ];
    const admittedStarts: string[] = [];
    let notify!: (event: StructuredEvent) => void;
    let read = initialRead;
    const cursor = vi.fn(() => read);
    const attach = vi.fn(async (selected: HolderRef, _kind: string, emit: (event: StructuredEvent) => void) => {
      notify = emit;
      read = selected.read ?? 0;
      const previouslyReconciled = admittedStarts.length > 0;
      emit({ type: 'conversation', id: 'thread' });
      emit({ type: 'history', conversationId: 'thread', nativeDisplayOnly: true, items: [] });
      // the channel can read the successor before the console adopts either terminal
      for (const [index, event] of frames.entries()) {
        const position = initialRead + index + 1;
        // model the holder's replay boundary on each new connection
        if (position <= read) continue;
        read = position;
        // keep a prior already reconciled turn out of the second live projection
        if (previouslyReconciled && event.nativeTurnId === 'A') continue;
        emit(event);
        // capture delivery of the exact successor frame into each connection
        if (event.nativeTurnId === 'B') admittedStarts.push('B');
      }
      return { holder: selected, cursor, connection: { close: vi.fn(), reconcileNative: async () => true } as never };
    });
    const agents = new StructuredAgents({ start: async () => undefined, stop: async () => {}, attach, holderRunning: async () => true, stderr: async () => undefined }, { file });
    const observeCalendar = vi.fn(async () => {});
    const invalidateCalendar = vi.fn(async () => {});
    agents.useCalendarLifecycle(observeCalendar, invalidateCalendar);
    await agents.reattach();
    await expect(agents.reconnectHolder('native', (await agents.agent('native'))!.recoveryProcessKey!)).resolves.toBe(true);
    expect(read).toBe(initialRead + frames.length);
    const entries = [{ id: 'queued-a', text: 'Prompt A', createdAt: '2026-12-08T20:00:00.000Z' }];
    expect(await agents.turns.recoverAnswer('native', entries, true)).toEqual({ entryId: 'queued-a', text: 'Answer A', correlation: 'exact' });
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({ holder: { read: initialRead }, calendarActivity: activity });
    expect(cursor).not.toHaveBeenCalled();
    expect((await agents.holderProofSnapshot()).holders[0]?.observed).toMatchObject({ working: true });

    notify({ type: 'native-lifecycle-unavailable', conversationId: 'thread', turnId: 'B', reason: 'retained-terminal-without-question-proof' });
    await new Promise(resolve => setImmediate(resolve));
    expect(invalidateCalendar).not.toHaveBeenCalled();
    notify({ type: 'native-lifecycle-unavailable', conversationId: 'thread', turnId: 'A', reason: 'reattach-terminal-without-timestamp' });
    await vi.waitFor(async () => expect(JSON.parse(await readFile(file, 'utf8'))[0].calendarActivity).toBeUndefined());
    expect(invalidateCalendar).toHaveBeenCalledExactlyOnceWith('calendar-a', 'missing_lifecycle_evidence');
    expect(observeCalendar).not.toHaveBeenCalled();
    expect((await agents.holderProofSnapshot()).holders[0]?.observed).toMatchObject({ working: true });

    notify({ type: 'exited' });
    await vi.waitFor(async () => expect((await agents.agent('native'))?.structured).toMatchObject({ lifecycle: 'failed', nativeHolderReconnect: true }));
    await expect(agents.reconnectHolder('native', (await agents.agent('native'))!.recoveryProcessKey!)).resolves.toBe(true);
    expect(attach.mock.calls.map(([selected]) => selected.read)).toEqual([initialRead, initialRead]);
    expect(admittedStarts).toEqual(['B', 'B']);
    expect((await agents.holderProofSnapshot()).holders[0]?.observed).toMatchObject({ working: true });
    await agents.saved();
  });

  // polling must not mistake a provisional controller for recovered connectivity
  it.each(['success', 'persistence failure', 'channel loss', 'holder exit'] as const)('retains disconnect during durable reconnect: %s', async outcome => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-reconnect-durable-'));
    roots.push(root);
    const file = join(root, 'agents.json');
    const holder: HolderRef = { agentId: 'native', socket: '/shared/native.sock', pane: '%9', tmuxSocket: '/host-tmux/default', host: true, pid: 4242, startTime: '111', nativeProof: { kind: 'codex', processLaunchGeneration: 'a'.repeat(64), processProofId: 'proof_123456789012345678901234', contextClass: 'b'.repeat(64), admittedAt: new Date().toISOString() } };
    await writeFile(file, JSON.stringify([{ id: 'native', kind: 'codex', placeId: 'proj:/host', home: '/host', sandboxed: false, holder, lifecycle: 'failed', origin: 'operator', launchedAt: 1, conversationId: 'thread', processGeneration: 2 }]), { mode: 0o600 });
    let emit: (event: StructuredEvent) => void = () => {};
    let holderRunning = true;
    const agents = new StructuredAgents({
      start: async () => undefined, stop: async () => {}, stderr: async () => undefined, holderRunning: async () => holderRunning,
      // supply the exact thread and its empty replay without additional frontier writes
      attach: async (_holder, _kind, events) => {
        emit = events;
        emit({ type: 'conversation', id: 'thread' });
        emit({ type: 'history', conversationId: 'thread', items: [] });
        return { holder, connection: { close: vi.fn(), reconcileNative: async () => true } as never };
      }
    }, { file });
    await agents.reattach();

    let releaseAdoption!: () => void;
    let releaseFrontier!: () => void;
    const adoption = new Promise<void>(resolve => { releaseAdoption = resolve; });
    const frontier = new Promise<void>(resolve => { releaseFrontier = resolve; });
    const write = privateFiles.writePrivate;
    // independently hold initial adoption and final replay persistence
    const persist = vi.spyOn(privateFiles, 'writePrivate')
      .mockImplementationOnce(async (...args) => { await adoption; await write(...args); })
      .mockImplementationOnce(write)
      .mockImplementationOnce(async (...args) => {
        await frontier;
        // let classification record the failure using the normal next write
        if (outcome === 'persistence failure') throw new Error('fixture replay persistence failure');
        await write(...args);
      });

    const key = (await agents.agent('native'))!.recoveryProcessKey!;
    const reconnect = agents.reconnectHolder('native', key);
    try {
      await vi.waitFor(() => expect(persist).toHaveBeenCalledTimes(1));
      expect(await agents.agent('native')).toMatchObject({ structured: { lifecycle: 'failed', nativeHolderReconnect: true } });
      releaseAdoption();
      await vi.waitFor(() => expect(persist).toHaveBeenCalledTimes(3));
      expect(await agents.agent('native')).toMatchObject({ structured: { lifecycle: 'failed', nativeHolderReconnect: true } });
      // a transport loss during the final write must win over the older success path
      if (outcome === 'channel loss' || outcome === 'holder exit') {
        holderRunning = outcome !== 'holder exit';
        emit({ type: 'exited' });
      }
      releaseFrontier();
      await expect(reconnect).resolves.toBe(outcome === 'success');
      await agents.saved();
      const agent = await agents.agent('native');
      expect(agent?.structured?.lifecycle).toBe(outcome === 'success' ? 'live' : outcome === 'holder exit' ? 'exited' : 'failed');
      expect(agent?.structured?.nativeHolderReconnect).toBe(outcome === 'success' || outcome === 'holder exit' ? undefined : true);
    } finally {
      // release both barriers even when an assertion fails
      releaseAdoption();
      releaseFrontier();
      await reconnect;
      await agents.saved();
      persist.mockRestore();
    }
  });

  // stalled transport recovery releases admission without replacing or answering the holder
  it.each(['liveness', 'attach', 'reconcile'] as const)('bounds stalled native reconnect %s and permits a fresh retry', async phase => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-reconnect-timeout-'));
    roots.push(root);
    const file = join(root, 'agents.json');
    const holder: HolderRef = { agentId: 'native', socket: '/shared/native.sock', pane: '%9', tmuxSocket: '/host-tmux/default', host: true, pid: 4242, startTime: '111', nativeProof: { kind: 'codex', processLaunchGeneration: 'a'.repeat(64), processProofId: 'proof_123456789012345678901234', contextClass: 'b'.repeat(64), admittedAt: new Date().toISOString() } };
    const record = { id: 'native', kind: 'codex', placeId: 'proj:/host', home: '/host', sandboxed: false, holder, lifecycle: 'failed', reason: 'disconnected', origin: 'operator', launchedAt: 1, conversationId: 'thread', processGeneration: 2, turnState: 'unknown', turnUncertain: true };
    await writeFile(file, JSON.stringify([record]), { mode: 0o600 });
    let release!: () => void;
    // retain a transport operation beyond the recovery deadline
    const gate = new Promise<void>(resolve => { release = resolve; });
    let block = false;
    const close = vi.fn();
    const start = vi.fn(async () => undefined);
    const stop = vi.fn(async () => {});
    const holderRunning = vi.fn(async () => {
      // a late absence result cannot settle a timed out recovery
      if (block && phase === 'liveness') { await gate; return false; }
      return true;
    });
    const attach = vi.fn(async (_holder: HolderRef, _kind: string, emit: (event: StructuredEvent) => void) => {
      const stalled = block;
      // simulate a provider returning a connection after its attempt expired
      if (stalled && phase === 'attach') await gate;
      emit({ type: 'conversation', id: 'thread' });
      emit({ type: 'history', conversationId: 'thread', activePrompt: false, items: [] });
      // only this provisional client is closed on timeout
      return { holder, connection: { close, reconcileNative: async () => {
        // a native handshake is transport work rather than a question deadline
        if (stalled && phase === 'reconcile') await gate;
        return true;
      } } as never };
    });
    const agents = new StructuredAgents({ start, stop, attach, holderRunning, stderr: async () => undefined }, { file, reconnectTimeoutMs: 20 });
    await agents.reattach();
    block = true;
    const key = (await agents.agent('native'))!.recoveryProcessKey!;
    const pending = agents.reconnectHolder('native', key);
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        pending,
        // make a missing deadline fail without leaving the suite hung
        new Promise<string>(resolve => { watchdog = setTimeout(() => resolve('stuck'), 200); })
      ]);
      expect(result).toBe(false);
      expect(await agents.agent('native')).toMatchObject({ structured: { lifecycle: 'failed', nativeHolderReconnect: true } });
      block = false;
      const retryKey = (await agents.agent('native'))!.recoveryProcessKey!;
      await expect(agents.reconnectHolder('native', retryKey)).resolves.toBe(true);
      // a late first attempt cannot displace the already recovered connection
      release();
      await new Promise(resolve => setImmediate(resolve));
      expect(await agents.agent('native')).toMatchObject({ structured: { lifecycle: 'live' } });
      expect(close).toHaveBeenCalledTimes(phase === 'liveness' ? 0 : 1);
      expect(start).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
      expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({ holder, conversationId: 'thread', processGeneration: 2 });
    } finally {
      clearTimeout(watchdog);
      block = false;
      release();
      await pending;
    }
  });

  // a changed holder identity cannot borrow the persisted process authority
  it('rejects a replacement holder returned during native reconnect', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-reconnect-changed-'));
    roots.push(root);
    const file = join(root, 'agents.json');
    const holder: HolderRef = { agentId: 'native', socket: '/shared/native.sock', pane: '%9', tmuxSocket: '/host-tmux/default', host: true, pid: 4242, startTime: '111', nativeProof: { kind: 'codex', processLaunchGeneration: 'a'.repeat(64), processProofId: 'proof_123456789012345678901234', contextClass: 'b'.repeat(64), admittedAt: new Date().toISOString() } };
    await writeFile(file, JSON.stringify([{ id: 'native', kind: 'codex', placeId: 'proj:/host', home: '/host', sandboxed: false, holder, lifecycle: 'failed', origin: 'operator', launchedAt: 1, conversationId: 'thread', processGeneration: 2 }]), { mode: 0o600 });
    const close = vi.fn();
    const start = vi.fn(async () => undefined);
    const stop = vi.fn(async () => {});
    const attach = vi.fn(async (_holder: HolderRef, _kind: string, emit: (event: StructuredEvent) => void) => {
      emit({ type: 'conversation', id: 'thread' });
      emit({ type: 'history', conversationId: 'thread', items: [] });
      return { holder: { ...holder, pane: '%10' }, connection: { close, reconcileNative: async () => true } as never };
    });
    const agents = new StructuredAgents({ start, stop, attach, holderRunning: async () => true, stderr: async () => undefined }, { file });
    await agents.reattach();
    const key = (await agents.agent('native'))!.recoveryProcessKey!;

    await expect(agents.reconnectHolder('native', key)).resolves.toBe(false);
    expect(close).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(await agents.agent('native')).toMatchObject({ structured: { lifecycle: 'failed', nativeHolderReconnect: true } });
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({ lifecycle: 'failed', holder, conversationId: 'thread', processGeneration: 2 });
  });

  // an attached channel stays provisional until it proves the exact saved thread
  it('detaches a native holder connection that cannot reconcile its conversation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-reconnect-unready-'));
    roots.push(root);
    const file = join(root, 'agents.json');
    const holder: HolderRef = { agentId: 'native', socket: '/shared/native.sock', pane: '%9', tmuxSocket: '/host-tmux/default', host: true, pid: 4242, startTime: '111', nativeProof: { kind: 'codex', processLaunchGeneration: 'a'.repeat(64), processProofId: 'proof_123456789012345678901234', contextClass: 'b'.repeat(64), admittedAt: new Date().toISOString() } };
    await writeFile(file, JSON.stringify([{ id: 'native', kind: 'codex', placeId: 'proj:/host', home: '/host', sandboxed: false, holder, lifecycle: 'failed', reason: 'disconnected', origin: 'operator', launchedAt: 1, conversationId: 'thread', processGeneration: 2, turnState: 'unknown', turnUncertain: true }]), { mode: 0o600 });
    const close = vi.fn();
    const reconcileNative = vi.fn(async () => false);
    const start = vi.fn(async () => undefined);
    const stop = vi.fn(async () => {});
    const attach = vi.fn(async (_holder: HolderRef, _kind: string, emit: (event: StructuredEvent) => void) => {
      emit({ type: 'conversation', id: 'thread' });
      emit({ type: 'history', conversationId: 'thread', items: [] });
      return { holder, connection: { close, reconcileNative } as never };
    });
    const agents = new StructuredAgents({ start, stop, attach, holderRunning: async () => true, stderr: async () => undefined }, { file });
    await agents.reattach();
    const key = (await agents.agent('native'))!.recoveryProcessKey!;

    await expect(agents.reconnectHolder('native', key)).resolves.toBe(false);
    expect(reconcileNative).toHaveBeenCalledExactlyOnceWith('thread');
    expect(close).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(await agents.agent('native')).toMatchObject({ structured: { lifecycle: 'failed', nativeHolderReconnect: true, reason: 'disconnected' } });
    expect(JSON.parse(await readFile(file, 'utf8'))[0]).toMatchObject({ lifecycle: 'failed', reason: 'disconnected', holder, conversationId: 'thread', processGeneration: 2, turnState: 'unknown', turnUncertain: true });
  });

  // an authored model policy must match the model restored by the exact thread replay
  it('rejects a native reconnect that restores a disallowed model', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-reconnect-model-'));
    roots.push(root);
    const file = join(root, 'agents.json');
    const holder: HolderRef = { agentId: 'native', socket: '/shared/native.sock', pane: '%9', tmuxSocket: '/host-tmux/default', host: true, pid: 4242, startTime: '111', nativeProof: { kind: 'codex', processLaunchGeneration: 'a'.repeat(64), processProofId: 'proof_123456789012345678901234', contextClass: 'b'.repeat(64), admittedAt: new Date().toISOString() } };
    await writeFile(file, JSON.stringify([{ id: 'native', kind: 'codex', placeId: 'proj:/host', home: '/host', sandboxed: false, holder, lifecycle: 'failed', origin: 'operator', launchedAt: 1, conversationId: 'thread', processGeneration: 2 }]), { mode: 0o600 });
    const close = vi.fn();
    const start = vi.fn(async () => undefined);
    const stop = vi.fn(async () => {});
    const attach = vi.fn(async (_holder: HolderRef, _kind: string, emit: (event: StructuredEvent) => void) => {
      emit({ type: 'conversation', id: 'thread' });
      emit({ type: 'history', conversationId: 'thread', items: [] });
      emit({ type: 'model', current: { model: 'gpt-disallowed' } });
      return { holder, connection: { close, reconcileNative: async () => true } as never };
    });
    const agents = new StructuredAgents({ start, stop, attach, holderRunning: async () => true, stderr: async () => undefined }, { file, allowedModels: () => [{ model: 'gpt-approved' }] });
    await agents.reattach();
    const key = (await agents.agent('native'))!.recoveryProcessKey!;

    await expect(agents.reconnectHolder('native', key)).resolves.toBe(false);
    expect(close).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(await agents.agent('native')).toMatchObject({ structured: { lifecycle: 'failed', nativeHolderReconnect: true } });
  });

  // one recovery reservation excludes a second attempt while liveness is unresolved
  it('serializes reconnect attempts for one native holder', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rac-native-reconnect-busy-'));
    roots.push(root);
    const file = join(root, 'agents.json');
    const holder: HolderRef = { agentId: 'native', socket: '/shared/native.sock', pane: '%9', tmuxSocket: '/host-tmux/default', host: true, pid: 4242, startTime: '111', nativeProof: { kind: 'codex', processLaunchGeneration: 'a'.repeat(64), processProofId: 'proof_123456789012345678901234', contextClass: 'b'.repeat(64), admittedAt: new Date().toISOString() } };
    await writeFile(file, JSON.stringify([{ id: 'native', kind: 'codex', placeId: 'proj:/host', home: '/host', sandboxed: false, holder, lifecycle: 'failed', origin: 'operator', launchedAt: 1, conversationId: 'thread', processGeneration: 2 }]), { mode: 0o600 });
    let release!: (running: boolean) => void;
    const pending = new Promise<boolean>(resolve => { release = resolve; });
    const holderRunning = vi.fn().mockResolvedValueOnce(true).mockImplementationOnce(async () => await pending);
    const start = vi.fn(async () => undefined);
    const stop = vi.fn(async () => {});
    const attach = vi.fn(async () => undefined);
    const agents = new StructuredAgents({ start, stop, attach, holderRunning, stderr: async () => undefined }, { file });
    await agents.reattach();
    const key = (await agents.agent('native'))!.recoveryProcessKey!;
    const first = agents.reconnectHolder('native', key);

    await expect(agents.reconnectHolder('native', key)).resolves.toBe(false);
    release(false);
    await expect(first).resolves.toBe(false);
    // only confirmed holder absence restores ordinary Resume without starting it
    expect(await agents.agent('native')).toMatchObject({ structured: { lifecycle: 'exited' } });
    expect((await agents.agent('native'))?.structured?.nativeHolderReconnect).toBeUndefined();
    expect(attach).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });

  it('exposes the current holder policy generation through the process boundary', async () => {
    const generation = 'a'.repeat(64);
    const holderGeneration = vi.fn(async () => generation);
    const windows: HolderWindows = {
      openHolderWindow: async () => undefined,
      captureHolder: async () => undefined,
      holderRunning: async () => false,
      closeHolder: async () => {},
      holderGeneration
    };

    await expect(holderProcesses(windows, {}).sandboxGeneration?.('pi')).resolves.toBe(generation);
    expect(holderGeneration).toHaveBeenCalledExactlyOnceWith('pi');
  });

  it('stops by closing its exact tagged window without probing or signalling its host pid', async () => {
    const holder: HolderRef = { agentId: 'agent-1', socket: '/shared/agent-1.sock', pane: '%9', tmuxSocket: '/host-tmux/default', host: true, pid: 4242 };
    const holderRunning = vi.fn(async () => true);
    const closeHolder = vi.fn(async () => {});
    const windows: HolderWindows = {
      openHolderWindow: async () => undefined,
      captureHolder: async () => undefined,
      holderRunning,
      closeHolder
    };
    const kill = vi.spyOn(process, 'kill');

    await holderProcesses(windows, { pi: { program: '/host/node', args: [], env: {}, launchable: true } }).stop(holder, { kind: 'pi', home: '/host/conductor' });

    expect(holderRunning).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    expect(closeHolder).toHaveBeenCalledExactlyOnceWith(holder);
    kill.mockRestore();
  });

  it('treats a missing persisted host marker as bridged while the bridge is live', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    const holder: HolderRef = { agentId: 'agent-old', socket: '/shared/agent-old.sock', pane: '%8', tmuxSocket: '/host-tmux/default', pid: 4343 };
    const holderRunning = vi.fn(async () => true);
    const closeHolder = vi.fn(async () => {});
    const kill = vi.spyOn(process, 'kill');

    await holderProcesses({ openHolderWindow: async () => undefined, captureHolder: async () => undefined, holderRunning, closeHolder }, { pi: { program: '/host/node', args: [], env: {}, launchable: true } }).stop(holder, { kind: 'pi', home: '/host/conductor' });

    expect(holderRunning).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    expect(closeHolder).toHaveBeenCalledExactlyOnceWith(holder);
    kill.mockRestore();
  });

  it.each([
    { host: false, tmuxSocket: '/host-tmux/default' },
    { host: true },
    { host: true, tmuxSocket: 'relative/default' },
    { host: true, tmuxSocket: '' },
    { host: true, tmuxSocket: '/host-tmux/default', sandboxGeneration: 'not-a-sha256' },
    { host: true, tmuxSocket: '/host-tmux/default', sandboxGeneration: [] }
  ])('sets aside malformed persisted holder bridge metadata %#', async metadata => {
    const root = await mkdtemp(join(tmpdir(), 'rac-holder-record-'));
    roots.push(root);
    const file = join(root, 'structured-agents.json');
    await writeFile(file, JSON.stringify([{ id: 'agent-1', kind: 'pi', placeId: 'proj:/host', home: '/host', sandboxed: true, lifecycle: 'live', origin: 'operator', launchedAt: 1, holder: { agentId: 'agent-1', socket: '/shared/agent-1.sock', pane: '%1', pid: 42, ...metadata } }]));
    const processes = { start: async () => undefined, attach: async () => undefined, stderr: async () => undefined, stop: async () => {} };

    expect(await new StructuredAgents(processes as never, { file }).agents()).toEqual([]);
  });

  it('refuses an aliased Place before resolving a Conversation or opening a window', async () => {
    process.env.RAC_HOST_TMUX_DIR = '/host-tmux';
    const openHolderWindow = vi.fn(async () => undefined);
    const windows: HolderWindows = {
      openHolderWindow,
      captureHolder: async () => undefined,
      holderRunning: async () => false,
      closeHolder: async () => {}
    };
    const place = { id: 'proj:/container/conductor', kind: 'directory' as const, projectId: 'proj', label: 'Conductor', home: '/container/conductor', hostPath: '/host/conductor' };

    const started = await holderProcesses(windows, { pi: { program: '/host/node', args: [], env: {}, launchable: true } }).start({ id: 'agent-2', kind: 'pi', place, sandboxed: true, nonce: 'nonce' }, () => {});

    expect(started).toBeUndefined();
    expect(openHolderWindow).not.toHaveBeenCalled();
  });
});
